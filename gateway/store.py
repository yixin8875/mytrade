from __future__ import annotations

import json
import logging
import shutil
import sqlite3
import tempfile
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


log = logging.getLogger("mytrade.store")

_KEEP = object()


# PRAGMA integrity_check 的索引类问题：索引漏行或条数对不上。
# 这类问题只影响查询走索引的结果，REINDEX 可以安全重建；
# 页面级损坏（malformed / btreeInitPage）不能自动改写，只能从备份恢复。
_INDEX_ISSUE_MARKERS = (
    "missing from index",
    "wrong # of entries in index",
    "indexed row missing from table",
)


def _index_only_issues(messages: list[str]) -> bool:
    if not messages:
        return False
    return all(
        any(marker in message for marker in _INDEX_ISSUE_MARKERS)
        for message in messages
    )


def _positive_or_none(value: Any) -> float | None:
    """止损/止盈价只存正数，0 或坏值当没设置。"""
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if number > 0 else None


def _json_list(value: Any) -> list[Any]:
    """复盘字段里的 JSON 数组；坏数据一律当成空数组。"""
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except json.JSONDecodeError:
            return []
    return value if isinstance(value, list) else []


def _fills_json(value: Any) -> str | None:
    """逐笔入场/出场成交：只存可用的 {side,time,price,volume}，坏数据丢弃。"""
    if not isinstance(value, list) or not value:
        return None
    out: list[dict[str, Any]] = []
    for item in value:
        if not isinstance(item, dict) or item.get("side") not in ("in", "out"):
            continue
        try:
            out.append(
                {
                    "side": item["side"],
                    "time": int(item["time"]),
                    "price": float(item["price"]),
                    "volume": float(item.get("volume") or 0),
                }
            )
        except (KeyError, TypeError, ValueError):
            continue
    if not out:
        return None
    return json.dumps(out, ensure_ascii=False, separators=(",", ":"))


def _journal_row(row: Any) -> dict[str, Any]:
    """journal 行 → 前端结构：fills 列是 JSON 文本，读取时还原成数组。"""
    data = dict(row)
    if "fills" in data:
        data["fills"] = _json_list(data.get("fills"))
    return data


def _journal_filter_sql(filters: dict[str, Any] | None) -> tuple[list[str], list[Any]]:
    """交易日志的统一筛选：列表与统计共用，保证两处行集合一致。"""
    clauses: list[str] = []
    args: list[Any] = []
    data = filters or {}
    symbol = str(data.get("symbol") or "").strip()
    if symbol:
        clauses.append("j.symbol=?")
        args.append(symbol)
    tag = str(data.get("tag") or "").strip()
    if tag == "未标记":
        clauses.append("(j.tag IS NULL OR j.tag = '')")
    elif tag:
        clauses.append("j.tag=?")
        args.append(tag)
    result = str(data.get("result") or "").strip()
    if result == "win":
        clauses.append("j.profit > 0")
    elif result == "loss":
        clauses.append("j.profit < 0")
    reviewed = data.get("reviewed")
    if reviewed is not None and str(reviewed) in ("0", "1"):
        clauses.append(
            "n.reviewed_at IS NULL" if str(reviewed) == "0" else "n.reviewed_at IS NOT NULL"
        )
    account = data.get("account")
    if account is not None and str(account).strip():
        try:
            login = int(account)
        except (TypeError, ValueError):
            login = 0
        if login > 0:
            clauses.append("j.login=?")
            args.append(login)
    return clauses, args


def _login_list_filter(
    login: int, logins: list[int] | None, column: str
) -> tuple[str, list[int]]:
    """单个 login 与 login 列表统一的 SQL 条件；空列表不返回任何行。"""
    values = [int(value) for value in (logins if logins is not None else [login])]
    unique: list[int] = []
    for value in values:
        if value not in unique:
            unique.append(value)
    if not unique:
        return "1=0", []
    marks = ",".join(["?"] * len(unique))
    return f"{column} IN ({marks})", unique


def _schema_state(db_path: Path) -> str:
    """只读探测数据库能否解析 sqlite_master：ok / broken / busy。

    坏 WAL 会让第一次查询直接抛 malformed；这里用短超时，遇到别的进程
    持锁则返回 busy，调用方不应动文件。
    """
    try:
        con = sqlite3.connect(db_path, timeout=1)
    except sqlite3.Error:
        return "broken"
    try:
        con.execute("SELECT count(*) FROM sqlite_master").fetchone()
        return "ok"
    except sqlite3.OperationalError as exc:
        text = str(exc).lower()
        if "locked" in text or "busy" in text:
            return "busy"
        return "broken"
    except sqlite3.DatabaseError:
        return "broken"
    finally:
        con.close()


def _probe_pair(db_path: Path, with_wal: bool) -> str:
    """在临时副本上探测数据库状态，绝不打开真实文件。

    SQLite 在关闭最后一个连接时会 checkpoint：如果直接拿真实文件试读，
    坏 WAL 里的垃圾页会被写回主库，反而把还能救的数据毁掉。
    """
    with tempfile.TemporaryDirectory(prefix="mytrade-wal-probe-") as tmp:
        tmp_db = Path(tmp) / "probe.db"
        shutil.copy2(db_path, tmp_db)
        if with_wal:
            for suffix in ("-wal", "-shm"):
                src = db_path.with_name(db_path.name + suffix)
                if src.exists():
                    shutil.copy2(src, tmp_db.with_name(tmp_db.name + suffix))
        return _schema_state(tmp_db)


def _quarantine_broken_wal(db_path: Path) -> Path | None:
    """启动前隔离不属于当前主库的 WAL。

    异常退出或升级换库后可能留下旧库的 ``-wal``：校验和自洽，但重放到
    新主库上会让 SQLite 报 "database disk image is malformed"，网关随后
    整体不可用。这里先在副本上确认「带上 WAL 读不了、只读主库没问题」，
    再把 WAL/SHM 改名留档（不删除），返回留档路径；主库自身也坏或文件
    被占用时保持原样，交给现有的备份恢复流程。
    """
    wal = db_path.with_name(db_path.name + "-wal")
    shm = db_path.with_name(db_path.name + "-shm")
    if not db_path.exists() or not wal.exists():
        return None
    # 主库连文件头都不对时不要动它，保持现场供备份恢复/人工排查。
    try:
        if db_path.read_bytes()[:16] != b"SQLite format 3\x00":
            return None
    except OSError:
        return None

    if _probe_pair(db_path, with_wal=False) != "ok":
        return None
    if _probe_pair(db_path, with_wal=True) != "broken":
        return None

    stamp = int(time.time() * 1000)
    parked_wal = wal.with_name(f"{wal.name}.corrupt-{stamp}")
    parked_shm = shm.with_name(f"{shm.name}.corrupt-{stamp}") if shm.exists() else None
    try:
        wal.rename(parked_wal)
        if parked_shm is not None:
            shm.rename(parked_shm)
    except OSError:
        # 文件被占用等情况：不要留下半隔离状态
        if parked_wal.exists() and not wal.exists():
            try:
                parked_wal.rename(wal)
            except OSError:
                pass
        return None
    return parked_wal


class Store:
    """订单意图 + 审计日志。只允许 MT5 工作线程调用。"""

    def __init__(self, base_dir: Path) -> None:
        self.base_dir = base_dir
        (base_dir / "data").mkdir(parents=True, exist_ok=True)
        (base_dir / "audit").mkdir(parents=True, exist_ok=True)
        db_path = base_dir / "data" / "mytrade.db"
        self.wal_quarantined = _quarantine_broken_wal(db_path)
        if self.wal_quarantined is not None:
            log.warning("检测到损坏/过期 WAL，已隔离到 %s", self.wal_quarantined)
        self._db = sqlite3.connect(db_path, check_same_thread=False)
        self._db.row_factory = sqlite3.Row
        self._lock = threading.Lock()
        with self._lock:
            # 多进程/多线程同时写入时等锁而不是立刻报错
            self._db.execute("PRAGMA busy_timeout=5000")
            self._db.execute("PRAGMA journal_mode=WAL")
            # WAL 下显式 FULL：每次提交都落盘，异常断电最多丢最后一笔事务
            self._db.execute("PRAGMA synchronous=FULL")
            self._db.execute(
                """
                CREATE TABLE IF NOT EXISTS intents (
                    client_id TEXT PRIMARY KEY,
                    login INTEGER NOT NULL DEFAULT 0,
                    symbol TEXT NOT NULL,
                    side TEXT NOT NULL,
                    type TEXT NOT NULL,
                    volume REAL NOT NULL,
                    price REAL,
                    sl REAL,
                    tp REAL,
                    state TEXT NOT NULL,
                    ticket INTEGER,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL,
                    error TEXT,
                    method TEXT,
                    request TEXT
                )
                """
            )
            self._db.execute(
                """
                CREATE TABLE IF NOT EXISTS state (
                    key TEXT PRIMARY KEY,
                    value TEXT,
                    updated_at INTEGER NOT NULL
                )
                """
            )
            self._db.execute(
                """
                CREATE TABLE IF NOT EXISTS journal (
                    login INTEGER NOT NULL DEFAULT 0,
                    position_id INTEGER NOT NULL,
                    symbol TEXT NOT NULL,
                    side TEXT NOT NULL,
                    volume REAL NOT NULL,
                    entry_price REAL NOT NULL,
                    exit_price REAL NOT NULL,
                    profit REAL NOT NULL,
                    swap REAL NOT NULL DEFAULT 0,
                    commission REAL NOT NULL DEFAULT 0,
                    open_time INTEGER NOT NULL,
                    close_time INTEGER NOT NULL,
                    duration_sec INTEGER NOT NULL,
                    mfe REAL,
                    mae REAL,
                    tag TEXT,
                    closed_by TEXT,
                    has_shot INTEGER NOT NULL DEFAULT 0,
                    risk REAL,
                    risk_source TEXT,
                    fills TEXT,
                    recorded_at INTEGER NOT NULL,
                    PRIMARY KEY (login, position_id)
                )
                """
            )
            self._db.execute(
                """
                CREATE TABLE IF NOT EXISTS position_risk (
                    login INTEGER NOT NULL DEFAULT 0,
                    position_id INTEGER NOT NULL,
                    symbol TEXT NOT NULL,
                    side TEXT NOT NULL,
                    volume REAL NOT NULL,
                    entry REAL NOT NULL,
                    sl REAL NOT NULL,
                    risk REAL NOT NULL,
                    source TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    PRIMARY KEY (login, position_id)
                )
                """
            )
            self._db.execute(
                """
                CREATE TABLE IF NOT EXISTS alerts (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    login INTEGER NOT NULL DEFAULT 0,
                    symbol TEXT NOT NULL,
                    kind TEXT NOT NULL,
                    price REAL NOT NULL,
                    note TEXT,
                    enabled INTEGER NOT NULL DEFAULT 1,
                    repeat INTEGER NOT NULL DEFAULT 0,
                    cooldown_sec INTEGER NOT NULL DEFAULT 60,
                    created_at INTEGER NOT NULL,
                    triggered_at INTEGER,
                    trigger_count INTEGER NOT NULL DEFAULT 0
                )
                """
            )
            self._db.execute(
                """
                CREATE TABLE IF NOT EXISTS executions (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    client_id TEXT NOT NULL,
                    login INTEGER NOT NULL DEFAULT 0,
                    ticket INTEGER,
                    symbol TEXT NOT NULL,
                    side TEXT NOT NULL,
                    type TEXT NOT NULL,
                    volume REAL NOT NULL,
                    requested_price REAL,
                    fill_price REAL,
                    spread_points REAL,
                    slippage_points REAL,
                    latency_ms INTEGER,
                    retcode INTEGER,
                    state TEXT NOT NULL,
                    reason TEXT,
                    created_at INTEGER NOT NULL
                )
                """
            )
            # 运行稳定性遥测：只记离散事件，可按保留期清理，不影响审计原文
            self._db.execute(
                """
                CREATE TABLE IF NOT EXISTS stability_events (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    ts INTEGER NOT NULL,
                    login INTEGER NOT NULL DEFAULT 0,
                    kind TEXT NOT NULL,
                    severity TEXT NOT NULL,
                    method TEXT,
                    duration_ms INTEGER,
                    detail TEXT
                )
                """
            )
            self._db.execute(
                "CREATE INDEX IF NOT EXISTS idx_stability_ts ON stability_events(ts)"
            )
            self._db.execute(
                "CREATE INDEX IF NOT EXISTS idx_stability_kind ON stability_events(kind, ts)"
            )
            # 盘后 3 分钟总结：每个账户每天一条，payload 是三句回答的 JSON
            self._db.execute(
                """
                CREATE TABLE IF NOT EXISTS daily_reviews (
                    login INTEGER NOT NULL DEFAULT 0,
                    day TEXT NOT NULL,
                    payload TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL,
                    PRIMARY KEY (login, day)
                )
                """
            )
            # 挑战规则：每个账户一份，payload 是目标/亏损上限/建议单笔风险
            self._db.execute(
                """
                CREATE TABLE IF NOT EXISTS challenges (
                    login INTEGER PRIMARY KEY,
                    payload TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                )
                """
            )
            # 复盘层：日笔记、策略手册、规则检查。全部与 journal 解耦，
            # journal 重建时这些注释不会跟着消失。
            self._db.execute(
                """
                CREATE TABLE IF NOT EXISTS review_settings (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                )
                """
            )
            self._db.execute(
                """
                CREATE TABLE IF NOT EXISTS day_notes (
                    login INTEGER NOT NULL DEFAULT 0,
                    day TEXT NOT NULL,
                    note TEXT NOT NULL DEFAULT '',
                    mood INTEGER,
                    tags TEXT NOT NULL DEFAULT '[]',
                    replay_session_id TEXT,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL,
                    PRIMARY KEY (login, day)
                )
                """
            )
            self._db.execute(
                """
                CREATE TABLE IF NOT EXISTS note_templates (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    login INTEGER NOT NULL DEFAULT 0,
                    name TEXT NOT NULL,
                    body TEXT NOT NULL,
                    created_at INTEGER NOT NULL
                )
                """
            )
            self._db.execute(
                """
                CREATE TABLE IF NOT EXISTS playbooks (
                    id TEXT PRIMARY KEY,
                    login INTEGER NOT NULL DEFAULT 0,
                    name TEXT NOT NULL,
                    description TEXT NOT NULL DEFAULT '',
                    rules TEXT NOT NULL DEFAULT '[]',
                    archived_at INTEGER,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                )
                """
            )
            self._db.execute(
                """
                CREATE TABLE IF NOT EXISTS trade_notes (
                    login INTEGER NOT NULL,
                    position_id INTEGER NOT NULL,
                    playbook_id TEXT,
                    rating INTEGER,
                    mistakes TEXT NOT NULL DEFAULT '[]',
                    note TEXT NOT NULL DEFAULT '',
                    reviewed_at INTEGER,
                    updated_at INTEGER NOT NULL,
                    PRIMARY KEY (login, position_id)
                )
                """
            )
            self._db.execute(
                """
                CREATE TABLE IF NOT EXISTS playbook_checks (
                    login INTEGER NOT NULL,
                    position_id INTEGER NOT NULL,
                    playbook_id TEXT NOT NULL,
                    rule TEXT NOT NULL,
                    followed INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL,
                    PRIMARY KEY (login, position_id, rule)
                )
                """
            )
            self._db.execute(
                "CREATE INDEX IF NOT EXISTS idx_trade_notes_book ON trade_notes(login, playbook_id)"
            )
            self._db.execute(
                "CREATE INDEX IF NOT EXISTS idx_checks_book ON playbook_checks(login, playbook_id)"
            )
            # 回放会话主体存 payload（订单/持仓/成交/笔记/权益曲线），
            # 图表状态与画线分列存放，便于单独覆盖而不重写整份 payload。
            self._db.execute(
                """
                CREATE TABLE IF NOT EXISTS replay_sessions (
                    login INTEGER NOT NULL,
                    id TEXT NOT NULL,
                    name TEXT NOT NULL,
                    symbol TEXT NOT NULL,
                    status TEXT NOT NULL,
                    origin TEXT,
                    reference_key TEXT,
                    start_ts INTEGER NOT NULL,
                    end_ts INTEGER NOT NULL,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL,
                    archived INTEGER NOT NULL DEFAULT 0,
                    payload TEXT NOT NULL,
                    chart TEXT,
                    drawings TEXT,
                    PRIMARY KEY (login, id)
                )
                """
            )
            self._db.execute(
                "CREATE INDEX IF NOT EXISTS idx_replay_sessions_updated "
                "ON replay_sessions(login, updated_at DESC)"
            )
            # 开仓纪律门禁：一次开仓尝试一行，client_id 与 order.place 的 clientOrderId 同键。
            # rules 存开单时的规则快照，清单后来被编辑/归档也不影响历史显示。
            self._db.execute(
                """
                CREATE TABLE IF NOT EXISTS pre_trade_gate (
                    login INTEGER NOT NULL,
                    client_id TEXT NOT NULL,
                    playbook_id TEXT,
                    mode TEXT NOT NULL,
                    state TEXT NOT NULL,
                    rules TEXT NOT NULL DEFAULT '[]',
                    reason TEXT,
                    position_id INTEGER,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL,
                    PRIMARY KEY (login, client_id)
                )
                """
            )
            # followed：1 遵守 / 0 违反 / NULL 不适用；行不存在 = 未评估
            self._db.execute(
                """
                CREATE TABLE IF NOT EXISTS pre_trade_checks (
                    login INTEGER NOT NULL,
                    client_id TEXT NOT NULL,
                    playbook_id TEXT NOT NULL,
                    rule TEXT NOT NULL,
                    followed INTEGER,
                    updated_at INTEGER NOT NULL,
                    PRIMARY KEY (login, client_id, rule)
                )
                """
            )
            # 例行清单与错过机会：同样独立于 journal，不影响成交统计。
            self._db.execute(
                """
                CREATE TABLE IF NOT EXISTS routines (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    login INTEGER NOT NULL DEFAULT 0,
                    title TEXT NOT NULL,
                    phase TEXT NOT NULL,
                    weekdays TEXT NOT NULL DEFAULT '[1,2,3,4,5]',
                    sort INTEGER NOT NULL DEFAULT 0,
                    archived_at INTEGER,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                )
                """
            )
            self._db.execute(
                """
                CREATE TABLE IF NOT EXISTS routine_done (
                    login INTEGER NOT NULL DEFAULT 0,
                    routine_id INTEGER NOT NULL,
                    day TEXT NOT NULL,
                    done_at INTEGER NOT NULL,
                    PRIMARY KEY (login, routine_id, day)
                )
                """
            )
            self._db.execute(
                """
                CREATE TABLE IF NOT EXISTS missed_trades (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    login INTEGER NOT NULL DEFAULT 0,
                    symbol TEXT NOT NULL,
                    side TEXT NOT NULL,
                    observed_at INTEGER NOT NULL,
                    entry_price REAL,
                    sl REAL,
                    tp REAL,
                    playbook_id TEXT,
                    note TEXT NOT NULL DEFAULT '',
                    sim TEXT,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                )
                """
            )
            self._db.execute(
                "CREATE INDEX IF NOT EXISTS idx_routine_done_day ON routine_done(login, day)"
            )
            self._db.execute(
                "CREATE INDEX IF NOT EXISTS idx_missed_login ON missed_trades(login, observed_at)"
            )
            self._db.execute(
                """
                CREATE TABLE IF NOT EXISTS ai_reviews (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    login INTEGER NOT NULL DEFAULT 0,
                    kind TEXT NOT NULL,
                    day TEXT NOT NULL,
                    provider TEXT NOT NULL,
                    model TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    text TEXT NOT NULL,
                    payload_hash TEXT,
                    payload TEXT,
                    input_tokens INTEGER,
                    output_tokens INTEGER,
                    UNIQUE(login, kind, day, provider, model)
                )
                """
            )
            self._db.execute(
                """
                CREATE TABLE IF NOT EXISTS ai_usage (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    login INTEGER NOT NULL DEFAULT 0,
                    task TEXT NOT NULL,
                    profile TEXT NOT NULL,
                    provider TEXT NOT NULL,
                    model TEXT NOT NULL,
                    at INTEGER NOT NULL,
                    input_tokens INTEGER,
                    output_tokens INTEGER,
                    cached INTEGER NOT NULL DEFAULT 0
                )
                """
            )
            self._db.execute(
                "CREATE INDEX IF NOT EXISTS idx_ai_usage_login_at ON ai_usage(login, at)"
            )
            self._db.execute(
                """
                CREATE TABLE IF NOT EXISTS ai_views (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    login INTEGER NOT NULL DEFAULT 0,
                    symbol TEXT NOT NULL,
                    timeframe TEXT NOT NULL,
                    as_of TEXT NOT NULL,
                    snapshot_hash TEXT NOT NULL,
                    provider TEXT NOT NULL,
                    model TEXT NOT NULL,
                    direction TEXT NOT NULL,
                    confidence TEXT NOT NULL,
                    horizon_bars INTEGER NOT NULL,
                    price_at_call REAL,
                    atr_at_call REAL,
                    text TEXT NOT NULL,
                    created_at INTEGER NOT NULL,
                    evaluated_at INTEGER,
                    outcome TEXT,
                    realized_move REAL
                )
                """
            )
            self._db.execute(
                "CREATE INDEX IF NOT EXISTS idx_ai_views_login ON ai_views(login, created_at)"
            )
            self._db.execute(
                "CREATE INDEX IF NOT EXISTS idx_ai_views_pending ON ai_views(login, evaluated_at)"
            )
            # 账户元信息：journal 只存 login，这里补名称/币种/时区，供跨账户统计与
            # 已删除账户的历史展示使用。交易本身仍在 journal，不重复存储。
            self._db.execute(
                """
                CREATE TABLE IF NOT EXISTS account_meta (
                    login INTEGER PRIMARY KEY,
                    label TEXT NOT NULL,
                    server TEXT,
                    company TEXT,
                    currency TEXT,
                    account_id TEXT,
                    last_server_offset INTEGER,
                    last_balance REAL,
                    last_equity REAL,
                    first_trade_at INTEGER,
                    last_trade_at INTEGER,
                    last_sync_at INTEGER,
                    removed_at INTEGER,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                )
                """
            )
            self._migrate()
        if self.wal_quarantined is not None:
            try:
                self.audit(
                    "database.wal_quarantined",
                    {"file": self.wal_quarantined.name, "at": int(time.time())},
                )
            except OSError:
                log.exception("写入 WAL 隔离审计记录失败")

    def _columns(self, table: str) -> set[str]:
        return {row["name"] for row in self._db.execute(f"PRAGMA table_info({table})")}

    def _migrate(self) -> None:
        """补账户维度：旧表没有 login 列时迁移，journal 改成 (login, position_id) 复合主键。"""
        for table in ("intents", "alerts", "executions"):
            if "login" not in self._columns(table):
                self._db.execute(
                    f"ALTER TABLE {table} ADD COLUMN login INTEGER NOT NULL DEFAULT 0"
                )
        # 老库补列：下单策略标签、命令方法（对账用）与原始参数
        intent_columns = self._columns("intents")
        if "tag" not in intent_columns:
            self._db.execute("ALTER TABLE intents ADD COLUMN tag TEXT")
        if "method" not in intent_columns:
            self._db.execute("ALTER TABLE intents ADD COLUMN method TEXT")
        if "request" not in intent_columns:
            self._db.execute("ALTER TABLE intents ADD COLUMN request TEXT")
        if "login" not in self._columns("journal"):
            self._rebuild_journal()
        # 初始风险（账户货币）与来源：成交止损 / 持仓止损 / 下单止损
        journal_columns = self._columns("journal")
        if "risk" not in journal_columns:
            self._db.execute("ALTER TABLE journal ADD COLUMN risk REAL")
        if "risk_source" not in journal_columns:
            self._db.execute("ALTER TABLE journal ADD COLUMN risk_source TEXT")
        # 交易图要画出开仓订单的止损/止盈线
        if "sl" not in journal_columns:
            self._db.execute("ALTER TABLE journal ADD COLUMN sl REAL")
        if "tp" not in journal_columns:
            self._db.execute("ALTER TABLE journal ADD COLUMN tp REAL")
        # 同步这笔交易时券商服务器与本机的时间差；展示时用它换成本地时间
        if "server_offset" not in journal_columns:
            self._db.execute("ALTER TABLE journal ADD COLUMN server_offset INTEGER")
        # 逐笔入场/出场成交：交易图按每笔成交画点，不再只画加权均价
        if "fills" not in journal_columns:
            self._db.execute("ALTER TABLE journal ADD COLUMN fills TEXT")
        self._db.execute(
            "CREATE INDEX IF NOT EXISTS idx_journal_login ON journal(login, close_time)"
        )
        self._db.execute(
            "CREATE INDEX IF NOT EXISTS idx_position_risk_login ON position_risk(login, position_id)"
        )
        self._db.execute(
            "CREATE INDEX IF NOT EXISTS idx_executions_login ON executions(login, created_at)"
        )
        self._db.execute(
            "CREATE INDEX IF NOT EXISTS idx_alerts_login ON alerts(login, id)"
        )
        self._db.execute(
            "CREATE INDEX IF NOT EXISTS idx_intents_login ON intents(login, created_at)"
        )
        # AI 复盘缓存要跟实际发送内容绑定：数据或勾选的笔记变了，旧文本不能再命中
        if "payload_hash" not in self._columns("ai_reviews"):
            self._db.execute("ALTER TABLE ai_reviews ADD COLUMN payload_hash TEXT")
        # 追问要用生成复盘时那份快照，避免之后新增交易改变上下文
        if "payload" not in self._columns("ai_reviews"):
            self._db.execute("ALTER TABLE ai_reviews ADD COLUMN payload TEXT")
        # token 用量只做展示，失败或旧记录允许为空
        ai_columns = self._columns("ai_reviews")
        if "input_tokens" not in ai_columns:
            self._db.execute("ALTER TABLE ai_reviews ADD COLUMN input_tokens INTEGER")
        if "output_tokens" not in ai_columns:
            self._db.execute("ALTER TABLE ai_reviews ADD COLUMN output_tokens INTEGER")
        self._backfill_account_meta()
        self._db.commit()

    def _backfill_account_meta(self) -> None:
        """旧库第一次升级：把 journal 里出现过的 login 补成账户条目。

        只补缺失的账户和缺失的首次/最近交易时间；已有的名称、币种不会被覆盖。
        """
        now = int(time.time())
        self._db.execute(
            """INSERT OR IGNORE INTO account_meta
                   (login, label, first_trade_at, last_trade_at, created_at, updated_at)
               SELECT login, '登录号 ' || login, MIN(close_time), MAX(close_time), ?, ?
               FROM journal WHERE login > 0 GROUP BY login""",
            (now, now),
        )
        self._db.execute(
            """UPDATE account_meta SET
                   first_trade_at = COALESCE(first_trade_at, (
                       SELECT MIN(close_time) FROM journal j WHERE j.login = account_meta.login
                   )),
                   last_trade_at = COALESCE(last_trade_at, (
                       SELECT MAX(close_time) FROM journal j WHERE j.login = account_meta.login
                   ))
               WHERE first_trade_at IS NULL OR last_trade_at IS NULL"""
        )

    def _rebuild_journal(self) -> None:
        # DDL 也放进显式事务，避免迁移中途崩溃留下缺失的 journal 表
        with self._db:
            self._db.execute("ALTER TABLE journal RENAME TO journal_legacy")
            self._db.execute(
                """
                CREATE TABLE journal (
                    login INTEGER NOT NULL DEFAULT 0,
                    position_id INTEGER NOT NULL,
                    symbol TEXT NOT NULL,
                    side TEXT NOT NULL,
                    volume REAL NOT NULL,
                    entry_price REAL NOT NULL,
                    exit_price REAL NOT NULL,
                    profit REAL NOT NULL,
                    swap REAL NOT NULL DEFAULT 0,
                    commission REAL NOT NULL DEFAULT 0,
                    open_time INTEGER NOT NULL,
                    close_time INTEGER NOT NULL,
                    duration_sec INTEGER NOT NULL,
                    mfe REAL,
                    mae REAL,
                    tag TEXT,
                    closed_by TEXT,
                    has_shot INTEGER NOT NULL DEFAULT 0,
                    risk REAL,
                    risk_source TEXT,
                    fills TEXT,
                    recorded_at INTEGER NOT NULL,
                    PRIMARY KEY (login, position_id)
                )
                """
            )
            self._db.execute(
                """
                INSERT INTO journal
                    (login, position_id, symbol, side, volume, entry_price, exit_price, profit,
                     swap, commission, open_time, close_time, duration_sec, mfe, mae, tag,
                     closed_by, has_shot, risk, risk_source, fills, recorded_at)
                SELECT 0, position_id, symbol, side, volume, entry_price, exit_price, profit,
                       swap, commission, open_time, close_time, duration_sec, mfe, mae, tag,
                       closed_by, has_shot,
                       NULL, NULL, NULL,
                       recorded_at
                FROM journal_legacy
                """
            )
            self._db.execute("DROP TABLE journal_legacy")

    @staticmethod
    def _state_key(key: str, login: int) -> str:
        return f"{int(login)}:{key}"

    def migrate_legacy(self, login: int) -> None:
        """把旧版没有账户维度的数据归到第一个连上的真实账户。"""
        if login <= 0:
            return
        with self._lock:
            for table in ("journal", "executions", "alerts", "intents"):
                self._db.execute(
                    f"UPDATE {table} SET login=? WHERE login=0",
                    (int(login),),
                )
            for key in ("halted", "trailing", "autoBreakeven", "watchlist"):
                scoped = self._state_key(key, login)
                row = self._db.execute(
                    "SELECT value FROM state WHERE key=?", (scoped,)
                ).fetchone()
                legacy = self._db.execute(
                    "SELECT value FROM state WHERE key=?", (key,)
                ).fetchone()
                if legacy is not None:
                    if row is None:
                        self._db.execute(
                            "UPDATE state SET key=? WHERE key=?", (scoped, key)
                        )
                    else:
                        self._db.execute("DELETE FROM state WHERE key=?", (key,))
            self._db.commit()

    # ---------- 账户元信息（跨账户统计 / 已删除账户历史） ----------

    def account_meta_upsert(self, login: int, **fields: Any) -> dict[str, Any] | None:
        """写入账户元信息；只更新调用方明确给出的字段，空值不覆盖已有值。"""
        login = int(login)
        if login <= 0:
            return None
        allowed = (
            "label",
            "server",
            "company",
            "currency",
            "account_id",
            "last_server_offset",
            "last_balance",
            "last_equity",
        )
        now = int(time.time())
        with self._lock:
            self._db.execute(
                """INSERT OR IGNORE INTO account_meta (login, label, created_at, updated_at)
                   VALUES (?, ?, ?, ?)""",
                (login, f"登录号 {login}", now, now),
            )
            sets = ["updated_at=?", "removed_at=NULL"]
            args: list[Any] = [now]
            for key in allowed:
                value = fields.get(key)
                if value is None:
                    continue
                if isinstance(value, str):
                    value = value.strip()
                    if not value:
                        continue
                sets.append(f"{key}=?")
                args.append(value)
            args.append(login)
            self._db.execute(
                f"UPDATE account_meta SET {', '.join(sets)} WHERE login=?", args
            )
            row = self._db.execute(
                "SELECT * FROM account_meta WHERE login=?", (login,)
            ).fetchone()
            self._db.commit()
        return dict(row) if row is not None else None

    def account_meta_touch_sync(
        self,
        login: int,
        first_trade_at: int | None = None,
        last_trade_at: int | None = None,
    ) -> None:
        """记录一次日志同步：更新同步时间与交易的首次/最近时间。"""
        login = int(login)
        if login <= 0:
            return
        now = int(time.time())
        with self._lock:
            self._db.execute(
                """INSERT OR IGNORE INTO account_meta (login, label, created_at, updated_at)
                   VALUES (?, ?, ?, ?)""",
                (login, f"登录号 {login}", now, now),
            )
            self._db.execute(
                """UPDATE account_meta SET
                       first_trade_at = CASE
                           WHEN ? IS NULL THEN first_trade_at
                           WHEN first_trade_at IS NULL OR ? < first_trade_at THEN ?
                           ELSE first_trade_at END,
                       last_trade_at = CASE
                           WHEN ? IS NULL THEN last_trade_at
                           WHEN last_trade_at IS NULL OR ? > last_trade_at THEN ?
                           ELSE last_trade_at END,
                       last_sync_at=?,
                       updated_at=?
                   WHERE login=?""",
                (
                    first_trade_at,
                    first_trade_at,
                    first_trade_at,
                    last_trade_at,
                    last_trade_at,
                    last_trade_at,
                    now,
                    now,
                    login,
                ),
            )
            self._db.commit()

    def account_meta_mark_removed(self, login: int) -> None:
        """账户从配置删除：保留历史，只标记移除时间。"""
        login = int(login)
        if login <= 0:
            return
        now = int(time.time())
        with self._lock:
            self._db.execute(
                """UPDATE account_meta SET removed_at=?, updated_at=?
                   WHERE login=? AND removed_at IS NULL""",
                (now, now, login),
            )
            self._db.commit()

    def account_meta_list(self) -> list[dict[str, Any]]:
        """选择器与账户管理用的账户列表，附带 journal 里的交易笔数。"""
        with self._lock:
            rows = self._db.execute(
                """SELECT m.*,
                          (SELECT COUNT(*) FROM journal j WHERE j.login = m.login) AS trades,
                          (SELECT MIN(j.close_time) FROM journal j
                            WHERE j.login = m.login) AS first_close_time,
                          (SELECT MAX(j.close_time) FROM journal j
                            WHERE j.login = m.login) AS last_close_time
                   FROM account_meta m
                   ORDER BY (m.removed_at IS NOT NULL), m.login"""
            ).fetchall()
        return [dict(r) for r in rows]

    def account_meta_get(self, login: int) -> dict[str, Any] | None:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM account_meta WHERE login=?", (int(login),)
            ).fetchone()
        return dict(row) if row is not None else None

    def account_meta_logins(self) -> list[int]:
        with self._lock:
            rows = self._db.execute(
                "SELECT login FROM account_meta ORDER BY login"
            ).fetchall()
        return [int(r["login"]) for r in rows]

    # ---------- 持久化的小状态（停机开关 / 移动止损计划） ----------

    def get_state(self, key: str, login: int = 0) -> Any:
        scoped = self._state_key(key, login) if login else key
        with self._lock:
            row = self._db.execute("SELECT value FROM state WHERE key=?", (scoped,)).fetchone()
        if row is None or row["value"] is None:
            return None
        try:
            return json.loads(row["value"])
        except json.JSONDecodeError:
            return None

    def set_state(self, key: str, value: Any, login: int = 0) -> None:
        scoped = self._state_key(key, login) if login else key
        with self._lock:
            if value is None:
                self._db.execute("DELETE FROM state WHERE key=?", (scoped,))
            else:
                self._db.execute(
                    """
                    INSERT INTO state (key, value, updated_at) VALUES (?, ?, ?)
                    ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at
                    """,
                    (scoped, json.dumps(value, ensure_ascii=False), int(time.time())),
                )
            self._db.commit()

    # ---------- intents ----------

    def save_intent(self, intent: dict[str, Any]) -> None:
        now = int(time.time())
        with self._lock:
            self._db.execute(
                """
                INSERT INTO intents
                    (client_id, login, symbol, side, type, volume, price, sl, tp, state, ticket, created_at, updated_at, error, tag, method, request)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(client_id) DO UPDATE SET
                    state=excluded.state,
                    ticket=excluded.ticket,
                    updated_at=excluded.updated_at,
                    error=excluded.error,
                    tag=COALESCE(excluded.tag, intents.tag),
                    method=COALESCE(excluded.method, intents.method),
                    request=COALESCE(excluded.request, intents.request)
                """,
                (
                    intent["client_id"],
                    int(intent.get("login") or 0),
                    intent["symbol"],
                    intent["side"],
                    intent["type"],
                    float(intent["volume"]),
                    intent.get("price"),
                    intent.get("sl"),
                    intent.get("tp"),
                    intent["state"],
                    intent.get("ticket"),
                    intent.get("created_at", now),
                    now,
                    intent.get("error"),
                    intent.get("tag"),
                    intent.get("method"),
                    intent.get("request"),
                ),
            )
            self._db.commit()

    def update_intent(
        self,
        client_id: str,
        state: str,
        ticket: int | None = None,
        error: str | None = None,
        login: int = 0,
    ) -> None:
        with self._lock:
            self._db.execute(
                """UPDATE intents SET state=?, ticket=COALESCE(?, ticket), error=?, updated_at=?
                   WHERE client_id=? AND login=?""",
                (state, ticket, error, int(time.time()), client_id, int(login)),
            )
            self._db.commit()

    def get_intent(self, client_id: str, login: int = 0) -> dict[str, Any] | None:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM intents WHERE client_id=? AND login=?",
                (client_id, int(login)),
            ).fetchone()
        return dict(row) if row else None

    def recent_intents(self, limit: int = 50, login: int = 0) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._db.execute(
                "SELECT * FROM intents WHERE login=? ORDER BY created_at DESC LIMIT ?",
                (int(login), int(limit)),
            ).fetchall()
        return [dict(r) for r in rows]

    def recent_duplicate(
        self, symbol: str, side: str, price: float, within_sec: int = 3, login: int = 0
    ) -> bool:
        since = int(time.time()) - within_sec
        with self._lock:
            row = self._db.execute(
                """
                SELECT 1 FROM intents
                WHERE symbol=? AND side=? AND ABS(COALESCE(price, 0) - ?) < 0.0000001
                  AND created_at >= ? AND login=?
                  AND (method IS NULL OR method='order.place')
                  AND state IN ('sending', 'accepted', 'filled', 'working')
                LIMIT 1
                """,
                (symbol, side, float(price), since, int(login)),
            ).fetchone()
        return row is not None

    # ---------- journal（闭合交易的日志与统计原料） ----------

    def upsert_journal(self, record: dict[str, Any]) -> None:
        with self._lock:
            self._db.execute(
                """
                INSERT INTO journal
                    (login, position_id, symbol, side, volume, entry_price, exit_price, profit,
                     swap, commission, open_time, close_time, duration_sec, mfe, mae,
                     tag, closed_by, risk, risk_source, sl, tp, recorded_at, server_offset, fills)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(login, position_id) DO UPDATE SET
                    exit_price=excluded.exit_price,
                    profit=excluded.profit,
                    swap=excluded.swap,
                    commission=excluded.commission,
                    close_time=excluded.close_time,
                    duration_sec=excluded.duration_sec,
                    mfe=excluded.mfe,
                    mae=excluded.mae,
                    closed_by=excluded.closed_by,
                    recorded_at=excluded.recorded_at,
                    risk=CASE
                        WHEN journal.risk IS NULL OR journal.risk <= 0
                        THEN excluded.risk ELSE journal.risk END,
                    risk_source=CASE
                        WHEN journal.risk IS NULL OR journal.risk <= 0
                        THEN excluded.risk_source ELSE journal.risk_source END,
                    sl=COALESCE(journal.sl, excluded.sl),
                    tp=COALESCE(journal.tp, excluded.tp),
                    tag=COALESCE(journal.tag, excluded.tag),
                    server_offset=COALESCE(journal.server_offset, excluded.server_offset),
                    fills=COALESCE(journal.fills, excluded.fills)
                """,
                (
                    int(record.get("login") or 0),
                    int(record["position_id"]),
                    record["symbol"],
                    record["side"],
                    float(record["volume"]),
                    float(record["entry_price"]),
                    float(record["exit_price"]),
                    float(record["profit"]),
                    float(record.get("swap") or 0),
                    float(record.get("commission") or 0),
                    int(record["open_time"]),
                    int(record["close_time"]),
                    int(record["duration_sec"]),
                    record.get("mfe"),
                    record.get("mae"),
                    record.get("tag"),
                    record.get("closed_by"),
                    record.get("risk"),
                    record.get("risk_source"),
                    _positive_or_none(record.get("sl")),
                    _positive_or_none(record.get("tp")),
                    int(time.time()),
                    (
                        int(record["server_offset"])
                        if record.get("server_offset") is not None
                        else None
                    ),
                    _fills_json(record.get("fills")),
                ),
            )
            self._db.commit()

    def journal_list(
        self,
        limit: int = 200,
        since: int = 0,
        login: int = 0,
        filters: dict[str, Any] | None = None,
        logins: list[int] | None = None,
    ) -> list[dict[str, Any]]:
        clauses, args = _journal_filter_sql(filters)
        login_sql, login_args = _login_list_filter(login, logins, "j.login")
        where = " AND ".join([login_sql, "j.close_time >= ?", *clauses])
        with self._lock:
            rows = self._db.execute(
                f"""SELECT j.*, n.reviewed_at AS reviewed_at
                   FROM journal j
                   LEFT JOIN trade_notes n
                     ON n.login = j.login AND n.position_id = j.position_id
                   WHERE {where}
                   ORDER BY j.close_time DESC LIMIT ?""",
                (*login_args, int(since), *args, int(limit)),
            ).fetchall()
        return [_journal_row(r) for r in rows]

    def journal_get(self, position_id: int, login: int = 0) -> dict[str, Any] | None:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM journal WHERE login=? AND position_id=?",
                (int(login), int(position_id)),
            ).fetchone()
        return _journal_row(row) if row else None

    def journal_set_tag(self, position_id: int, tag: str | None, login: int = 0) -> None:
        with self._lock:
            self._db.execute(
                "UPDATE journal SET tag=? WHERE login=? AND position_id=?",
                (tag, int(login), int(position_id)),
            )
            self._db.commit()

    def journal_set_shot(self, position_id: int, login: int = 0) -> None:
        with self._lock:
            self._db.execute(
                "UPDATE journal SET has_shot=1 WHERE login=? AND position_id=?",
                (int(login), int(position_id)),
            )
            self._db.commit()

    def journal_backfill_offset(self, login: int, offset: int) -> int:
        """老记录没有服务器时区差时补一次；已有值的不覆盖。"""
        with self._lock:
            cursor = self._db.execute(
                "UPDATE journal SET server_offset=? WHERE login=? AND server_offset IS NULL",
                (int(offset), int(login)),
            )
            self._db.commit()
            return int(cursor.rowcount or 0)

    def journal_offset_near(self, login: int, close_time: int) -> int | None:
        """同一账户里离该时间最近的已知服务器偏移，用于补齐时区为空的老记录。"""
        if int(login) <= 0:
            return None
        with self._lock:
            row = self._db.execute(
                """SELECT server_offset FROM journal
                   WHERE login=? AND server_offset IS NOT NULL
                   ORDER BY ABS(close_time-?) LIMIT 1""",
                (int(login), int(close_time)),
            ).fetchone()
        return int(row["server_offset"]) if row else None

    def journal_tag_for_position(self, position_id: int, login: int = 0) -> str | None:
        with self._lock:
            row = self._db.execute(
                """SELECT tag FROM intents
                   WHERE ticket=? AND login=? AND tag IS NOT NULL AND tag != ''
                   ORDER BY created_at DESC LIMIT 1""",
                (int(position_id), int(login)),
            ).fetchone()
        return str(row["tag"]) if row else None

    def intent_sl_map(self, login: int, tickets: list[int]) -> dict[int, float]:
        """每笔持仓最初下单时带的止损价，用来把盈亏折算成 R。

        同一 ticket 可能有多条意图（重试/改单），按时间取最早一条非空止损。
        """
        unique = sorted({int(ticket) for ticket in tickets if ticket})
        out: dict[int, float] = {}
        with self._lock:
            for start in range(0, len(unique), 500):
                chunk = unique[start : start + 500]
                marks = ",".join("?" * len(chunk))
                rows = self._db.execute(
                    f"""SELECT ticket, sl FROM intents
                        WHERE login=? AND sl IS NOT NULL AND ticket IN ({marks})
                          AND (method IS NULL OR method='order.place')
                        ORDER BY created_at ASC""",
                    (int(login), *chunk),
                ).fetchall()
                for row in rows:
                    out.setdefault(int(row["ticket"]), float(row["sl"]))
        return out

    def journal_export(
        self, login: int = 0, since: int = 0, logins: list[int] | None = None
    ) -> list[dict[str, Any]]:
        """导出用：区间内全部已平仓交易，不设条数上限。"""
        login_sql, login_args = _login_list_filter(login, logins, "login")
        with self._lock:
            rows = self._db.execute(
                f"""SELECT * FROM journal WHERE {login_sql} AND close_time>=?
                   ORDER BY close_time ASC""",
                (*login_args, int(since)),
            ).fetchall()
        return [dict(r) for r in rows]

    def journal_set_risks(
        self, login: int, values: dict[int, tuple[float, str]]
    ) -> None:
        """批量补写初始风险：只填空值，不覆盖已经记录的风险。"""
        if not values:
            return
        with self._lock:
            self._db.executemany(
                """UPDATE journal SET risk=?, risk_source=?
                   WHERE login=? AND position_id=? AND (risk IS NULL OR risk <= 0)""",
                [
                    (float(risk), source, int(login), int(ticket))
                    for ticket, (risk, source) in values.items()
                    if risk is not None and risk > 0
                ],
            )
            self._db.commit()

    def journal_set_levels(
        self, login: int, values: dict[int, tuple[float | None, float | None]]
    ) -> None:
        """批量补写开仓订单的止损/止盈价：只填空值，不覆盖已有的。"""
        if not values:
            return
        with self._lock:
            self._db.executemany(
                """UPDATE journal SET
                       sl=COALESCE(sl, ?),
                       tp=COALESCE(tp, ?)
                   WHERE login=? AND position_id=?""",
                [
                    (_positive_or_none(sl), _positive_or_none(tp), int(login), int(ticket))
                    for ticket, (sl, tp) in values.items()
                ],
            )
            self._db.commit()

    def journal_set_fills(
        self, login: int, values: dict[int, list[dict[str, Any]]]
    ) -> None:
        """批量补写逐笔成交：只填还没有明细的老记录，不覆盖新记录的。"""
        if not values:
            return
        rows = []
        for ticket, fills in values.items():
            stored = _fills_json(fills)
            if stored is None:
                continue
            rows.append((stored, int(login), int(ticket)))
        if not rows:
            return
        with self._lock:
            self._db.executemany(
                """UPDATE journal SET fills=?
                   WHERE login=? AND position_id=? AND fills IS NULL""",
                rows,
            )
            self._db.commit()

    # ---------- 持仓初始风险（开仓时/改止损时落库） ----------

    def record_position_risk(self, record: dict[str, Any]) -> bool:
        """记录一笔持仓的初始风险；同一 ticket 只保留第一次记录。"""
        with self._lock:
            cur = self._db.execute(
                """INSERT INTO position_risk
                       (login, position_id, symbol, side, volume, entry, sl, risk, source, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(login, position_id) DO NOTHING""",
                (
                    int(record.get("login") or 0),
                    int(record["position_id"]),
                    str(record["symbol"]),
                    str(record["side"]),
                    float(record["volume"]),
                    float(record["entry"]),
                    float(record["sl"]),
                    float(record["risk"]),
                    str(record.get("source") or "position"),
                    int(record.get("created_at") or time.time()),
                ),
            )
            self._db.commit()
            return cur.rowcount > 0

    def position_risk_map(self, login: int, tickets: list[int]) -> dict[int, dict[str, Any]]:
        unique = sorted({int(ticket) for ticket in tickets if ticket})
        out: dict[int, dict[str, Any]] = {}
        with self._lock:
            for start in range(0, len(unique), 500):
                chunk = unique[start : start + 500]
                marks = ",".join("?" * len(chunk))
                rows = self._db.execute(
                    f"""SELECT position_id, risk, source, entry, sl, volume
                        FROM position_risk
                        WHERE login=? AND position_id IN ({marks})""",
                    (int(login), *chunk),
                ).fetchall()
                for row in rows:
                    out[int(row["position_id"])] = {
                        "risk": float(row["risk"]),
                        "source": str(row["source"] or "position"),
                        "entry": float(row["entry"]),
                        "sl": float(row["sl"]),
                        "volume": float(row["volume"]),
                    }
        return out

    # ---------- alerts ----------

    def alerts_list(self, login: int = 0) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._db.execute(
                "SELECT * FROM alerts WHERE login=? ORDER BY id DESC", (int(login),)
            ).fetchall()
        return [dict(r) for r in rows]

    def alert_get(self, alert_id: int, login: int = 0) -> dict[str, Any] | None:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM alerts WHERE id=? AND login=?",
                (int(alert_id), int(login)),
            ).fetchone()
        return dict(row) if row else None

    def alert_create(
        self,
        symbol: str,
        kind: str,
        price: float,
        note: str | None,
        repeat: bool,
        cooldown_sec: int,
        login: int = 0,
    ) -> dict[str, Any]:
        now = int(time.time())
        with self._lock:
            cur = self._db.execute(
                """INSERT INTO alerts
                       (login, symbol, kind, price, note, enabled, repeat, cooldown_sec, created_at)
                   VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)""",
                (
                    int(login),
                    symbol,
                    kind,
                    float(price),
                    note,
                    1 if repeat else 0,
                    int(cooldown_sec),
                    now,
                ),
            )
            self._db.commit()
            alert_id = int(cur.lastrowid)
        return self.alert_get(alert_id, login) or {}

    def alert_update(
        self, alert_id: int, fields: dict[str, Any], login: int = 0
    ) -> dict[str, Any] | None:
        allowed = {"symbol", "kind", "price", "note", "enabled", "repeat", "cooldown_sec"}
        sets = {key: value for key, value in fields.items() if key in allowed}
        if not sets:
            return self.alert_get(alert_id, login)
        columns = ", ".join(f"{key}=?" for key in sets)
        with self._lock:
            self._db.execute(
                f"UPDATE alerts SET {columns} WHERE id=? AND login=?",
                (*sets.values(), int(alert_id), int(login)),
            )
            self._db.commit()
        return self.alert_get(alert_id, login)

    def alert_delete(self, alert_id: int, login: int = 0) -> None:
        with self._lock:
            self._db.execute(
                "DELETE FROM alerts WHERE id=? AND login=?",
                (int(alert_id), int(login)),
            )
            self._db.commit()

    def alert_mark_triggered(self, alert_id: int, disable: bool, login: int = 0) -> None:
        now = int(time.time())
        with self._lock:
            self._db.execute(
                """UPDATE alerts SET triggered_at=?, trigger_count=trigger_count+1,
                       enabled=CASE WHEN ? THEN 0 ELSE enabled END
                   WHERE id=? AND login=?""",
                (now, 1 if disable else 0, int(alert_id), int(login)),
            )
            self._db.commit()

    # ---------- 执行质量（点差 / 滑点 / 延迟 / 拒单） ----------

    def record_execution(self, record: dict[str, Any]) -> None:
        with self._lock:
            self._db.execute(
                """
                INSERT INTO executions
                    (client_id, login, ticket, symbol, side, type, volume, requested_price,
                     fill_price, spread_points, slippage_points, latency_ms, retcode,
                     state, reason, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    record["client_id"],
                    int(record.get("login") or 0),
                    record.get("ticket"),
                    record["symbol"],
                    record["side"],
                    record["type"],
                    float(record["volume"]),
                    record.get("requested_price"),
                    record.get("fill_price"),
                    record.get("spread_points"),
                    record.get("slippage_points"),
                    record.get("latency_ms"),
                    int(record.get("retcode") or 0),
                    record["state"],
                    record.get("reason"),
                    int(record.get("created_at") or time.time()),
                ),
            )
            self._db.commit()

    def execution_list(
        self,
        days: int = 30,
        limit: int = 200,
        login: int = 0,
        logins: list[int] | None = None,
    ) -> list[dict[str, Any]]:
        since = int(time.time()) - max(1, days) * 86400
        login_sql, login_args = _login_list_filter(login, logins, "login")
        with self._lock:
            rows = self._db.execute(
                f"""SELECT * FROM executions WHERE {login_sql} AND created_at>=?
                   ORDER BY id DESC LIMIT ?""",
                (*login_args, since, int(limit)),
            ).fetchall()
        return [dict(r) for r in rows]

    def execution_rows_between(
        self, login: int, start: int, end: int
    ) -> list[dict[str, Any]]:
        """某个时间窗内的下单记录（created_at 为本地 epoch），供盘后总结按日取数。"""
        with self._lock:
            rows = self._db.execute(
                """SELECT * FROM executions
                   WHERE login=? AND created_at>=? AND created_at<?
                   ORDER BY created_at ASC""",
                (int(login), int(start), int(end)),
            ).fetchall()
        return [dict(row) for row in rows]

    def _review_tz(self) -> int:
        """复盘时区，和报表/分析页共用一份设置。"""
        value = self.review_setting_get("timezone_offset_min")
        if isinstance(value, (int, float)) and -12 * 60 <= int(value) <= 14 * 60:
            return int(value)
        dst = time.daylight and time.localtime().tm_isdst
        return int(-(time.altzone if dst else time.timezone) // 60)

    def execution_stats(
        self, days: int = 30, login: int = 0, logins: list[int] | None = None
    ) -> dict[str, Any]:
        # days<=0 表示全部历史；其余按复盘时区的自然日，与 journal.stats 一致
        tz = self._review_tz()
        if days <= 0:
            since = 0
        else:
            now = int(time.time())
            local_midnight = ((now + tz * 60) // 86400) * 86400
            since = max(0, local_midnight - (days - 1) * 86400 - tz * 60)
        login_sql, login_args = _login_list_filter(login, logins, "login")
        with self._lock:
            rows = [
                dict(r)
                for r in self._db.execute(
                    f"""SELECT * FROM executions WHERE {login_sql} AND created_at>=?
                       ORDER BY id ASC""",
                    (*login_args, since),
                ).fetchall()
            ]
        filled = [r for r in rows if r["state"] in ("filled", "accepted", "working")]
        rejected = [r for r in rows if r["state"] == "rejected"]
        unknown = [r for r in rows if r["state"] == "unknown"]
        spreads = [float(r["spread_points"]) for r in rows if r["spread_points"] is not None]
        slips = [
            float(r["slippage_points"])
            for r in filled
            if r["slippage_points"] is not None
        ]
        latencies = sorted(float(r["latency_ms"]) for r in rows if r["latency_ms"] is not None)

        def percentile(items: list[float], pct: float) -> float | None:
            if not items:
                return None
            index = min(len(items) - 1, max(0, round((len(items) - 1) * pct)))
            return round(items[index], 1)

        def avg(items: list[float]) -> float | None:
            return round(sum(items) / len(items), 2) if items else None

        def pct(items: list[float], pct_value: float) -> float | None:
            return round(sum(1 for item in items if item > 0) / len(items) * 100, 1) if items else None

        buckets: dict[str, dict[str, Any]] = {}
        for row in rows:
            key = str(row["symbol"])
            item = buckets.setdefault(
                key,
                {"key": key, "count": 0, "filled": 0, "rejected": 0, "spreadSum": 0.0,
                 "spreadN": 0, "slipSum": 0.0, "slipN": 0, "latSum": 0.0, "latN": 0},
            )
            item["count"] += 1
            if row["state"] in ("filled", "accepted", "working"):
                item["filled"] += 1
            if row["state"] == "rejected":
                item["rejected"] += 1
            if row["spread_points"] is not None:
                item["spreadSum"] += float(row["spread_points"])
                item["spreadN"] += 1
            if row["slippage_points"] is not None:
                item["slipSum"] += float(row["slippage_points"])
                item["slipN"] += 1
            if row["latency_ms"] is not None:
                item["latSum"] += float(row["latency_ms"])
                item["latN"] += 1
        by_symbol = []
        for item in buckets.values():
            by_symbol.append(
                {
                    "key": item["key"],
                    "count": item["count"],
                    "filled": item["filled"],
                    "rejected": item["rejected"],
                    "avgSpread": round(item["spreadSum"] / item["spreadN"], 1)
                    if item["spreadN"]
                    else None,
                    "avgSlippage": round(item["slipSum"] / item["slipN"], 2)
                    if item["slipN"]
                    else None,
                    "avgLatency": round(item["latSum"] / item["latN"], 0)
                    if item["latN"]
                    else None,
                }
            )
        by_symbol.sort(key=lambda x: x["count"], reverse=True)

        reasons: dict[str, int] = {}
        for row in rejected + unknown:
            key = str(row.get("reason") or "未记录原因")
            reasons[key] = reasons.get(key, 0) + 1
        reject_reasons = [
            {"key": key, "count": count}
            for key, count in sorted(reasons.items(), key=lambda kv: kv[1], reverse=True)
        ]

        by_hour: dict[str, dict[str, Any]] = {}
        for row in rows:
            hour = datetime.fromtimestamp(
                int(row["created_at"]) + tz * 60, timezone.utc
            ).strftime("%H:00")
            item = by_hour.setdefault(hour, {"key": hour, "count": 0, "rejected": 0})
            item["count"] += 1
            if row["state"] in ("rejected", "unknown"):
                item["rejected"] += 1
        hours = sorted(by_hour.values(), key=lambda x: x["key"])

        return {
            "days": days,
            "summary": {
                "total": len(rows),
                "filled": len(filled),
                "rejected": len(rejected),
                "unknown": len(unknown),
                "avgSpread": avg(spreads),
                "avgSlippage": avg(slips),
                "slipPositivePct": pct(slips, 0),
                "maxSlippage": round(max(slips), 2) if slips else None,
                "avgLatency": round(sum(latencies) / len(latencies), 0) if latencies else None,
                "p50Latency": percentile(latencies, 0.5),
                "p90Latency": percentile(latencies, 0.9),
                "maxLatency": round(max(latencies), 0) if latencies else None,
            },
            "bySymbol": by_symbol,
            "byHour": hours,
            "rejectReasons": reject_reasons,
            "rows": list(reversed(rows))[: int(200)],
        }

    def execution_entry_map(self, login: int, since: int) -> dict[int, dict[str, float | None]]:
        """每笔成交的入场执行成本（点差 / 滑点），每个 ticket 取第一条记录。"""
        with self._lock:
            rows = self._db.execute(
                """SELECT ticket, spread_points, slippage_points FROM executions
                   WHERE login=? AND created_at>=? AND ticket IS NOT NULL
                   ORDER BY id ASC""",
                (int(login), int(since)),
            ).fetchall()
        out: dict[int, dict[str, float | None]] = {}
        for row in rows:
            ticket = int(row["ticket"])
            if ticket in out:
                continue
            out[ticket] = {
                "spread": float(row["spread_points"])
                if row["spread_points"] is not None
                else None,
                "slippage": float(row["slippage_points"])
                if row["slippage_points"] is not None
                else None,
            }
        return out

    # ---------- 复盘：日笔记 / 策略 / 规则 ----------

    def review_setting_get(self, key: str, default: Any = None) -> Any:
        with self._lock:
            row = self._db.execute(
                "SELECT value FROM review_settings WHERE key=?", (key,)
            ).fetchone()
        if row is None:
            return default
        try:
            return json.loads(row["value"])
        except json.JSONDecodeError:
            return default

    def review_setting_set(self, key: str, value: Any) -> None:
        with self._lock:
            self._db.execute(
                """
                INSERT INTO review_settings (key, value) VALUES (?, ?)
                ON CONFLICT(key) DO UPDATE SET value=excluded.value
                """,
                (key, json.dumps(value, ensure_ascii=False)),
            )
            self._db.commit()

    # ---------- AI 复盘缓存 ----------

    def ai_review_get(
        self,
        login: int,
        kind: str,
        day: str,
        provider: str,
        model: str,
        payload_hash: str,
    ) -> dict[str, Any] | None:
        with self._lock:
            row = self._db.execute(
                """
                SELECT text, created_at, input_tokens, output_tokens FROM ai_reviews
                WHERE login=? AND kind=? AND day=? AND provider=? AND model=?
                  AND payload_hash=?
                """,
                (login, kind, day, provider, model, payload_hash),
            ).fetchone()
        if row is None:
            return None
        return {
            "text": row["text"],
            "createdAt": int(row["created_at"]),
            "inputTokens": row["input_tokens"],
            "outputTokens": row["output_tokens"],
        }

    def ai_review_save(
        self,
        login: int,
        kind: str,
        day: str,
        provider: str,
        model: str,
        text: str,
        created_at: int,
        payload_hash: str,
        input_tokens: int | None = None,
        output_tokens: int | None = None,
        payload: str | None = None,
    ) -> None:
        with self._lock:
            self._db.execute(
                """
                INSERT INTO ai_reviews
                    (login, kind, day, provider, model, created_at, text, payload_hash,
                     input_tokens, output_tokens, payload)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(login, kind, day, provider, model)
                DO UPDATE SET created_at=excluded.created_at, text=excluded.text,
                              payload_hash=excluded.payload_hash,
                              input_tokens=excluded.input_tokens,
                              output_tokens=excluded.output_tokens,
                              payload=excluded.payload
                """,
                (
                    login,
                    kind,
                    day,
                    provider,
                    model,
                    created_at,
                    text,
                    payload_hash,
                    input_tokens,
                    output_tokens,
                    payload,
                ),
            )
            self._db.commit()

    def ai_review_clear(self, login: int, kind: str, day: str) -> int:
        with self._lock:
            cursor = self._db.execute(
                "DELETE FROM ai_reviews WHERE login=? AND kind=? AND day=?",
                (login, kind, day),
            )
            self._db.commit()
            return cursor.rowcount

    def ai_review_latest(
        self, login: int, kind: str, day: str
    ) -> dict[str, Any] | None:
        """取该锚点最近一次生成的复盘，追问只基于用户实际看到过的正文。"""
        with self._lock:
            row = self._db.execute(
                """
                SELECT text, provider, model, created_at, payload, input_tokens, output_tokens
                FROM ai_reviews
                WHERE login=? AND kind=? AND day=?
                ORDER BY created_at DESC, id DESC LIMIT 1
                """,
                (login, kind, day),
            ).fetchone()
        if row is None:
            return None
        payload = None
        if row["payload"]:
            try:
                parsed = json.loads(row["payload"])
            except ValueError:
                parsed = None
            if isinstance(parsed, dict):
                payload = parsed
        return {
            "text": row["text"],
            "provider": row["provider"],
            "model": row["model"],
            "createdAt": int(row["created_at"]),
            "payload": payload,
            "inputTokens": row["input_tokens"],
            "outputTokens": row["output_tokens"],
        }

    def ai_reviews_recent(
        self, login: int = 0, since: int = 0, limit: int = 12
    ) -> list[dict[str, Any]]:
        """最近生成过的复盘正文，供规则候选提取「问题」与「下次怎么做」。"""
        with self._lock:
            rows = self._db.execute(
                """
                SELECT kind, day, text, provider, model, created_at
                FROM ai_reviews
                WHERE login=? AND created_at>=?
                ORDER BY created_at DESC, id DESC LIMIT ?
                """,
                (int(login), int(since), int(limit)),
            ).fetchall()
        return [dict(row) for row in rows]

    def ai_review_exists_between(
        self, login: int, kind: str, start_day: str, end_day: str
    ) -> bool:
        """本地日期字符串区间内是否已经生成过该类复盘；用于到期提醒，不出网。"""
        with self._lock:
            row = self._db.execute(
                """
                SELECT 1 FROM ai_reviews
                WHERE login=? AND kind=? AND day>=? AND day<=?
                LIMIT 1
                """,
                (int(login), kind, start_day, end_day),
            ).fetchone()
        return row is not None

    # ---------- AI 研判记录 ----------

    def ai_views_add(
        self,
        login: int,
        symbol: str,
        timeframe: str,
        as_of: str,
        snapshot_hash: str,
        provider: str,
        model: str,
        direction: str,
        confidence: str,
        horizon_bars: int,
        price_at_call: float | None,
        atr_at_call: float | None,
        text: str,
        created_at: int,
    ) -> int:
        with self._lock:
            cursor = self._db.execute(
                """
                INSERT INTO ai_views
                    (login, symbol, timeframe, as_of, snapshot_hash, provider, model,
                     direction, confidence, horizon_bars, price_at_call, atr_at_call,
                     text, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    int(login),
                    symbol,
                    timeframe,
                    as_of,
                    snapshot_hash,
                    provider,
                    model,
                    direction,
                    confidence,
                    int(horizon_bars),
                    price_at_call,
                    atr_at_call,
                    text,
                    int(created_at),
                ),
            )
            self._db.commit()
            return int(cursor.lastrowid)

    def ai_views_cache(
        self,
        login: int,
        symbol: str,
        timeframe: str,
        snapshot_hash: str,
        provider: str,
        model: str,
        since: int,
    ) -> dict[str, Any] | None:
        """同一快照 + 周期 + 模型在 TTL 内只计费一次。"""
        with self._lock:
            row = self._db.execute(
                """
                SELECT * FROM ai_views
                WHERE login=? AND symbol=? AND timeframe=? AND snapshot_hash=?
                  AND provider=? AND model=? AND created_at>=?
                ORDER BY created_at DESC, id DESC LIMIT 1
                """,
                (int(login), symbol, timeframe, snapshot_hash, provider, model, int(since)),
            ).fetchone()
        return dict(row) if row else None

    def ai_view_get(self, view_id: int, login: int) -> dict[str, Any] | None:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM ai_views WHERE id=? AND login=?",
                (int(view_id), int(login)),
            ).fetchone()
        return dict(row) if row else None

    def ai_views_pending(self, login: int, limit: int = 30) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._db.execute(
                """
                SELECT * FROM ai_views
                WHERE login=? AND evaluated_at IS NULL
                ORDER BY created_at ASC, id ASC LIMIT ?
                """,
                (int(login), int(limit)),
            ).fetchall()
        return [dict(row) for row in rows]

    def ai_view_update(
        self,
        view_id: int,
        outcome: str,
        realized_move: float | None,
        evaluated_at: int,
    ) -> None:
        with self._lock:
            self._db.execute(
                """
                UPDATE ai_views SET outcome=?, realized_move=?, evaluated_at=?
                WHERE id=? AND evaluated_at IS NULL
                """,
                (outcome, realized_move, int(evaluated_at), int(view_id)),
            )
            self._db.commit()

    def ai_views_recent(self, login: int, limit: int = 100) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._db.execute(
                """
                SELECT * FROM ai_views WHERE login=?
                ORDER BY created_at DESC, id DESC LIMIT ?
                """,
                (int(login), int(limit)),
            ).fetchall()
        return [dict(row) for row in rows]

    # ---------- AI 用量 ----------

    def ai_usage_add(
        self,
        login: int,
        task: str,
        profile: str,
        provider: str,
        model: str,
        at: int,
        input_tokens: int | None = None,
        output_tokens: int | None = None,
        cached: bool = False,
    ) -> None:
        with self._lock:
            self._db.execute(
                """
                INSERT INTO ai_usage
                    (login, task, profile, provider, model, at,
                     input_tokens, output_tokens, cached)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    int(login),
                    task,
                    profile,
                    provider,
                    model,
                    int(at),
                    input_tokens,
                    output_tokens,
                    1 if cached else 0,
                ),
            )
            self._db.commit()

    @staticmethod
    def _usage_bounds() -> tuple[int, int]:
        now = datetime.now()
        today_start = now.replace(hour=0, minute=0, second=0, microsecond=0)
        month_start = today_start.replace(day=1)
        return int(today_start.timestamp()), int(month_start.timestamp())

    def ai_usage_today(self, login: int) -> int:
        today_start, _ = self._usage_bounds()
        with self._lock:
            row = self._db.execute(
                """
                SELECT COALESCE(SUM(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)), 0)
                    AS total
                FROM ai_usage WHERE login=? AND at >= ?
                """,
                (int(login), today_start),
            ).fetchone()
        return int(row["total"] or 0)

    def ai_usage_summary(self, login: int) -> dict[str, Any]:
        today_start, month_start = self._usage_bounds()

        def totals(since: int) -> dict[str, int]:
            row = self._db.execute(
                """
                SELECT COUNT(*) AS calls,
                       COALESCE(SUM(input_tokens), 0) AS input,
                       COALESCE(SUM(output_tokens), 0) AS output
                FROM ai_usage WHERE login=? AND at >= ? AND cached=0
                """,
                (int(login), since),
            ).fetchone()
            return {
                "calls": int(row["calls"] or 0),
                "input": int(row["input"] or 0),
                "output": int(row["output"] or 0),
            }

        with self._lock:
            month = totals(month_start)
            today = totals(today_start)
            rows = self._db.execute(
                """
                SELECT task,
                       COUNT(*) AS calls,
                       COALESCE(SUM(input_tokens), 0) AS input,
                       COALESCE(SUM(output_tokens), 0) AS output
                FROM ai_usage WHERE login=? AND at >= ? AND cached=0
                GROUP BY task ORDER BY calls DESC
                """,
                (int(login), month_start),
            ).fetchall()
        month["tokens"] = month["input"] + month["output"]
        today["tokens"] = today["input"] + today["output"]
        return {
            "month": month,
            "today": today,
            "tasks": [
                {
                    "task": row["task"],
                    "calls": int(row["calls"] or 0),
                    "input": int(row["input"] or 0),
                    "output": int(row["output"] or 0),
                }
                for row in rows
            ],
        }

    def journal_between(
        self,
        start: int,
        end: int,
        login: int = 0,
        limit: int = 10000,
        logins: list[int] | None = None,
    ) -> list[dict[str, Any]]:
        login_sql, login_args = _login_list_filter(login, logins, "login")
        with self._lock:
            rows = self._db.execute(
                f"""SELECT * FROM journal
                   WHERE {login_sql} AND close_time >= ? AND close_time < ?
                   ORDER BY close_time ASC LIMIT ?""",
                (*login_args, int(start), int(end), int(limit)),
            ).fetchall()
        return [dict(row) for row in rows]

    def day_note_get(self, day: str, login: int = 0) -> dict[str, Any] | None:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM day_notes WHERE login=? AND day=?",
                (int(login), day),
            ).fetchone()
        if row is None:
            return None
        data = dict(row)
        data["tags"] = _json_list(data.get("tags"))
        data["replaySessionId"] = data.pop("replay_session_id", None)
        return data

    def day_note_save(
        self,
        day: str,
        note: str,
        mood: int | None,
        tags: list[str],
        replay_session_id: str | None,
        login: int = 0,
    ) -> dict[str, Any]:
        now = int(time.time())
        with self._lock:
            self._db.execute(
                """
                INSERT INTO day_notes
                    (login, day, note, mood, tags, replay_session_id, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(login, day) DO UPDATE SET
                    note=excluded.note,
                    mood=excluded.mood,
                    tags=excluded.tags,
                    replay_session_id=excluded.replay_session_id,
                    updated_at=excluded.updated_at
                """,
                (
                    int(login),
                    day,
                    note,
                    mood,
                    json.dumps(tags, ensure_ascii=False),
                    replay_session_id,
                    now,
                    now,
                ),
            )
            self._db.commit()
        return self.day_note_get(day, login) or {}

    def note_templates_list(self, login: int = 0) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._db.execute(
                "SELECT id, name, body FROM note_templates WHERE login=? ORDER BY id",
                (int(login),),
            ).fetchall()
        return [dict(row) for row in rows]

    def note_template_save(
        self,
        name: str,
        body: str,
        login: int = 0,
        template_id: int | None = None,
    ) -> dict[str, Any] | None:
        with self._lock:
            if template_id:
                cursor = self._db.execute(
                    "UPDATE note_templates SET name=?, body=? WHERE id=? AND login=?",
                    (name, body, int(template_id), int(login)),
                )
                if cursor.rowcount == 0:
                    return None
                self._db.commit()
                row = self._db.execute(
                    "SELECT id, name, body FROM note_templates WHERE id=?",
                    (int(template_id),),
                ).fetchone()
            else:
                cursor = self._db.execute(
                    "INSERT INTO note_templates (login, name, body, created_at) VALUES (?, ?, ?, ?)",
                    (int(login), name, body, int(time.time())),
                )
                self._db.commit()
                row = self._db.execute(
                    "SELECT id, name, body FROM note_templates WHERE id=?",
                    (int(cursor.lastrowid),),
                ).fetchone()
        return dict(row) if row else None

    def note_template_delete(self, template_id: int, login: int = 0) -> bool:
        with self._lock:
            cursor = self._db.execute(
                "DELETE FROM note_templates WHERE id=? AND login=?",
                (int(template_id), int(login)),
            )
            self._db.commit()
        return cursor.rowcount > 0

    def playbooks_list(
        self, login: int = 0, include_archived: bool = False
    ) -> list[dict[str, Any]]:
        sql = "SELECT * FROM playbooks WHERE login=?"
        if not include_archived:
            sql += " AND archived_at IS NULL"
        sql += " ORDER BY created_at, id"
        with self._lock:
            rows = self._db.execute(sql, (int(login),)).fetchall()
        out = []
        for row in rows:
            item = dict(row)
            item["rules"] = [str(rule) for rule in _json_list(item.get("rules"))]
            out.append(item)
        return out

    def playbook_get(self, playbook_id: str, login: int = 0) -> dict[str, Any] | None:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM playbooks WHERE id=? AND login=?",
                (playbook_id, int(login)),
            ).fetchone()
        if row is None:
            return None
        item = dict(row)
        item["rules"] = [str(rule) for rule in _json_list(item.get("rules"))]
        return item

    def playbook_save(
        self,
        name: str,
        description: str,
        rules: list[str],
        login: int = 0,
        playbook_id: str | None = None,
    ) -> dict[str, Any] | None:
        now = int(time.time())
        payload = json.dumps(rules, ensure_ascii=False)
        with self._lock:
            if playbook_id:
                cursor = self._db.execute(
                    """
                    UPDATE playbooks
                    SET name=?, description=?, rules=?, updated_at=?
                    WHERE id=? AND login=?
                    """,
                    (name, description, payload, now, playbook_id, int(login)),
                )
                if cursor.rowcount == 0:
                    return None
                target = playbook_id
            else:
                target = uuid.uuid4().hex
                self._db.execute(
                    """
                    INSERT INTO playbooks
                        (id, login, name, description, rules, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    """,
                    (target, int(login), name, description, payload, now, now),
                )
            self._db.commit()
        return self.playbook_get(target, login)

    def playbook_delete(self, playbook_id: str, login: int = 0) -> bool:
        """软删除：历史规则检查仍然保留，交易只解除关联。"""
        with self._lock:
            cursor = self._db.execute(
                "UPDATE playbooks SET archived_at=? WHERE id=? AND login=? AND archived_at IS NULL",
                (int(time.time()), playbook_id, int(login)),
            )
            self._db.commit()
        return cursor.rowcount > 0

    def trade_note_get(self, position_id: int, login: int = 0) -> dict[str, Any] | None:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM trade_notes WHERE login=? AND position_id=?",
                (int(login), int(position_id)),
            ).fetchone()
        if row is None:
            return None
        item = dict(row)
        item["mistakes"] = [str(value) for value in _json_list(item.get("mistakes"))]
        return item

    def trade_note_save(
        self,
        position_id: int,
        playbook_id: str | None,
        rating: int | None,
        mistakes: list[str],
        note: str,
        login: int = 0,
    ) -> dict[str, Any]:
        now = int(time.time())
        with self._lock:
            self._db.execute(
                """
                INSERT INTO trade_notes
                    (login, position_id, playbook_id, rating, mistakes, note, reviewed_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(login, position_id) DO UPDATE SET
                    playbook_id=excluded.playbook_id,
                    rating=excluded.rating,
                    mistakes=excluded.mistakes,
                    note=excluded.note,
                    reviewed_at=excluded.reviewed_at,
                    updated_at=excluded.updated_at
                """,
                (
                    int(login),
                    int(position_id),
                    playbook_id,
                    rating,
                    json.dumps(mistakes, ensure_ascii=False),
                    note,
                    now,
                    now,
                ),
            )
            self._db.commit()
        return self.trade_note_get(position_id, login) or {}

    def trade_note_set_reviewed(
        self, position_id: int, reviewed: bool, login: int = 0
    ) -> dict[str, Any]:
        """只切换「已复盘」标记，不碰评分/笔记内容；没有记录时建一条空笔记。"""
        now = int(time.time())
        with self._lock:
            if reviewed:
                self._db.execute(
                    """
                    INSERT INTO trade_notes
                        (login, position_id, playbook_id, rating, mistakes, note, reviewed_at, updated_at)
                    VALUES (?, ?, NULL, NULL, '[]', '', ?, ?)
                    ON CONFLICT(login, position_id) DO UPDATE SET
                        reviewed_at=excluded.reviewed_at,
                        updated_at=excluded.updated_at
                    """,
                    (int(login), int(position_id), now, now),
                )
            else:
                self._db.execute(
                    "UPDATE trade_notes SET reviewed_at=NULL, updated_at=? WHERE login=? AND position_id=?",
                    (now, int(login), int(position_id)),
                )
            self._db.commit()
        return self.trade_note_get(position_id, login) or {}

    def trade_notes_all(
        self, login: int = 0, since: int = 0
    ) -> dict[int, dict[str, Any]]:
        with self._lock:
            rows = self._db.execute(
                """
                SELECT n.* FROM trade_notes n
                JOIN journal j ON j.login=n.login AND j.position_id=n.position_id
                WHERE n.login=? AND j.close_time >= ?
                """,
                (int(login), int(since)),
            ).fetchall()
        out: dict[int, dict[str, Any]] = {}
        for row in rows:
            item = dict(row)
            item["mistakes"] = [str(value) for value in _json_list(item.get("mistakes"))]
            out[int(item["position_id"])] = item
        return out

    def playbook_check_set(
        self,
        position_id: int,
        playbook_id: str,
        rule: str,
        followed: bool | None,
        login: int = 0,
    ) -> None:
        with self._lock:
            if followed is None:
                self._db.execute(
                    """DELETE FROM playbook_checks
                       WHERE login=? AND position_id=? AND rule=?""",
                    (int(login), int(position_id), rule),
                )
            else:
                self._db.execute(
                    """
                    INSERT INTO playbook_checks
                        (login, position_id, playbook_id, rule, followed, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?)
                    ON CONFLICT(login, position_id, rule) DO UPDATE SET
                        playbook_id=excluded.playbook_id,
                        followed=excluded.followed,
                        updated_at=excluded.updated_at
                    """,
                    (
                        int(login),
                        int(position_id),
                        playbook_id,
                        rule,
                        1 if followed else 0,
                        int(time.time()),
                    ),
                )
            self._db.commit()

    def playbook_checks_clear(self, position_id: int, login: int = 0) -> None:
        with self._lock:
            self._db.execute(
                "DELETE FROM playbook_checks WHERE login=? AND position_id=?",
                (int(login), int(position_id)),
            )
            self._db.commit()

    def playbook_checks_get(
        self, position_id: int, login: int = 0
    ) -> dict[str, bool]:
        with self._lock:
            rows = self._db.execute(
                "SELECT rule, followed FROM playbook_checks WHERE login=? AND position_id=?",
                (int(login), int(position_id)),
            ).fetchall()
        return {str(row["rule"]): bool(row["followed"]) for row in rows}

    def playbook_checks_all(
        self, login: int = 0, since: int = 0
    ) -> dict[int, dict[str, bool]]:
        with self._lock:
            rows = self._db.execute(
                """
                SELECT c.position_id, c.rule, c.followed FROM playbook_checks c
                JOIN journal j ON j.login=c.login AND j.position_id=c.position_id
                WHERE c.login=? AND j.close_time >= ?
                """,
                (int(login), int(since)),
            ).fetchall()
        out: dict[int, dict[str, bool]] = {}
        for row in rows:
            out.setdefault(int(row["position_id"]), {})[str(row["rule"])] = bool(
                row["followed"]
            )
        return out

    # ---------- 开仓纪律门禁 ----------

    @staticmethod
    def _pre_trade_gate_row(row: Any) -> dict[str, Any]:
        item = dict(row)
        item["rules"] = [str(rule) for rule in _json_list(item.get("rules"))]
        return item

    def pre_trade_gate_get(self, login: int, client_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM pre_trade_gate WHERE login=? AND client_id=?",
                (int(login), str(client_id)),
            ).fetchone()
        return None if row is None else self._pre_trade_gate_row(row)

    def pre_trade_gate_for_position(
        self, login: int, position_id: int
    ) -> dict[str, Any] | None:
        """按持仓反查开仓时的清单快照；一个持仓只应命中一行，取最近一次。"""
        with self._lock:
            row = self._db.execute(
                """
                SELECT * FROM pre_trade_gate
                WHERE login=? AND position_id=?
                ORDER BY created_at DESC, rowid DESC LIMIT 1
                """,
                (int(login), int(position_id)),
            ).fetchone()
        return None if row is None else self._pre_trade_gate_row(row)

    def pre_trade_gates_between(
        self, login: int, since: int, until: int
    ) -> list[dict[str, Any]]:
        """统计窗口内的开仓尝试（按 created_at，Unix 秒）。"""
        with self._lock:
            rows = self._db.execute(
                """
                SELECT * FROM pre_trade_gate
                WHERE login=? AND created_at>=? AND created_at<?
                ORDER BY created_at, rowid
                """,
                (int(login), int(since), int(until)),
            ).fetchall()
        return [self._pre_trade_gate_row(row) for row in rows]

    def pre_trade_gate_start(
        self,
        login: int,
        client_id: str,
        playbook_id: str | None,
        mode: str,
        rules: list[str],
    ) -> dict[str, Any]:
        """建 pending 行并快照规则；同 client_id 重复打开返回已有行（幂等）。"""
        now = int(time.time())
        with self._lock:
            self._db.execute(
                """
                INSERT INTO pre_trade_gate
                    (login, client_id, playbook_id, mode, state, rules, reason,
                     position_id, created_at, updated_at)
                VALUES (?, ?, ?, ?, 'pending', ?, NULL, NULL, ?, ?)
                ON CONFLICT(login, client_id) DO NOTHING
                """,
                (
                    int(login),
                    str(client_id),
                    playbook_id,
                    mode,
                    json.dumps(rules, ensure_ascii=False),
                    now,
                    now,
                ),
            )
            self._db.commit()
        gate = self.pre_trade_gate_get(login, client_id)
        if gate is None:
            raise RuntimeError("pre_trade_gate 写入失败")
        return gate

    def pre_trade_gate_update(
        self,
        login: int,
        client_id: str,
        state: str,
        *,
        reason: Any = _KEEP,
        position_id: Any = _KEEP,
    ) -> dict[str, Any] | None:
        fields = ["state=?", "updated_at=?"]
        values: list[Any] = [state, int(time.time())]
        if reason is not _KEEP:
            fields.append("reason=?")
            values.append(reason)
        if position_id is not _KEEP:
            fields.append("position_id=?")
            values.append(position_id)
        values.extend([int(login), str(client_id)])
        with self._lock:
            self._db.execute(
                f"UPDATE pre_trade_gate SET {', '.join(fields)} WHERE login=? AND client_id=?",
                tuple(values),
            )
            self._db.commit()
        return self.pre_trade_gate_get(login, client_id)

    def pre_trade_gate_link(
        self, login: int, client_id: str, position_id: int
    ) -> dict[str, Any] | None:
        """成交后回填持仓号，供复盘抽屉按交易反查开仓时的清单。"""
        return self.pre_trade_gate_update(
            login, client_id, self._gate_state(login, client_id), position_id=int(position_id)
        )

    def _gate_state(self, login: int, client_id: str) -> str:
        gate = self.pre_trade_gate_get(login, client_id)
        return str(gate["state"]) if gate else "pending"

    def pre_trade_gate_reset(self, login: int, client_id: str) -> dict[str, Any] | None:
        """清空勾选，回到 pending；保留规则快照与播放的 client_id。"""
        with self._lock:
            self._db.execute(
                "DELETE FROM pre_trade_checks WHERE login=? AND client_id=?",
                (int(login), str(client_id)),
            )
            self._db.execute(
                """
                UPDATE pre_trade_gate
                SET state='pending', reason=NULL, updated_at=?
                WHERE login=? AND client_id=?
                """,
                (int(time.time()), int(login), str(client_id)),
            )
            self._db.commit()
        return self.pre_trade_gate_get(login, client_id)

    def pre_trade_check_set(
        self,
        login: int,
        client_id: str,
        playbook_id: str,
        rule: str,
        followed: bool | None,
    ) -> None:
        with self._lock:
            self._db.execute(
                """
                INSERT INTO pre_trade_checks
                    (login, client_id, playbook_id, rule, followed, updated_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(login, client_id, rule) DO UPDATE SET
                    playbook_id=excluded.playbook_id,
                    followed=excluded.followed,
                    updated_at=excluded.updated_at
                """,
                (
                    int(login),
                    str(client_id),
                    playbook_id,
                    rule,
                    None if followed is None else (1 if followed else 0),
                    int(time.time()),
                ),
            )
            self._db.commit()

    def pre_trade_checks_get(
        self, login: int, client_id: str
    ) -> dict[str, bool | None]:
        """返回已评估的规则；值为 None 表示「不适用」，键不存在表示未评估。"""
        with self._lock:
            rows = self._db.execute(
                "SELECT rule, followed FROM pre_trade_checks WHERE login=? AND client_id=?",
                (int(login), str(client_id)),
            ).fetchall()
        return {
            str(row["rule"]): (None if row["followed"] is None else bool(row["followed"]))
            for row in rows
        }

    def pre_trade_checks_clear(self, login: int, client_id: str) -> None:
        with self._lock:
            self._db.execute(
                "DELETE FROM pre_trade_checks WHERE login=? AND client_id=?",
                (int(login), str(client_id)),
            )
            self._db.commit()

    # ---------- audit ----------

    def audit(self, kind: str, payload: Any) -> None:
        record = {
            "ts": datetime.now(timezone.utc).isoformat(timespec="milliseconds"),
            "kind": kind,
            "payload": payload,
        }
        path = self.base_dir / "audit" / f"{datetime.now(timezone.utc):%Y-%m-%d}.jsonl"
        with self._lock:
            with path.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps(record, ensure_ascii=False, default=str) + "\n")

    def audit_tail(self, limit: int = 50) -> list[dict[str, Any]]:
        path = self.base_dir / "audit" / f"{datetime.now(timezone.utc):%Y-%m-%d}.jsonl"
        if not path.exists():
            return []
        lines = path.read_text(encoding="utf-8").splitlines()[-int(limit) :]
        out: list[dict[str, Any]] = []
        for line in lines:
            try:
                out.append(json.loads(line))
            except json.JSONDecodeError:
                continue
        return out

    def integrity_check(self, repair: bool = False) -> dict:
        """启动自检：SQLite 文件结构是否完整。

        ``repair=True`` 时只对索引类问题执行 REINDEX 后复检；页面级损坏
        不做任何自动改写，避免把还能恢复的数据改坏，交由备份恢复处理。
        """
        with self._lock:
            messages = self._integrity_messages()
            issues: list[str] = []
            repaired = False
            if repair and _index_only_issues(messages):
                issues = messages[:10]
                self._db.execute("REINDEX")
                self._db.commit()
                messages = self._integrity_messages()
                repaired = True
        result = {"ok": messages == ["ok"], "messages": messages[:10]}
        if repaired:
            result["repaired"] = True
            result["issues"] = issues
        return result

    def _integrity_messages(self) -> list[str]:
        rows = self._db.execute("PRAGMA integrity_check").fetchall()
        return [str(row[0]) for row in rows]

    def audit_query(
        self,
        day: str,
        kind: str | None = None,
        text: str | None = None,
        limit: int = 300,
    ) -> list[dict[str, Any]]:
        """按 UTC 日期读审计文件；kind 前缀过滤，text 在整行里模糊匹配。"""
        path = self.base_dir / "audit" / f"{day}.jsonl"
        if not path.exists():
            return []
        kind = (kind or "").strip()
        needle = (text or "").strip().lower()
        out: list[dict[str, Any]] = []
        lines = path.read_text(encoding="utf-8").splitlines()
        for line in reversed(lines):
            if needle and needle not in line.lower():
                continue
            try:
                record = json.loads(line)
            except json.JSONDecodeError:
                continue
            if kind and not str(record.get("kind") or "").startswith(kind):
                continue
            out.append(record)
            if len(out) >= int(limit):
                break
        return out

    # ---------- 例行清单 ----------

    @staticmethod
    def _routine_row(row: Any) -> dict[str, Any]:
        item = dict(row)
        item["weekdays"] = [
            int(value)
            for value in _json_list(item.get("weekdays"))
            if isinstance(value, (int, float, str)) and str(value).isdigit()
        ]
        return item

    def routines_list(
        self, login: int = 0, include_archived: bool = False
    ) -> list[dict[str, Any]]:
        sql = "SELECT * FROM routines WHERE login=?"
        if not include_archived:
            sql += " AND archived_at IS NULL"
        sql += " ORDER BY sort, id"
        with self._lock:
            rows = self._db.execute(sql, (int(login),)).fetchall()
        return [self._routine_row(row) for row in rows]

    def routine_get(self, routine_id: int, login: int = 0) -> dict[str, Any] | None:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM routines WHERE id=? AND login=?",
                (int(routine_id), int(login)),
            ).fetchone()
        return self._routine_row(row) if row else None

    def routine_save(
        self,
        title: str,
        phase: str,
        weekdays: list[int],
        sort: int,
        login: int = 0,
        routine_id: int | None = None,
    ) -> dict[str, Any] | None:
        now = int(time.time())
        payload = json.dumps(weekdays, ensure_ascii=False)
        with self._lock:
            if routine_id:
                cursor = self._db.execute(
                    """
                    UPDATE routines
                    SET title=?, phase=?, weekdays=?, sort=?, updated_at=?
                    WHERE id=? AND login=? AND archived_at IS NULL
                    """,
                    (title, phase, payload, int(sort), now, int(routine_id), int(login)),
                )
                if cursor.rowcount == 0:
                    return None
                target = int(routine_id)
            else:
                cursor = self._db.execute(
                    """
                    INSERT INTO routines
                        (login, title, phase, weekdays, sort, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?)
                    """,
                    (int(login), title, phase, payload, int(sort), now, now),
                )
                target = int(cursor.lastrowid)
            self._db.commit()
        return self.routine_get(target, login)

    def routine_archive(self, routine_id: int, login: int = 0) -> bool:
        with self._lock:
            cursor = self._db.execute(
                "UPDATE routines SET archived_at=? WHERE id=? AND login=? AND archived_at IS NULL",
                (int(time.time()), int(routine_id), int(login)),
            )
            self._db.commit()
        return cursor.rowcount > 0

    def routine_done_set(
        self, routine_id: int, day: str, done: bool, login: int = 0
    ) -> None:
        now = int(time.time())
        with self._lock:
            if done:
                self._db.execute(
                    """
                    INSERT INTO routine_done (login, routine_id, day, done_at)
                    VALUES (?, ?, ?, ?)
                    ON CONFLICT(login, routine_id, day) DO UPDATE SET done_at=excluded.done_at
                    """,
                    (int(login), int(routine_id), day, now),
                )
            else:
                self._db.execute(
                    "DELETE FROM routine_done WHERE login=? AND routine_id=? AND day=?",
                    (int(login), int(routine_id), day),
                )
            self._db.commit()

    def routine_done_range(
        self, login: int, start_day: str, end_day: str
    ) -> dict[tuple[int, str], int]:
        with self._lock:
            rows = self._db.execute(
                """SELECT routine_id, day, done_at FROM routine_done
                   WHERE login=? AND day >= ? AND day <= ?""",
                (int(login), start_day, end_day),
            ).fetchall()
        return {(int(row["routine_id"]), str(row["day"])): int(row["done_at"]) for row in rows}

    # ---------- 盘后总结 ----------

    @staticmethod
    def _daily_review_row(row: Any) -> dict[str, Any]:
        item = dict(row)
        try:
            payload = json.loads(item.pop("payload") or "{}")
        except json.JSONDecodeError:
            payload = {}
        if not isinstance(payload, dict):
            payload = {}
        return {
            "day": str(item["day"]),
            "best": str(payload.get("best") or ""),
            "worst": str(payload.get("worst") or ""),
            "next": str(payload.get("next") or ""),
            "createdAt": int(item["created_at"]),
            "updatedAt": int(item["updated_at"]),
        }

    def daily_review_get(self, login: int, day: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM daily_reviews WHERE login=? AND day=?",
                (int(login), day),
            ).fetchone()
        return None if row is None else self._daily_review_row(row)

    def daily_review_save(
        self, login: int, day: str, payload: dict[str, Any]
    ) -> dict[str, Any]:
        now = int(time.time())
        with self._lock:
            self._db.execute(
                """
                INSERT INTO daily_reviews (login, day, payload, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(login, day) DO UPDATE SET
                    payload=excluded.payload,
                    updated_at=excluded.updated_at
                """,
                (
                    int(login),
                    day,
                    json.dumps(payload, ensure_ascii=False),
                    now,
                    now,
                ),
            )
            self._db.commit()
        return self.daily_review_get(login, day) or {}

    def daily_review_list(
        self, login: int, start_day: str, end_day: str
    ) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._db.execute(
                """SELECT * FROM daily_reviews
                   WHERE login=? AND day>=? AND day<=?
                   ORDER BY day DESC""",
                (int(login), start_day, end_day),
            ).fetchall()
        return [self._daily_review_row(row) for row in rows]

    # ---------- 挑战规则 ----------

    def challenge_get(self, login: int) -> dict[str, Any] | None:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM challenges WHERE login=?", (int(login),)
            ).fetchone()
        if row is None:
            return None
        try:
            payload = json.loads(row["payload"] or "{}")
        except json.JSONDecodeError:
            return None
        return payload if isinstance(payload, dict) else None

    def challenge_save(
        self, login: int, payload: dict[str, Any]
    ) -> dict[str, Any]:
        now = int(time.time())
        with self._lock:
            self._db.execute(
                """
                INSERT INTO challenges (login, payload, created_at, updated_at)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(login) DO UPDATE SET
                    payload=excluded.payload,
                    updated_at=excluded.updated_at
                """,
                (
                    int(login),
                    json.dumps(payload, ensure_ascii=False),
                    now,
                    now,
                ),
            )
            self._db.commit()
        return self.challenge_get(login) or {}

    def challenge_delete(self, login: int) -> None:
        with self._lock:
            self._db.execute(
                "DELETE FROM challenges WHERE login=?", (int(login),)
            )
            self._db.commit()

    # ---------- 错过机会 ----------

    @staticmethod
    def _missed_row(row: Any) -> dict[str, Any]:
        item = dict(row)
        raw = item.pop("sim", None)
        try:
            item["sim"] = json.loads(raw) if raw else None
        except json.JSONDecodeError:
            item["sim"] = None
        return item

    def missed_list(self, login: int = 0, limit: int = 200) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._db.execute(
                """SELECT * FROM missed_trades WHERE login=?
                   ORDER BY observed_at DESC, id DESC LIMIT ?""",
                (int(login), int(limit)),
            ).fetchall()
        return [self._missed_row(row) for row in rows]

    def missed_get(self, missed_id: int, login: int = 0) -> dict[str, Any] | None:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM missed_trades WHERE id=? AND login=?",
                (int(missed_id), int(login)),
            ).fetchone()
        return self._missed_row(row) if row else None

    def missed_save(
        self,
        symbol: str,
        side: str,
        observed_at: int,
        entry_price: float | None,
        sl: float | None,
        tp: float | None,
        playbook_id: str | None,
        note: str,
        login: int = 0,
        missed_id: int | None = None,
    ) -> dict[str, Any] | None:
        now = int(time.time())
        with self._lock:
            if missed_id:
                cursor = self._db.execute(
                    """
                    UPDATE missed_trades
                    SET symbol=?, side=?, observed_at=?, entry_price=?, sl=?, tp=?,
                        playbook_id=?, note=?, sim=NULL, updated_at=?
                    WHERE id=? AND login=?
                    """,
                    (
                        symbol,
                        side,
                        int(observed_at),
                        entry_price,
                        sl,
                        tp,
                        playbook_id,
                        note,
                        now,
                        int(missed_id),
                        int(login),
                    ),
                )
                if cursor.rowcount == 0:
                    return None
                target = int(missed_id)
            else:
                cursor = self._db.execute(
                    """
                    INSERT INTO missed_trades
                        (login, symbol, side, observed_at, entry_price, sl, tp,
                         playbook_id, note, created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        int(login),
                        symbol,
                        side,
                        int(observed_at),
                        entry_price,
                        sl,
                        tp,
                        playbook_id,
                        note,
                        now,
                        now,
                    ),
                )
                target = int(cursor.lastrowid)
            self._db.commit()
        return self.missed_get(target, login)

    def missed_update_sim(
        self, missed_id: int, sim: dict[str, Any], login: int = 0
    ) -> None:
        with self._lock:
            self._db.execute(
                "UPDATE missed_trades SET sim=?, updated_at=? WHERE id=? AND login=?",
                (
                    json.dumps(sim, ensure_ascii=False),
                    int(time.time()),
                    int(missed_id),
                    int(login),
                ),
            )
            self._db.commit()

    def missed_delete(self, missed_id: int, login: int = 0) -> bool:
        with self._lock:
            cursor = self._db.execute(
                "DELETE FROM missed_trades WHERE id=? AND login=?",
                (int(missed_id), int(login)),
            )
            self._db.commit()
        return cursor.rowcount > 0

    # ------------------------------------------------------------ 回放会话
    # updated_at 用毫秒（与前端 session.updatedAt 同源），只做顺序比较，
    # 不参与复盘层的按日分桶。

    @staticmethod
    def _replay_row(row: Any) -> dict[str, Any]:
        item = dict(row)
        raw = item.pop("payload", None)
        try:
            session = json.loads(raw) if raw else {}
        except json.JSONDecodeError:
            session = {}
        if not isinstance(session, dict):
            session = {}
        return {
            "id": item["id"],
            "updatedAt": int(item["updated_at"]),
            "session": session,
            "chart": item.get("chart"),
            "drawings": item.get("drawings"),
        }

    def replay_list(self, login: int = 0, limit: int = 200) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._db.execute(
                """SELECT * FROM replay_sessions WHERE login=?
                   ORDER BY updated_at DESC LIMIT ?""",
                (int(login), int(limit)),
            ).fetchall()
        return [self._replay_row(row) for row in rows]

    def replay_get(self, replay_id: str, login: int = 0) -> dict[str, Any] | None:
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM replay_sessions WHERE id=? AND login=?",
                (replay_id, int(login)),
            ).fetchone()
        return self._replay_row(row) if row else None

    def replay_save(
        self,
        login: int,
        session: dict[str, Any],
        payload: str,
        chart: str | None = None,
        drawings: str | None = None,
    ) -> bool:
        """写入一条会话；磁盘上的 updated_at 比 payload 新时返回 False（冲突）。

        chart / drawings 未提供时保留原值，便于前端只保存图表视图。
        """
        replay_id = str(session.get("id") or "")
        updated_at = int(session.get("updatedAt") or 0)
        created_at = int(session.get("createdAt") or updated_at)
        reference = session.get("reference") or {}
        reference_key = reference.get("key") if isinstance(reference, dict) else None
        archived = 1 if session.get("status") == "archived" else 0
        with self._lock:
            existing = self._db.execute(
                "SELECT updated_at FROM replay_sessions WHERE login=? AND id=?",
                (int(login), replay_id),
            ).fetchone()
            if existing is not None and int(existing["updated_at"]) > updated_at:
                return False
            self._db.execute(
                """
                INSERT INTO replay_sessions
                    (login, id, name, symbol, status, origin, reference_key,
                     start_ts, end_ts, created_at, updated_at, archived,
                     payload, chart, drawings)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(login, id) DO UPDATE SET
                    name=excluded.name,
                    symbol=excluded.symbol,
                    status=excluded.status,
                    origin=excluded.origin,
                    reference_key=excluded.reference_key,
                    start_ts=excluded.start_ts,
                    end_ts=excluded.end_ts,
                    created_at=excluded.created_at,
                    updated_at=excluded.updated_at,
                    archived=excluded.archived,
                    payload=excluded.payload,
                    chart=COALESCE(excluded.chart, replay_sessions.chart),
                    drawings=COALESCE(excluded.drawings, replay_sessions.drawings)
                """,
                (
                    int(login),
                    replay_id,
                    str(session.get("name") or ""),
                    str(session.get("symbol") or ""),
                    str(session.get("status") or ""),
                    session.get("origin"),
                    reference_key,
                    int(session.get("startTs") or 0),
                    int(session.get("endTs") or 0),
                    created_at,
                    updated_at,
                    archived,
                    payload,
                    chart,
                    drawings,
                ),
            )
            self._db.commit()
        return True

    def replay_save_view(
        self,
        login: int,
        replay_id: str,
        chart: str | None = None,
        drawings: str | None = None,
    ) -> bool:
        """只更新图表视图与画线；不推进 updated_at，避免和会话保存互相覆盖。"""
        sets: list[str] = []
        args: list[Any] = []
        if chart is not None:
            sets.append("chart=?")
            args.append(chart)
        if drawings is not None:
            sets.append("drawings=?")
            args.append(drawings)
        if not sets:
            return False
        args.extend([replay_id, int(login)])
        with self._lock:
            cursor = self._db.execute(
                f"UPDATE replay_sessions SET {', '.join(sets)} WHERE id=? AND login=?",
                tuple(args),
            )
            self._db.commit()
        return cursor.rowcount > 0

    def replay_delete(self, replay_id: str, login: int = 0) -> bool:
        with self._lock:
            cursor = self._db.execute(
                "DELETE FROM replay_sessions WHERE id=? AND login=?",
                (replay_id, int(login)),
            )
            self._db.commit()
        return cursor.rowcount > 0

    # ---------- stability telemetry ----------

    def stability_record(
        self,
        ts: int,
        login: int,
        kind: str,
        severity: str,
        method: str | None = None,
        duration_ms: int | None = None,
        detail: str | None = None,
    ) -> None:
        """写一条稳定性事件；调用方负责截断与脱敏。"""
        with self._lock:
            self._db.execute(
                """
                INSERT INTO stability_events
                    (ts, login, kind, severity, method, duration_ms, detail)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    int(ts),
                    int(login),
                    str(kind)[:80],
                    str(severity),
                    (str(method)[:80] if method else None),
                    (int(duration_ms) if duration_ms is not None else None),
                    detail,
                ),
            )
            self._db.commit()

    def stability_query(
        self,
        since: int,
        until: int,
        logins: list[int] | None = None,
    ) -> list[dict[str, Any]]:
        """按时间范围取事件（升序）；logins 为 None 表示不按账户过滤。"""
        clauses = ["ts >= ?", "ts <= ?"]
        args: list[Any] = [int(since), int(until)]
        if logins is not None:
            values = sorted({int(value) for value in logins})
            if not values:
                return []
            clauses.append(f"login IN ({','.join(['?'] * len(values))})")
            args.extend(values)
        with self._lock:
            rows = self._db.execute(
                f"""
                SELECT id, ts, login, kind, severity, method, duration_ms, detail
                FROM stability_events
                WHERE {' AND '.join(clauses)}
                ORDER BY ts ASC, id ASC
                """,
                tuple(args),
            ).fetchall()
        return [dict(row) for row in rows]

    def stability_recent(
        self,
        since: int,
        until: int,
        logins: list[int] | None = None,
        limit: int = 20,
    ) -> list[dict[str, Any]]:
        """最近的 warn/error 事件，供面板直接展示。"""
        clauses = ["ts >= ?", "ts <= ?", "severity IN ('warn', 'error')"]
        args: list[Any] = [int(since), int(until)]
        if logins is not None:
            values = sorted({int(value) for value in logins})
            if not values:
                return []
            clauses.append(f"login IN ({','.join(['?'] * len(values))})")
            args.extend(values)
        args.append(max(1, int(limit)))
        with self._lock:
            rows = self._db.execute(
                f"""
                SELECT id, ts, login, kind, severity, method, duration_ms, detail
                FROM stability_events
                WHERE {' AND '.join(clauses)}
                ORDER BY ts DESC, id DESC
                LIMIT ?
                """,
                tuple(args),
            ).fetchall()
        return [dict(row) for row in rows]

    def stability_prune(self, before: int) -> int:
        with self._lock:
            cursor = self._db.execute(
                "DELETE FROM stability_events WHERE ts < ?", (int(before),)
            )
            self._db.commit()
        return int(cursor.rowcount or 0)
