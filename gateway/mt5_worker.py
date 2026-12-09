from __future__ import annotations

import json

import diagnostics
from backfill import JournalBackfill
from challenge import Challenge, ChallengeError
from daily_review import DailyReview, DailyReviewError
from lifecycle import parent_pid
from stability import Stability
from worker_base import *  # noqa: F401,F403
from worker_base import _num  # noqa: F401
from worker_account import WorkerAccount
from worker_data import WorkerData
from worker_discipline import WorkerDiscipline
from worker_market import WorkerMarket
from worker_replay import WorkerReplay
from worker_risk import WorkerRisk
from worker_trading import WorkerTrading

# 改单/撤单/平仓等可能已改变券商状态的命令：执行前落一条意图，超时/崩溃后可按方法核对
COMMAND_INTENT_METHODS = frozenset(MUTATING_METHODS - {"order.place"})
APP_VERSION = "0.9.37"


class Mt5Worker(
    WorkerAccount,
    WorkerData,
    WorkerMarket,
    WorkerRisk,
    WorkerTrading,
    WorkerDiscipline,
    WorkerReplay,
):
    """唯一允许调用 MetaTrader5 API 的工作线程。"""

    # 观测字段的类级默认值：测试里用 __new__ 构造 worker 时 health() 也能正常返回
    _queue: queue.Queue | None = None
    _command_count = 0
    _slowest_command_ms = 0
    _last_command: dict | None = None
    _last_iteration_ms = 0
    _busy_since: float | None = None
    # 持仓快照基线是否已对齐：重连/切账户后的第一份快照只记基线，不补播成交/平仓事件
    _positions_primed = False
    _busy_method: str | None = None
    _needs_reconcile = False
    _reconcile_reason: str | None = None
    # 崩溃排查：启动时间、数据库自检结果、备份互斥锁（测试用 __new__ 构造时可为空）
    _started_at = 0.0
    _db_integrity: dict | None = None
    _backup_lock: threading.Lock | None = None

    def __init__(
        self,
        cfg: Config,
        store: Store,
        publish: Callable[[str, Any], Awaitable[None]],
    ) -> None:
        self.cfg = cfg
        self.store = store
        self._publish = publish
        self._loop: asyncio.AbstractEventLoop | None = None
        # 有界队列：工作线程卡住时宁可快速返回 BUSY，也不要无限堆积请求
        self._queue: queue.Queue[tuple[concurrent.futures.Future, str, dict]] = queue.Queue(
            maxsize=256
        )
        self._thread = threading.Thread(target=self._run, name="mt5-worker", daemon=True)
        self._stop = threading.Event()
        self._ready = threading.Event()

        # 命令执行观测：队列深度、慢命令、当前正在执行的命令
        self._command_count = 0
        self._slowest_command_ms = 0
        self._last_command: dict | None = None
        self._last_iteration_ms = 0
        self._busy_since: float | None = None
        self._busy_method: str | None = None
        # 超时后的补对账请求（由 app 层置位，工作线程空闲时执行）
        self._needs_reconcile = False
        self._reconcile_reason: str | None = None

        self._account_id = cfg.active_profile()["id"]
        self._connected = False
        self._connect_blocked = False
        self._auth_failures = 0
        self._last_error: dict | None = None
        self._account_mgr = AccountManager(
            cfg, CredentialStore(BASE_DIR / "data" / "credentials.json")
        )
        self._account: dict | None = None
        self._positions: list[dict] = []
        self._positions_primed = False
        self._orders: list[dict] = []
        self._subs: dict[str, int] = {}
        self._bar_subs: dict[tuple[str, str], dict] = {}
        self._trade_mode = cfg.trade_mode
        # 当前账户真正生效的风控（全局默认 + 账户覆盖），切换账户/改配置时刷新
        self._limits: dict[str, float | int] = cfg.risk_limits(self._account_id)
        # 券商服务器时间与 UTC 的差（秒），供前端换算图表时区
        self._server_offset = 0
        # 只有从真实 tick 推算过才算已知；未知时不拿 0 冒充时区
        self._server_offset_known = False
        self._offset_checked_at = 0.0
        # 风控状态（当日盈亏、开仓次数、连亏、冷却、停机），由 _poll_risk 刷新
        self._risk: dict | None = None
        # 停机开关：持久化，重启后仍然禁止开新仓
        self._halted: dict | None = None
        # 移动止损计划：ticket -> {distancePoints, stepPoints}
        self._trailing: dict[int, dict] = {}
        self._trail_next: dict[int, float] = {}
        # 模板开仓的分批止盈 / 保本计划：ticket -> {entry, risk, side, steps, next}
        self._auto_be: dict[int, dict] = {}
        # 挂单的模板计划：order ticket -> {clientId, symbol, side, sl, steps, placedAt}
        # 成交后由 _adopt_pending_template_plans 迁移到实际持仓的 _auto_be
        self._pending_plans: dict[int, dict] = {}
        # 计划意图：下单前就落盘，崩溃后按 comment 前缀找回订单/持仓并补登计划
        self._plan_intents: dict[str, dict] = {}
        # 最近一次暂停模板阶段的原因（只读 / 停机），用于每次切换只审计一次
        self._auto_be_pause_reason = ""
        self._state_loaded = False
        # 已经记录过初始风险的持仓 ticket（重复轮询时不要反复写库）
        self._risk_tracked: dict[int, float] = {}
        # 交易日志（成交配对 + MFE/MAE + 统计）与第三方告警通道
        self._journal = TradeJournal(store)
        # 手动全量回填：工作线程每次 tick 推进一段，游标按账户持久化
        self._backfill = JournalBackfill(
            store,
            self._journal,
            self._emit,
            self._login,
            self._server_offset_value,
        )
        self._review = Review(store, self._journal)
        self._routines = Routines(store)
        self._daily = DailyReview(store, self._journal, self._routines)
        self._challenge = Challenge(store, self._journal)
        self._missed = Missed(store)
        self._score = Score(store, self._review)
        self._ai = AI(store, self._review, self._account_mgr.credentials, self._score)
        # 通道配置可以在设置页热更新：换实例时用这把锁，不和 stop() 抢引用
        self._notifier_lock = threading.Lock()
        self._notifier = Notifier(cfg.alert_channels, store)
        # 价格告警：DB 里读出来缓存在内存，每 0.5 秒扫一遍
        self._alerts: list[dict] = []
        self._alert_last: dict[str, float] = {}
        self._watch_day: dict[str, tuple[float, float]] = {}

        # 稳定性遥测：只记离散事件，写失败静默降级
        self._stability = Stability(
            store, getattr(cfg, "stability_retention_days", 90)
        )

        # 启动自检 / 自动备份：独立守护线程，不占用行情与命令循环
        self._started_at = time.time()
        self._db_integrity = None
        self._backup_lock = threading.Lock()

    # ---------- lifecycle ----------

    def start(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop
        self._stability.start_run(APP_VERSION, parent_pid())
        self._thread.start()
        threading.Thread(
            target=self._check_database, name="db-check", daemon=True
        ).start()
        threading.Thread(
            target=self._auto_backup_loop, name="auto-backup", daemon=True
        ).start()
        self._ready.wait(5)

    def stop(self) -> None:
        self._stop.set()
        with self._notifier_lock:
            self._notifier.stop()
        self._thread.join(timeout=3)
        try:
            mt5.shutdown()
        except Exception:
            pass
        self._stability.stop()

    def submit(self, method: str, params: dict) -> concurrent.futures.Future:
        fut: concurrent.futures.Future = concurrent.futures.Future()
        try:
            self._queue.put_nowait((fut, method, params))
        except queue.Full:
            raise GatewayError("BUSY", "网关命令队列已满，请稍后重试") from None
        return fut

    def request_reconcile(self, method: str) -> None:
        """命令超时后由 app 层调用：等工作线程空闲时补一次对账。"""
        self._reconcile_reason = method
        self._needs_reconcile = True

    # ---------- maintenance ----------

    def _create_backup(self, settings: dict | None = None, auto: bool = False) -> dict:
        """手动与自动备份共用同一把锁，避免两个 zip 同时写快照。"""
        lock = self._backup_lock
        if lock is None:
            return exporter.create_backup(self.store, self.cfg, settings, auto=auto)
        with lock:
            return exporter.create_backup(self.store, self.cfg, settings, auto=auto)

    def database_status(self) -> dict:
        status = self._db_integrity
        if status is None:
            return {"ok": None, "messages": [], "checkedAt": 0}
        return status

    def _check_database(self) -> None:
        try:
            result = self.store.integrity_check(repair=True)
        except Exception as exc:  # noqa: BLE001
            result = {"ok": False, "messages": [f"{type(exc).__name__}: {exc}"]}
        result["checkedAt"] = int(time.time())
        self._db_integrity = result
        if result["ok"]:
            if result.get("repaired"):
                log.warning(
                    "database indexes rebuilt: %s", result.get("issues") or []
                )
                try:
                    self.store.audit("database.reindexed", result)
                except Exception:  # noqa: BLE001
                    pass
            return
        log.error("database integrity check failed: %s", result["messages"])
        try:
            self.store.audit("database.integrity_failed", result)
        except Exception:  # noqa: BLE001
            pass

    def _auto_backup_loop(self) -> None:
        while not self._stop.is_set():
            try:
                self._auto_backup_once()
            except Exception as exc:  # noqa: BLE001
                log.warning("auto backup failed: %s", exc)
            self._stop.wait(AUTO_BACKUP_INTERVAL)

    def _auto_backup_once(self) -> None:
        backups = exporter.list_backups(self.store.base_dir)
        newest = max(
            (item["createdAt"] for item in backups if item.get("auto")), default=0
        )
        if time.time() - newest < AUTO_BACKUP_MIN_AGE:
            return
        # 自动备份也带上界面设置副本，浏览器存储丢失时能从这里找回
        snapshot = self.store.get_state("ui.snapshot")
        out = self._create_backup(
            settings=snapshot if isinstance(snapshot, dict) else {}, auto=True
        )
        removed = exporter.prune_auto_backups(self.store.base_dir, AUTO_BACKUP_KEEP)
        self.store.audit(
            "data.backup.auto",
            {"name": out["name"], "bytes": out["bytes"], "removed": removed},
        )

    def _diagnostics(self, _p: dict) -> dict:
        return diagnostics.build(self, self.store, self._started_at)

    def _run(self) -> None:
        self._ready.set()
        last_init = 0.0
        last_tick = 0.0
        last_state = 0.0
        last_account = 0.0
        last_risk = 0.0
        last_trail = 0.0
        last_alert = 0.0
        last_journal = 0.0
        last_backfill = 0.0
        last_connect_error = ""
        last_connect_error_at = 0.0
        last_stall_at = 0.0

        while not self._stop.is_set():
            loop_started = time.monotonic()

            # 每轮最多处理固定条数，命令洪峰时也要给行情/持仓轮询留出时间片
            for _ in range(MAX_COMMANDS_PER_TICK):
                try:
                    fut, method, params = self._queue.get_nowait()
                except queue.Empty:
                    break
                if fut.cancelled():
                    continue
                started = time.monotonic()
                self._busy_since = started
                self._busy_method = method
                failure: tuple[str, str] | None = None
                try:
                    fut.set_result(self._execute(method, params))
                except GatewayError as exc:
                    failure = (exc.code, exc.message)
                    fut.set_exception(exc)
                except Exception as exc:  # noqa: BLE001
                    failure = ("INTERNAL", f"{type(exc).__name__}: {exc}")
                    fut.set_exception(GatewayError("INTERNAL", failure[1]))
                finally:
                    self._busy_since = None
                    self._busy_method = None
                    self._note_command(
                        method, time.monotonic() - started, error=failure
                    )

            # 下单类命令超时后，等工作线程恢复空闲补一次对账
            if self._needs_reconcile and self._connected:
                self._needs_reconcile = False
                reason = self._reconcile_reason
                self._reconcile_reason = None
                try:
                    counts = self._reconcile("timeout")
                    self.store.audit(
                        "trade.reconcile_after_timeout",
                        {"method": reason, "counts": counts},
                    )
                    if any(counts.values()):
                        self._emit("gateway", self.health())
                except Exception as exc:  # noqa: BLE001
                    self._last_error = {"code": -1, "message": str(exc)}

            now = time.monotonic()
            try:
                if not self._connected and not self._connect_blocked:
                    if now - last_init >= 3.0:
                        last_init = now
                        connect_started = time.monotonic()
                        self._try_connect()
                        connect_ms = int((time.monotonic() - connect_started) * 1000)
                        if self._connected:
                            last_connect_error = ""
                            self._stability_record(
                                "mt5.connect",
                                login=self._login(),
                                duration_ms=connect_ms,
                                detail={"server": (self._account or {}).get("server")},
                            )
                        elif self._last_error and not self._connect_blocked:
                            message = str(self._last_error.get("message") or "")
                            if (
                                message != last_connect_error
                                or time.monotonic() - last_connect_error_at >= 60
                            ):
                                last_connect_error = message
                                last_connect_error_at = time.monotonic()
                                self._stability_record(
                                    "mt5.connect_failed",
                                    "warn",
                                    duration_ms=connect_ms,
                                    detail={
                                        "code": self._last_error.get("code"),
                                        "message": message,
                                        "attempt": self._auth_failures,
                                    },
                                )
                else:
                    if now - last_tick >= 0.10:
                        last_tick = now
                        self._poll_ticks()
                    if now - last_state >= 0.30:
                        last_state = now
                        self._poll_trade_state()
                    if now - last_account >= 0.50:
                        last_account = now
                        self._poll_account()
                    if now - last_trail >= 0.40:
                        last_trail = now
                        self._trail_positions()
                        self._auto_breakeven()
                    if now - last_risk >= 2.0:
                        last_risk = now
                        self._poll_risk()
                    if now - last_alert >= 0.5:
                        last_alert = now
                        self._check_alerts()
                    if now - last_journal >= 2.0:
                        last_journal = now
                        login = self._login()
                        if login:
                            self._journal.sync(
                                login, server_offset=self._server_offset_value()
                            )
                    if now - last_backfill >= 1.0:
                        last_backfill = now
                        # 回填一段只占一个 tick；没任务或账户不匹配时立即返回
                        self._backfill.step()
            except Exception as exc:  # noqa: BLE001
                self._last_error = {"code": -1, "message": str(exc)}

            self._last_iteration_ms = int((time.monotonic() - loop_started) * 1000)
            stall_ms = int(getattr(self.cfg, "stability_stall_ms", 500) or 500)
            if (
                self._last_iteration_ms >= stall_ms
                and time.monotonic() - last_stall_at >= 30.0
            ):
                # 同类卡顿最多 30 秒记一次，避免异常期间刷屏
                last_stall_at = time.monotonic()
                self._stability_record(
                    "worker.stall",
                    "warn",
                    duration_ms=self._last_iteration_ms,
                    detail={
                        "queueDepth": self._queue.qsize()
                        if self._queue is not None
                        else 0
                    },
                )
            time.sleep(0.02)

    def _note_command(
        self, method: str, seconds: float, error: tuple[str, str] | None = None
    ) -> None:
        """记录命令耗时；超过服务端超时视为慢命令，写审计便于事后定位。"""
        self._command_count += 1
        ms = int(seconds * 1000)
        self._last_command = {"method": method, "ms": ms, "at": int(time.time())}
        self._slowest_command_ms = max(self._slowest_command_ms, ms)
        limit = command_timeout(method)
        # 轮询类只读命令成功且不慢时不落库：它们每天上万条，会把 90 天的事件表撑大
        quiet = method in QUIET_COMMANDS and error is None and seconds < limit
        if not quiet:
            self._stability_record(
                "command",
                method=method,
                duration_ms=ms,
                detail={"ok": error is None},
            )
        if error is not None:
            code, message = error
            self._stability_record(
                "command.error",
                "warn",
                method=method,
                duration_ms=ms,
                detail={"code": code, "message": message},
            )
        if seconds < limit:
            return
        log.warning("command %s took %.1fs (limit %.1fs)", method, seconds, limit)
        self._stability_record(
            "command.slow",
            "warn",
            method=method,
            duration_ms=ms,
            detail={"limitMs": int(limit * 1000)},
        )
        try:
            self.store.audit(
                "command.slow",
                {"method": method, "ms": ms, "limitMs": int(limit * 1000)},
            )
        except Exception:  # noqa: BLE001
            pass

    def _stability_record(
        self,
        kind: str,
        severity: str = "info",
        *,
        login: int = 0,
        method: str | None = None,
        duration_ms: int | None = None,
        detail: dict | None = None,
    ) -> None:
        """统一入口：测试用 __new__ 构造的 worker 没有记录器时静默跳过。"""
        recorder = getattr(self, "_stability", None)
        if recorder is not None:
            recorder.record(
                kind,
                severity,
                login=login,
                method=method,
                duration_ms=duration_ms,
                detail=detail,
            )

    # ---------- connection ----------

    def _profile(self) -> dict:
        return self.cfg.active_profile()

    def _login(self) -> int:
        return int((self._account or {}).get("login") or 0)














    def health(self) -> dict:
        self._refresh_server_offset()
        terminal = None
        if self._connected:
            info = mt5.terminal_info()
            if info is not None:
                terminal = {
                    "company": info.company,
                    "name": info.name,
                    "build": int(info.build),
                    "path": info.path,
                    "connected": bool(info.connected),
                    "tradeAllowed": bool(info.trade_allowed),
                    "dllsAllowed": bool(info.dlls_allowed),
                }
        busy = None
        if self._busy_since is not None:
            busy = {
                "method": self._busy_method,
                "seconds": round(time.monotonic() - self._busy_since, 1),
            }
        return {
            "connected": self._connected,
            "terminal": terminal,
            "account": self._account,
            "accounts": self._accounts_payload(),
            "activeAccountId": self._account_id,
            "limits": self._limits,
            "accountRisk": self.cfg.account_risk(self._account_id),
            "tradeMode": self._trade_mode,
            "config": self.cfg.public(),
            "lastError": self._last_error,
            "risk": self._risk,
            "serverTime": int(time.time()),
            "serverOffset": int(self._server_offset),
            "version": APP_VERSION,
            # 启动时的 SQLite 完整性自检结果（后台线程执行）
            "database": self.database_status(),
            # 运行观测：队列积压、慢命令、当前正在执行的命令、事件循环上一轮耗时
            "runtime": {
                "queueDepth": self._queue.qsize() if self._queue is not None else 0,
                "commands": self._command_count,
                "lastCommand": self._last_command,
                "slowestCommandMs": self._slowest_command_ms,
                "busy": busy,
                "pendingReconcile": self._needs_reconcile,
                "lastIterationMs": self._last_iteration_ms,
            },
        }

    def _stability_summary(self, p: dict) -> dict:
        """稳定性面板数据：进程、连接、命令、对账、计划与按天趋势。"""
        recorder = getattr(self, "_stability", None)
        try:
            days = int(p.get("days") or 7)
        except (TypeError, ValueError):
            days = 7
        if recorder is None:
            return {
                "generatedAt": int(time.time()),
                "days": days,
                "timezone": "local",
                "process": {"version": APP_VERSION},
                "connection": {"connected": self._connected},
                "commands": {},
                "reconcile": {},
                "plans": {},
                "risk": {},
                "byDay": [],
                "recent": [],
            }
        return recorder.summary(
            days=days,
            login=self._login(),
            connected=self._connected,
            version=APP_VERSION,
        )

    def _reload_notifier(self) -> None:
        """通道配置变化后热替换发送队列；不 join 旧线程，避免 SMTP 超时卡住工作线程。"""
        lock = getattr(self, "_notifier_lock", None)
        if lock is None:
            lock = threading.Lock()
            self._notifier_lock = lock
        with lock:
            old = getattr(self, "_notifier", None)
            new = Notifier(self.cfg.alert_channels, self.store)
            self._notifier = new
            if getattr(self, "_connected", False):
                new.start()
            if old is not None:
                old.stop()

    # ---------- command intents ----------

    def _execute(self, method: str, params: dict) -> Any:
        """命令执行入口：改单/撤单/平仓等先落意图，超时或崩溃后才能核对是否生效。"""
        if method in COMMAND_INTENT_METHODS:
            return self._execute_tracked(method, params)
        return self._dispatch(method, params)

    def _execute_tracked(self, method: str, params: dict) -> Any:
        login = self._login()
        client_id = self._command_client_id()
        try:
            self.store.save_intent(self._command_intent_row(method, params, client_id, login))
        except Exception:  # noqa: BLE001 - 意图落库失败不能阻塞交易命令
            client_id = ""
        try:
            result = self._dispatch(method, params)
        except GatewayError as exc:
            self._safe_update_intent(client_id, "rejected", error=exc.message, login=login)
            raise
        except Exception as exc:  # noqa: BLE001
            self._safe_update_intent(
                client_id, "unknown", error=f"{type(exc).__name__}: {exc}", login=login
            )
            raise
        self._safe_update_intent(client_id, "done", login=login)
        return result

    def _safe_update_intent(self, client_id: str, state: str, **fields: Any) -> None:
        if not client_id:
            return
        try:
            self.store.update_intent(client_id, state, **fields)
        except Exception:  # noqa: BLE001 - 对账状态写失败不影响命令结果
            pass

    def _command_client_id(self) -> str:
        seq = int(getattr(self, "_command_seq", 0)) + 1
        self._command_seq = seq
        return f"cmd-{int(time.time() * 1000)}-{seq}"[:31]

    def _command_intent_row(
        self, method: str, params: dict, client_id: str, login: int
    ) -> dict:
        ticket = int(params.get("ticket") or 0)
        order = self._cached_order(ticket) if method.startswith("order.") else None
        position = self._cached_position(ticket) if method.startswith("position.") else None
        item = order or position or {}
        before = {
            key: item.get(key)
            for key in ("volume", "sl", "tp", "price", "symbol", "side")
            if item.get(key) is not None
        }
        requested = {
            key: params[key]
            for key in (
                "price",
                "sl",
                "tp",
                "volume",
                "symbol",
                "offsetPoints",
                "moveToBe",
                "beOffsetPoints",
            )
            if key in params
        }
        return {
            "client_id": client_id,
            "login": login,
            "symbol": str(params.get("symbol") or item.get("symbol") or ""),
            "side": str(item.get("side") or ""),
            "type": method,
            "volume": float(params.get("volume") or item.get("volume") or 0.0),
            "price": params.get("price") if params.get("price") is not None else item.get("price"),
            "sl": params.get("sl") if params.get("sl") is not None else item.get("sl"),
            "tp": params.get("tp") if params.get("tp") is not None else item.get("tp"),
            "state": "sending",
            "ticket": ticket or None,
            "method": method,
            "request": json.dumps(
                {"params": requested, "before": before}, ensure_ascii=False
            ),
        }

    def _cached_order(self, ticket: int) -> dict | None:
        for item in self._orders:
            if int(item.get("ticket") or 0) == int(ticket):
                return item
        return None

    def _cached_position(self, ticket: int) -> dict | None:
        for item in self._positions:
            if int(item.get("ticket") or 0) == int(ticket):
                return item
        return None

    # ---------- dispatch ----------

    def _dispatch(self, method: str, p: dict) -> Any:
        handlers: dict[str, Callable[[dict], Any]] = {
            "ping": lambda _: {"pong": time.time()},
            "system.health": lambda _: self.health(),
            "system.setConfig": self._set_config,
            "system.setAccountRisk": self._set_account_risk,
            "system.setAccountDiscipline": self._set_account_discipline,
            "system.setAllowLive": self._set_allow_live,
            "system.setTradeMode": self._set_trade_mode,
            "system.halt": self._halt,
            "system.resume": self._resume,
            "system.reconcile": self._reconcile_now,
            "system.stability": self._stability_summary,
            "risk.status": lambda _: self._risk or self._compute_risk(),
            "symbols.list": self._symbols_list,
            "symbol.info": self._symbol_info,
            "history.get": self._history,
            "quotes.subscribe": self._quotes_subscribe,
            "quotes.unsubscribe": self._quotes_unsubscribe,
            "bars.subscribe": self._bars_subscribe,
            "bars.unsubscribe": self._bars_unsubscribe,
            "account.get": lambda _: self._require_account(),
            "accounts.create": self._create_account,
            "accounts.update": self._update_account,
            "accounts.delete": self._delete_account,
            "accounts.known": self._accounts_known,
            "accounts.scope": self._accounts_scope,
            "account.switch": self._switch_account,
            "positions.get": lambda _: self._positions,
            "orders.get": lambda _: self._orders,
            "executions.get": self._executions,
            "executions.stats": self._execution_stats,
            "audit.query": lambda p: self.store.audit_query(
                str(p.get("date") or datetime.now(timezone.utc).strftime("%Y-%m-%d")),
                p.get("kind"),
                p.get("text"),
                int(p.get("limit") or 300),
            ),
            "trade.preview": self._preview,
            "trade.size": self._size,
            "order.place": self._place,
            "discipline.start": self._discipline_start,
            "discipline.check": self._discipline_check,
            "order.modify": self._modify_order,
            "order.cancel": self._cancel_order,
            "order.cancelAll": self._cancel_all_orders,
            "position.modify": self._modify_position,
            "position.breakeven": self._breakeven,
            "position.trailing.set": self._set_trailing,
            "position.trailing.clear": self._clear_trailing,
            "position.close": self._close_position,
            "position.closeAll": self._close_all,
            "position.plan.add": self._plan_add,
            "position.plan.update": self._plan_update,
            "position.plan.remove": self._plan_remove,
            "position.plan.clear": self._plan_clear,
            "trade.flatten": self._flatten,
            "journal.list": self._journal_list,
            "journal.get": self._journal_get,
            "journal.stats": lambda p: self._journal.stats(
                int(p.get("days") if p.get("days") is not None else 30),
                self._login(),
                self._server_offset_value(),
                self._journal_filters(p),
                since=(int(p["since"]) if p.get("since") is not None else None),
                scope=self._accounts_scope(p)["scope"],
                accounts=self.store.account_meta_list(),
            ),
            "journal.tag": self._journal_tag,
            "journal.sync": lambda _: {
                "written": self._journal.sync(
                    self._login(), force=True, server_offset=self._server_offset_value()
                )
            },
            "journal.backfill.start": self._backfill_start,
            "journal.backfill.status": self._backfill_status,
            "journal.backfill.cancel": self._backfill_cancel,
            "journal.screenshot.save": self._journal_shot,
            "score.get": lambda p: self._review_call(
                lambda: self._score.get(
                    p,
                    self._login(),
                    self._server_offset_value(),
                    scope=self._accounts_scope(p)["scope"],
                    accounts=self.store.account_meta_list(),
                )
            ),
            "review.trades": lambda p: self._review_call(
                lambda: self._review.trades(
                    p,
                    self._login(),
                    self._server_offset_value(),
                    scope=self._accounts_scope(p)["scope"],
                    accounts=self.store.account_meta_list(),
                )
            ),
            "diary.calendar": lambda p: self._review_call(
                lambda: self._review.calendar(
                    p,
                    self._login(),
                    self._server_offset_value(),
                    scope=self._accounts_scope(p)["scope"],
                    accounts=self.store.account_meta_list(),
                )
            ),
            "diary.day": lambda p: self._review_call(
                lambda: self._review.day(
                    p, self._login(), self._server_offset_value()
                )
            ),
            "diary.note.save": lambda p: self._review_call(
                lambda: self._review.note_save(p, self._login())
            ),
            "diary.template.save": lambda p: self._review_call(
                lambda: self._review.template_save(p, self._login())
            ),
            "strategy.list": lambda p: self._review_call(
                lambda: self._review.strategy_list(p, self._login())
            ),
            "strategy.save": lambda p: self._review_call(
                lambda: self._review.strategy_save(p, self._login())
            ),
            "strategy.delete": lambda p: self._review_call(
                lambda: self._review.strategy_delete(p, self._login())
            ),
            "strategy.tradeNote": lambda p: self._review_call(
                lambda: self._review.trade_note(
                    p, self._login(), self._server_offset_value()
                )
            ),
            "strategy.tradeNote.save": lambda p: self._review_call(
                lambda: self._review.trade_note_save(
                    p, self._login(), self._server_offset_value()
                )
            ),
            "strategy.tradeNote.reviewed": lambda p: self._review_call(
                lambda: self._review.trade_note_reviewed(p, self._login())
            ),
            "strategy.check": lambda p: self._review_call(
                lambda: self._review.check(p, self._login())
            ),
            "strategy.adherence": lambda p: self._review_call(
                lambda: self._review.adherence(
                    p,
                    self._login(),
                    self._server_offset_value(),
                    scope=self._accounts_scope(p)["scope"],
                    accounts=self.store.account_meta_list(),
                )
            ),
            "routine.list": lambda p: self._routine_call(
                lambda: self._routines.list(p, self._login())
            ),
            "routine.seed": lambda p: self._routine_call(
                lambda: self._routines.seed(p, self._login())
            ),
            "routine.day": lambda p: self._routine_call(
                lambda: self._routines.day(p, self._login())
            ),
            "routine.save": lambda p: self._routine_call(
                lambda: self._routines.save(p, self._login())
            ),
            "routine.delete": lambda p: self._routine_call(
                lambda: self._routines.delete(p, self._login())
            ),
            "routine.toggle": lambda p: self._routine_call(
                lambda: self._routines.toggle(p, self._login())
            ),
            "routine.heatmap": lambda p: self._routine_call(
                lambda: self._routines.heatmap(p, self._login())
            ),
            "daily.review.preview": lambda p: self._daily_call(
                lambda: self._daily.preview(
                    p, self._login(), self._server_offset_value()
                )
            ),
            "daily.review.save": lambda p: self._daily_call(
                lambda: self._daily.save(p, self._login())
            ),
            "daily.review.get": lambda p: self._daily_call(
                lambda: self._daily.get(p, self._login())
            ),
            "daily.review.list": lambda p: self._daily_call(
                lambda: self._daily.list(p, self._login())
            ),
            "challenge.get": lambda p: self._challenge_call(
                lambda: self._challenge.get(
                    p,
                    self._login(),
                    self._account,
                    self._risk,
                    self._server_offset_value(),
                )
            ),
            "challenge.save": lambda p: self._challenge_call(
                lambda: self._challenge.save(p, self._login(), self._account)
            ),
            "challenge.reset": lambda p: self._challenge_call(
                lambda: self._challenge.reset(p, self._login())
            ),
            "missed.list": lambda p: self._missed_call(
                lambda: self._missed.list(
                    p,
                    self._login(),
                    self._server_offset_value(),
                    scope=self._accounts_scope(p)["scope"],
                    accounts=self.store.account_meta_list(),
                )
            ),
            "missed.save": lambda p: self._missed_call(
                lambda: self._missed.save(p, self._login())
            ),
            "missed.delete": lambda p: self._missed_call(
                lambda: self._missed.delete(p, self._login())
            ),
            "missed.simulate": lambda p: self._missed_call(
                lambda: self._missed.simulate(p, self._login(), self._missed_bars)
            ),
            "replay.list": self._replay_list,
            "replay.save": self._replay_save,
            "replay.delete": self._replay_delete,
            "ai.status": lambda _: self._ai_call(lambda: self._ai.status(self._login())),
            "ai.payload": lambda p: self._ai_call(
                lambda: self._ai.preview(p, self._login(), self._server_offset)
            ),
            "ai.settings.save": lambda p: self._ai_call(
                lambda: self._ai.settings_save(p)
            ),
            "ai.models": lambda p: self._ai_call(lambda: self._ai.models(p)),
            "ai.test": lambda p: self._ai_call(lambda: self._ai.test_connection(p)),
            "ai.modelsClear": lambda _: self._ai_call(lambda: self._ai.models_clear()),
            "ai.review": lambda p: self._ai_call(
                lambda: self._ai.review(p, self._login(), self._server_offset)
            ),
            "ai.cached": lambda p: self._ai_call(
                lambda: self._ai.cached(p, self._login(), self._server_offset)
            ),
            "ai.cacheClear": lambda p: self._ai_call(
                lambda: self._ai.cache_clear(p, self._login(), self._server_offset)
            ),
            "ai.chat": lambda p: self._ai_call(
                lambda: self._ai.chat(p, self._login(), self._server_offset)
            ),
            "ai.rules": lambda p: self._ai_call(
                lambda: self._ai.rules(p, self._login(), self._server_offset)
            ),
            "ai.due": lambda _: self._ai_call(
                lambda: self._ai.due(self._login(), self._server_offset)
            ),
            "ai.market": lambda p: self._ai_call(
                lambda: self._ai.market(
                    self._ai_market_input(p), self._login(), self._server_offset
                )
            ),
            "ai.view": lambda p: self._ai_call(
                lambda: self._ai.view(
                    self._ai_view_input(p), self._login(), self._server_offset
                )
            ),
            "ai.views": lambda p: self._ai_call(lambda: self._ai_views(p)),
            "ai.precheck": lambda p: self._ai_call(
                lambda: self._ai.precheck(
                    self._ai_market_input(p), self._login(), self._server_offset
                )
            ),
            "ai.position": lambda p: self._ai_call(
                lambda: self._ai.position(
                    self._ai_market_input(p), self._login(), self._server_offset
                )
            ),
            "ai.alert": lambda p: self._ai_call(
                lambda: self._ai.alert(
                    self._ai_market_input(p), self._login(), self._server_offset
                )
            ),
            "calendar.week": lambda _: week_payload(),
            "data.export": self._data_export,
            "data.info": lambda _: {
                "dir": str(self.store.base_dir),
                "exports": str(self.store.base_dir / "exports"),
                "backups": str(self.store.base_dir / "backups"),
            },
            "data.backup.create": self._data_backup,
            "data.backup.list": lambda _: exporter.list_backups(self.store.base_dir),
            "alerts.list": lambda _: self.store.alerts_list(self._login()),
            "alerts.create": self._alert_create,
            "alerts.update": self._alert_update,
            "alerts.delete": self._alert_delete,
            "alerts.test": self._alert_test,
            "alerts.channels.list": self._alerts_channels_list,
            "alerts.channels.save": self._alerts_channel_save,
            "alerts.channels.delete": self._alerts_channel_delete,
            "alerts.channels.test": self._alerts_channel_test,
            "watchlist.get": self._watchlist,
            "watchlist.set": self._watchlist_set,
            "ui.templates.get": self._ui_templates,
            "ui.templates.set": self._ui_templates_set,
            "ui.snapshot.get": self._ui_snapshot,
            "ui.snapshot.set": self._ui_snapshot_set,
            "diagnostics.get": self._diagnostics,
        }
        handler = handlers.get(method)
        if handler is None:
            raise GatewayError("UNKNOWN_METHOD", f"未知方法: {method}")
        return handler(p)

    def _review_call(self, thunk: Callable[[], Any]) -> Any:
        """复盘层的校验错误转成统一的 GatewayError。"""
        try:
            return thunk()
        except ReviewError as exc:
            raise GatewayError(exc.code, exc.message) from exc

    def _routine_call(self, thunk: Callable[[], Any]) -> Any:
        try:
            return thunk()
        except RoutineError as exc:
            raise GatewayError(exc.code, exc.message) from exc

    def _missed_call(self, thunk: Callable[[], Any]) -> Any:
        try:
            return thunk()
        except MissedError as exc:
            raise GatewayError(exc.code, exc.message) from exc

    def _daily_call(self, thunk: Callable[[], Any]) -> Any:
        try:
            return thunk()
        except DailyReviewError as exc:
            raise GatewayError(exc.code, exc.message) from exc

    def _challenge_call(self, thunk: Callable[[], Any]) -> Any:
        try:
            return thunk()
        except ChallengeError as exc:
            raise GatewayError(exc.code, exc.message) from exc

    def _ai_call(self, thunk: Callable[[], Any]) -> Any:
        try:
            return thunk()
        except AIError as exc:
            raise GatewayError(exc.code, exc.message) from exc

    # ---------- AI 快照：只在本地聚合，不把原始 K 线交给模型 ----------

    def _ai_positions_snapshot(self) -> tuple[list[dict], float]:
        now = int(time.time())
        out: list[dict] = []
        total_risk = 0.0
        for position in self._positions:
            symbol = str(position.get("symbol") or "")
            side = str(position.get("side") or "")
            if not symbol or side not in ("buy", "sell"):
                continue
            entry = float(position.get("openPrice") or 0)
            tick = mt5.symbol_info_tick(symbol)
            current = entry
            if tick is not None:
                current = float(tick.bid if side == "buy" else tick.ask)
            sl = position.get("sl")
            risk = None
            if sl:
                distance = abs(entry - float(sl))
                if distance > 0:
                    risk = (
                        (current - entry) / distance
                        if side == "buy"
                        else (entry - current) / distance
                    )
                    total_risk += abs(risk)
            open_time = int(position.get("openTime") or now)
            out.append(
                {
                    "symbol": symbol,
                    "side": side,
                    "volume": float(position.get("volume") or 0),
                    "entry": entry,
                    "sl": float(sl) if sl else None,
                    "tp": float(position.get("tp"))
                    if position.get("tp")
                    else None,
                    "current": current,
                    "r": risk,
                    "durationMin": max(0, (now - open_time) // 60),
                }
            )
        return out, round(total_risk, 2)

    def _ai_recent(self, symbol: str) -> dict | None:
        rows = [
            row
            for row in self.store.journal_list(120, 0, self._login(), {"symbol": symbol})
            if row.get("symbol") == symbol
        ][:20]
        if not rows:
            return None
        wins = 0
        net_r = 0.0
        tags: dict[str, float] = {}
        for row in rows:
            profit = float(row.get("profit") or 0)
            if profit > 0:
                wins += 1
            risk = float(row.get("risk") or 0)
            if risk <= 0:
                continue
            value = profit / risk
            net_r += value
            tag = str(row.get("tag") or "").strip()
            if tag:
                tags[tag] = round(tags.get(tag, 0.0) + value, 2)
        return {
            "symbolTrades": len(rows),
            "symbolWinRate": round(wins / len(rows), 2),
            "symbolNetR": round(net_r, 2),
            "topTags": [
                {"tag": tag, "netR": value}
                for tag, value in sorted(tags.items(), key=lambda item: -item[1])[:3]
            ],
        }

    @staticmethod
    def _ai_symbol(p: dict) -> str:
        symbol = str(p.get("symbol") or "").strip()
        if symbol:
            return symbol
        for key in ("plan", "position", "alert"):
            item = p.get(key)
            if isinstance(item, dict) and item.get("symbol"):
                return str(item["symbol"]).strip()
        return ""

    def _ai_market_input(self, p: dict) -> dict:
        symbol = self._ai_symbol(p)
        if not symbol:
            raise GatewayError("BAD_SYMBOL", "AI 分析缺少品种")
        info = self._ensure_symbol(symbol)
        timeframe = str(p.get("timeframe") or "15")
        replay = p.get("replayAsOf")
        try:
            replay_as_of = int(replay) if replay is not None else None
        except (TypeError, ValueError):
            raise GatewayError("BAD_REPLAY", "回放时间戳无效") from None
        history_params: dict = {"symbol": symbol, "resolution": timeframe, "count": 120}
        if replay_as_of:
            history_params["to"] = replay_as_of
        history = self._history(history_params)
        bars = history["bars"]
        if not bars:
            raise GatewayError("NO_DATA", f"{symbol} 没有可用的 K 线")
        positions, total_risk = ([], 0.0) if replay_as_of else self._ai_positions_snapshot()
        payload = dict(p)
        payload.update(
            {
                "symbol": symbol,
                "timeframe": timeframe,
                "bars": bars,
                "digits": int(history["digits"]),
                "point": float(info.point),
                "positions": [item for item in positions if item["symbol"] == symbol],
                "totalOpenRiskR": total_risk,
                "asOf": replay_as_of or int(time.time()),
                "timezoneOffsetMin": int(self._server_offset or 0),
                "replayAsOf": replay_as_of,
                "recent": None if replay_as_of else self._ai_recent(symbol),
            }
        )
        tick = None if replay_as_of else mt5.symbol_info_tick(symbol)
        if replay_as_of:
            close = float(bars[-1]["close"])
            payload["tick"] = {"bid": close, "ask": close}
        elif tick is not None:
            payload["tick"] = {"bid": float(tick.bid), "ask": float(tick.ask)}
        return payload

    def _ai_view_input(self, p: dict) -> dict:
        symbol = self._ai_symbol(p)
        if not symbol:
            raise GatewayError("BAD_SYMBOL", "AI 研判缺少品种")
        info = self._ensure_symbol(symbol)
        replay = p.get("replayAsOf")
        try:
            replay_as_of = int(replay) if replay is not None else None
        except (TypeError, ValueError):
            raise GatewayError("BAD_REPLAY", "回放时间戳无效") from None
        bars_by_tf: dict[str, list[dict]] = {}
        digits = int(info.digits)
        for resolution in ("5", "15", "60", "240"):
            history_params: dict = {
                "symbol": symbol,
                "resolution": resolution,
                "count": 120,
            }
            if replay_as_of:
                history_params["to"] = replay_as_of
            history = self._history(history_params)
            if history.get("bars"):
                bars_by_tf[resolution] = history["bars"]
                digits = int(history["digits"])
        if not bars_by_tf:
            raise GatewayError("NO_DATA", f"{symbol} 没有可用的多周期 K 线")
        payload = dict(p)
        payload.update(
            {
                "symbol": symbol,
                "timeframe": str(p.get("timeframe") or "15"),
                "bars": bars_by_tf,
                "digits": digits,
                "point": float(info.point),
                "asOf": replay_as_of or int(time.time()),
                "timezoneOffsetMin": int(self._server_offset or 0),
                "replayAsOf": replay_as_of,
            }
        )
        if replay_as_of:
            primary = bars_by_tf.get("15") or next(iter(bars_by_tf.values()))
            close = float(primary[-1]["close"])
            payload["tick"] = {"bid": close, "ask": close}
        else:
            tick = mt5.symbol_info_tick(symbol)
            if tick is not None:
                payload["tick"] = {"bid": float(tick.bid), "ask": float(tick.ask)}
        return payload

    def _ai_views(self, p: dict) -> Any:
        now = int(time.time())
        quotes: list[dict] = []
        for item in self.store.ai_views_pending(self._login(), 30):
            seconds = {
                "1": 60,
                "5": 300,
                "15": 900,
                "30": 1800,
                "60": 3600,
                "240": 14400,
                "D1": 86400,
            }.get(str(item.get("timeframe")), 900)
            due_at = int(item["created_at"]) + seconds * int(item["horizon_bars"])
            if now < due_at:
                continue
            try:
                history = self._history(
                    {
                        "symbol": item["symbol"],
                        "resolution": item["timeframe"],
                        "count": 2,
                    }
                )
            except Exception:  # noqa: BLE001 - 单个品种取不到就留到下次
                continue
            bars = history.get("bars") or []
            if bars:
                quotes.append({"id": int(item["id"]), "close": float(bars[-1]["close"])})
        return self._ai.views(
            p, self._login(), self._server_offset, quotes=quotes
        )

    # ---------- system ----------





    # ---------- 风控状态 ----------








    # ---------- 交易日志 ----------




    # ---------- 导出 / 备份 ----------



    # ---------- 告警 ----------






    # ---------- 自选表 ----------




    # ---------- symbols ----------





    # ---------- market data ----------












    # ---------- account / positions / orders ----------









    # ---------- trade analysis ----------




    # ---------- trade execution ----------
































    # ---------- reconciliation ----------

    def _reconcile(self, trigger: str = "auto") -> dict[str, int]:
        """把发送中/未知的意图与 MT5 实际状态对齐。

        order.place 按 clientOrderId 前缀查挂单/持仓/成交；
        改单/撤单/平仓等命令按方法核对目标是否真的生效。
        """
        stats = {
            "checked": 0,
            "found": 0,
            "notFound": 0,
            "applied": 0,
            "notApplied": 0,
            "skipped": 0,
        }
        login = self._login()
        intents = [
            item
            for item in self.store.recent_intents(200, login)
            if item.get("state") in ("sending", "unknown")
        ]
        if not intents:
            return stats

        place_intents = [item for item in intents if self._intent_method(item) == "order.place"]
        deals, deals_ok = self._reconcile_deals(place_intents) if place_intents else ([], True)

        for intent in intents:
            stats["checked"] += 1
            method = self._intent_method(intent)
            if method == "order.place":
                result = self._reconcile_place(intent, deals, deals_ok)
            else:
                result = self._reconcile_command(method, intent)
            self._apply_reconcile_result(intent, method, result, stats)
        if stats["checked"]:
            self._stability_record(
                "reconcile.run", detail={"trigger": trigger, **stats}
            )
        return stats

    @staticmethod
    def _intent_method(intent: dict) -> str:
        return str(intent.get("method") or "order.place")

    @staticmethod
    def _intent_request(intent: dict) -> dict:
        raw = intent.get("request")
        if not raw:
            return {}
        try:
            data = json.loads(raw)
        except (TypeError, ValueError):
            return {}
        return data if isinstance(data, dict) else {}

    def _reconcile_deals(self, intents: list[dict]) -> tuple[list[Any], bool]:
        """按最早意图的下单时间回溯成交；历史不可用时返回 ok=False。"""
        now = int(time.time())
        starts = [int(item.get("created_at") or 0) for item in intents if item.get("created_at")]
        start = min(starts) if starts else now - 86400
        start = max(start - 3600, now - 30 * 86400)
        try:
            raw = mt5.history_deals_get(
                datetime.fromtimestamp(start), datetime.fromtimestamp(now + 3600)
            )
            deals = [d for d in (raw or ()) if int(getattr(d, "time", 0) or 0) >= start]
            return deals, True
        except Exception:  # noqa: BLE001 - 读不到时不能贸然判定「不存在」
            return [], False

    def _reconcile_place(self, intent: dict, deals: list[Any], deals_ok: bool) -> dict:
        cid = str(intent.get("client_id") or "")
        prefix = cid[:20]
        if not prefix:
            return {"state": "skipped", "detail": {"reason": "missing_client_id"}}
        symbol = str(intent.get("symbol") or "")
        side = str(intent.get("side") or "")

        def matches(item: dict) -> bool:
            comment = str(item.get("comment") or "")
            if not comment.startswith(prefix):
                return False
            if symbol and str(item.get("symbol") or "") != symbol:
                return False
            if side and str(item.get("side") or "") != side:
                return False
            return True

        # 先看持仓：能在持仓里找到说明已经成交，比挂单状态更准确
        positions = [item for item in self._positions if matches(item)]
        if positions:
            if len({int(item.get("ticket") or 0) for item in positions}) > 1:
                return {"state": "skipped", "detail": {"reason": "ambiguous_positions"}}
            filled = sum(float(item.get("volume") or 0) for item in positions)
            want = float(intent.get("volume") or 0)
            state = "working" if want and filled < want - 1e-9 else "filled"
            return {"state": state, "ticket": int(positions[0].get("ticket") or 0)}

        orders = [item for item in self._orders if matches(item)]
        if orders:
            if len({int(item.get("ticket") or 0) for item in orders}) > 1:
                return {"state": "skipped", "detail": {"reason": "ambiguous_orders"}}
            return {"state": "accepted", "ticket": int(orders[0].get("ticket") or 0)}

        for deal in deals:
            comment = str(getattr(deal, "comment", "") or "")
            if not comment.startswith(prefix):
                continue
            deal_symbol = str(getattr(deal, "symbol", "") or "")
            if symbol and deal_symbol and deal_symbol != symbol:
                continue
            ticket = int(
                getattr(deal, "position_id", 0)
                or getattr(deal, "order", 0)
                or getattr(deal, "ticket", 0)
            )
            return {"state": "filled", "ticket": ticket}

        if not deals_ok:
            return {"state": "skipped", "detail": {"reason": "deals_unavailable"}}
        return {"state": "not_found", "error": "重启后未在挂单/持仓/成交中找到"}

    def _reconcile_command(self, method: str, intent: dict) -> dict:
        request = self._intent_request(intent)
        params = request.get("params") or {}
        ticket = int(params.get("ticket") or intent.get("ticket") or 0)

        if method in ("order.modify", "order.cancel"):
            order = self._cached_order(ticket)
            if method == "order.cancel":
                if order is None:
                    return {"state": "done"}
                return {"state": "not_applied", "detail": {"order": ticket}}
            if order is None:
                return {"state": "not_found", "error": f"找不到挂单 {ticket}"}
            mismatch = self._field_mismatch(order, params, ("price", "sl", "tp"))
            if mismatch:
                return {"state": "not_applied", "detail": {"mismatch": mismatch}}
            return {"state": "done"}

        if method in ("position.modify", "position.breakeven", "position.close"):
            position = self._cached_position(ticket)
            if method == "position.close":
                if position is None:
                    return {"state": "done"}
                before = float(request.get("before", {}).get("volume") or 0)
                current = float(position.get("volume") or 0)
                if before and current < before - 1e-9:
                    return {"state": "done", "detail": {"volume": current}}
                return {"state": "not_applied", "detail": {"volume": current}}
            if position is None:
                return {"state": "not_found", "error": f"找不到持仓 {ticket}"}
            if method == "position.breakeven":
                entry = float(position.get("openPrice") or 0)
                sl = float(position.get("sl") or 0)
                side = str(position.get("side") or "")
                ok = bool(sl) and (
                    (side == "buy" and sl >= entry - 1e-6)
                    or (side == "sell" and sl <= entry + 1e-6)
                )
                if ok:
                    return {"state": "done"}
                return {"state": "not_applied", "detail": {"sl": sl, "entry": entry}}
            mismatch = self._field_mismatch(position, params, ("sl", "tp"))
            if mismatch:
                return {"state": "not_applied", "detail": {"mismatch": mismatch}}
            return {"state": "done"}

        if method in ("order.cancelAll", "position.closeAll", "trade.flatten"):
            symbol = str(params.get("symbol") or "")
            orders = [
                o for o in self._orders if not symbol or str(o.get("symbol") or "") == symbol
            ]
            positions = [
                p for p in self._positions if not symbol or str(p.get("symbol") or "") == symbol
            ]
            if method == "order.cancelAll":
                ok = not orders
            elif method == "position.closeAll":
                ok = not positions
            else:
                ok = not orders and not positions
            if ok:
                return {"state": "done"}
            return {
                "state": "not_applied",
                "detail": {"orders": len(orders), "positions": len(positions)},
            }

        return {"state": "skipped", "detail": {"reason": "unsupported_method"}}

    @staticmethod
    def _field_mismatch(item: dict, params: dict, fields: tuple[str, ...]) -> dict:
        mismatch: dict[str, dict] = {}
        for field in fields:
            if field not in params:
                continue
            target = params.get(field)
            if target is None:
                continue
            current = item.get(field)
            if field == "price" and current is None:
                current = item.get("openPrice")
            if abs(float(current or 0) - float(target or 0)) > 1e-6:
                mismatch[field] = {"want": target, "now": current}
        return mismatch

    def _apply_reconcile_result(
        self, intent: dict, method: str, result: dict, stats: dict[str, int]
    ) -> None:
        cid = str(intent.get("client_id") or "")
        login = self._login()
        state = str(result.get("state") or "skipped")
        detail = result.get("detail") or {}
        if state in ("filled", "accepted", "working"):
            self.store.update_intent(
                cid,
                state,
                ticket=int(result.get("ticket") or 0),
                error=None,
                login=login,
            )
            stats["found"] += 1
            self.store.audit(
                "reconcile.found", {"clientId": cid, "ticket": result.get("ticket")}
            )
            return
        if state in ("done", "not_applied", "not_found"):
            self.store.update_intent(
                cid, state, error=result.get("error"), login=login
            )
            if state == "done":
                stats["applied"] += 1
            elif state == "not_applied":
                stats["notApplied"] += 1
                self._stability_record(
                    "reconcile.not_applied",
                    "warn",
                    login=login,
                    detail={"clientId": cid, "method": method},
                )
            else:
                stats["notFound"] += 1
                self._stability_record(
                    "reconcile.not_found",
                    "warn",
                    login=login,
                    detail={"clientId": cid, "method": method},
                )
            self.store.audit(
                f"reconcile.{state}", {"clientId": cid, "method": method, **detail}
            )
            return
        stats["skipped"] += 1
        self.store.audit(
            "reconcile.skipped", {"clientId": cid, "method": method, **detail}
        )

    def _reconcile_now(self, _p: dict) -> dict:
        if not self._connected:
            raise GatewayError("DISCONNECTED", "MT5 终端未连接")
        stats = self._reconcile("manual")
        self.store.audit("reconcile.manual", stats)
        return stats

    # ---------- events ----------

    def _emit(self, event: str, data: Any) -> None:
        if self._loop is None or self._loop.is_closed():
            return
        try:
            asyncio.run_coroutine_threadsafe(self._publish(event, data), self._loop)
        except RuntimeError:
            pass
