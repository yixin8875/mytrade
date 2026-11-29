from __future__ import annotations

import base64
import json
import math
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import MetaTrader5 as mt5

from metrics import is_loss, is_win
from scope import row_offset, scope_context
from store import Store


def _weighted(pairs: list[tuple[float, float]]) -> float:
    total = sum(volume for volume, _ in pairs)
    return sum(volume * price for volume, price in pairs) / total if total else 0.0


def _fills(deals: list[Any]) -> list[dict[str, Any]]:
    """逐笔入场/出场成交，按时间排序；交易图据此画每一笔成交点。"""
    out: list[dict[str, Any]] = []
    for deal in deals:
        entry = int(getattr(deal, "entry", 0) or 0)
        if entry not in (0, 1, 3):
            continue
        try:
            out.append(
                {
                    "side": "in" if entry == 0 else "out",
                    "time": int(deal.time),
                    "price": float(deal.price),
                    "volume": float(deal.volume),
                }
            )
        except (AttributeError, TypeError, ValueError):
            continue
    out.sort(key=lambda item: (item["time"], 0 if item["side"] == "in" else 1))
    return out


def _close_kind(comment: str) -> str:
    text = comment.strip().lower()
    # 模板分批止盈的成交注释是 "tpl-partial"，开头的 tp 不是止盈单
    if text.startswith("tpl"):
        return "manual"
    if text.startswith("tp"):
        return "tp"
    if text.startswith("sl"):
        return "sl"
    if text.startswith("so"):
        return "stop_out"
    return "manual"


def _clean_shot_meta(meta: Any) -> dict[str, Any] | None:
    """只保留前端标注需要的价格锚点，避免把任意 JSON 写进截图目录。"""
    if not isinstance(meta, dict):
        return None
    anchors: list[dict[str, float]] = []
    for item in meta.get("anchors") or []:
        if not isinstance(item, dict):
            continue
        try:
            price = float(item.get("price"))
            y = float(item.get("y"))
        except (TypeError, ValueError):
            continue
        if not (math.isfinite(price) and math.isfinite(y)):
            continue
        anchors.append({"price": round(price, 10), "y": round(max(0.0, min(1.0, y)), 6)})
        if len(anchors) >= 8:
            break
    if len(anchors) < 2:
        return None
    try:
        digits = int(meta.get("digits") or 5)
    except (TypeError, ValueError):
        digits = 5
    return {
        "version": 1,
        "digits": max(0, min(8, digits)),
        "symbol": str(meta.get("symbol") or "")[:40],
        "interval": str(meta.get("interval") or "")[:12],
        "anchors": anchors,
    }


def _r_multiple(profit: float, risk: float | None) -> float | None:
    """盈亏折算成初始风险倍数；没有记录风险的交易不参与 R 统计。"""
    if risk is None or risk <= 0:
        return None
    return profit / risk


def _row_offset(row: dict, fallback: int | None) -> int | None:
    """单笔交易同步时记下的服务器时区差；老数据回退到该账户已知的偏移。"""
    return row_offset(row, fallback)


def _row_key(row: dict) -> tuple[int, int]:
    """跨账户统计里同一持仓号可能重复，风险表等内部映射统一用 (login, position_id)。"""
    return (int(row.get("login") or 0), int(row["position_id"]))


def _lookup(mapping: dict | None, row: dict):
    """先按 (login, position_id) 取；兼容只按持仓号建的旧映射。"""
    if not mapping:
        return None
    key = _row_key(row)
    if key in mapping:
        return mapping[key]
    return mapping.get(int(row["position_id"]))


def _window_start(days: int, since: int | None, offset: int, tz: int) -> int:
    """按某个账户自己的服务器偏移计算统计窗口起点。"""
    if since is not None:
        return max(0, int(since))
    if days <= 0:
        return 0
    now = int(time.time())
    local_midnight = ((now + tz * 60) // 86400) * 86400
    return max(0, local_midnight - (max(1, days) - 1) * 86400 - tz * 60 + int(offset or 0))


def _local_offset_min() -> int:
    """本机时区相对 UTC 的分钟数（东八区 = 480），与复盘层同一口径。"""
    dst = time.daylight and time.localtime().tm_isdst
    seconds = time.altzone if dst else time.timezone
    return int(-seconds // 60)


def _duration_bucket(seconds: int) -> str:
    if seconds < 15 * 60:
        return "15 分内"
    if seconds < 60 * 60:
        return "15 分–1 时"
    if seconds < 4 * 60 * 60:
        return "1–4 时"
    if seconds < 24 * 60 * 60:
        return "4–24 时"
    return "1 天以上"


def _r_summary(curve: list[dict], hit1r: int, total_trades: int) -> dict:
    """R 曲线的汇总：平均 / 累计 R、R 口径回撤和 1R 到达率。"""
    values = [float(point["r"]) for point in curve]
    total = float(curve[-1]["cum"]) if curve else 0.0
    peak = 0.0
    drawdown = 0.0
    for point in curve:
        peak = max(peak, float(point["cum"]))
        drawdown = max(drawdown, peak - float(point["cum"]))
    return {
        "trades": len(values),
        "coverage": round(len(values) / total_trades * 100, 1) if total_trades else None,
        "avgR": round(total / len(values), 2) if values else None,
        "totalR": round(total, 2),
        "bestR": round(max(values), 2) if values else None,
        "worstR": round(min(values), 2) if values else None,
        "maxDrawdownR": round(drawdown, 2),
        "hit1R": round(hit1r / len(values) * 100, 1) if values else None,
    }


def _plan_fidelity(
    rows: list[dict],
    risks: dict[tuple[int, int], float],
    plans: dict[int, dict],
    steps: dict[int, list[dict]],
) -> dict:
    """模板计划执行情况：有多少真的走到 1R、移了保本、并且守住了不亏。"""
    planned = 0
    reached = 0
    breakeven = 0
    held = 0
    r_values: list[float] = []
    for row in rows:
        ticket = int(row["position_id"])
        if ticket not in plans:
            continue
        planned += 1
        risk = _lookup(risks, row)
        r = _r_multiple(float(row["profit"]), risk)
        if r is not None:
            r_values.append(r)
        mfe = row.get("mfe")
        if risk is None or mfe is None or float(mfe) + 1e-9 < risk:
            continue
        reached += 1
        moved = any(
            float(step.get("atR") or 0) >= 1 and step.get("breakeven") is not None
            for step in steps.get(ticket, [])
        )
        if not moved:
            continue
        breakeven += 1
        if float(row["profit"]) >= 0:
            held += 1
    return {
        "planned": planned,
        "reached1R": reached,
        "breakeven": breakeven,
        "held": held,
        "breakevenRate": round(breakeven / reached * 100, 1) if reached else None,
        "heldRate": round(held / breakeven * 100, 1) if breakeven else None,
        "avgR": round(sum(r_values) / len(r_values), 2) if r_values else None,
    }


def _execution_cross(
    rows: list[dict], entries: dict[tuple[int, int], dict]
) -> dict:
    """把每笔交易的入场点差/滑点按输赢分组，看执行成本和结果的关系。"""
    buckets: dict[str, list[dict]] = {"win": [], "loss": []}
    for row in rows:
        entry = _lookup(entries, row)
        if entry is None:
            continue
        buckets["win" if float(row["profit"]) > 0 else "loss"].append(entry)

    def summarize(items: list[dict]) -> dict:
        slips = [float(item["slippage"]) for item in items if item.get("slippage") is not None]
        spreads = [float(item["spread"]) for item in items if item.get("spread") is not None]
        return {
            "trades": len(items),
            "avgSlippage": round(sum(slips) / len(slips), 2) if slips else None,
            "avgSpread": round(sum(spreads) / len(spreads), 1) if spreads else None,
        }

    return {
        "matched": len(buckets["win"]) + len(buckets["loss"]),
        "wins": summarize(buckets["win"]),
        "losses": summarize(buckets["loss"]),
    }


class TradeJournal:
    """把历史成交配对成「一笔交易」，补 MFE/MAE、持有时长，并按维度出统计。

    只允许 MT5 工作线程调用（内部直接用 mt5 模块）。
    """

    def __init__(self, store: Store) -> None:
        self.store = store
        self._last_sync = 0.0
        self._risk_cache: dict[tuple, float | None] = {}
        self._orders_cache: (
            tuple[int, float, dict[int, tuple[float | None, float | None]]] | None
        ) = None
        self._plan_cache: tuple[int, float, dict, dict] | None = None
        self.shots_dir = store.base_dir / "data" / "shots"
        self.shots_dir.mkdir(parents=True, exist_ok=True)
        # 已经给哪些账户回填过 server_offset
        self._offset_backfilled: set[int] = set()
        # account_meta 的同步时间戳不用每 4 秒写一次，最多每分钟一次
        self._last_meta_touch = 0.0

    # ---------- 同步 ----------

    def sync(
        self,
        login: int,
        force: bool = False,
        server_offset: int | None = None,
        days: int = 30,
        mfe_days: int = 30,
    ) -> int:
        """常规滚动同步；`days` 可扩大读取窗口，MFE/MAE 只算 `mfe_days` 内的交易。"""
        now = time.monotonic()
        if not force and now - self._last_sync < 4.0:
            return 0
        self._last_sync = now
        self._prepare_offset(login, server_offset)
        start = datetime.now() - timedelta(days=max(1, int(days)))
        end = datetime.now() + timedelta(days=1)
        try:
            raw = mt5.history_deals_get(start, end)
        except Exception:  # noqa: BLE001 - 历史读不到就等下一轮
            return 0
        return self._ingest(
            login, raw, server_offset, self._order_levels(login), mfe_days
        )

    def sync_range(
        self,
        login: int,
        start: datetime,
        end: datetime,
        server_offset: int | None = None,
        mfe_days: int = 180,
    ) -> int:
        """回填用：读取任意历史窗口，不受常规同步节流限制。"""
        self._prepare_offset(login, server_offset)
        try:
            raw = mt5.history_deals_get(start, end)
        except Exception:  # noqa: BLE001 - 单段失败由回填游标重试
            return 0
        return self._ingest(
            login,
            raw,
            server_offset,
            self._order_levels_range(login, start, end),
            mfe_days,
        )

    def _prepare_offset(self, login: int, server_offset: int | None) -> None:
        # 老记录没有服务器时区差：每个账户补一次，已有值的不覆盖。
        # 放在读历史之前，账户暂时没有新成交时也能补上。
        if server_offset is not None and login not in self._offset_backfilled:
            self.store.journal_backfill_offset(login, int(server_offset))
            self._offset_backfilled.add(login)

    def _ingest(
        self,
        login: int,
        raw: Any,
        server_offset: int | None,
        order_levels: dict[int, tuple[float | None, float | None]],
        mfe_days: int,
    ) -> int:
        if not raw:
            self._touch_account_meta(login)
            return 0
        mfe_cutoff = int(time.time()) - max(0, int(mfe_days)) * 86400

        groups: dict[int, list[Any]] = {}
        for deal in raw:
            position_id = int(getattr(deal, "position_id", 0) or 0)
            if position_id <= 0 or int(getattr(deal, "type", 0)) >= 2:
                continue
            groups.setdefault(position_id, []).append(deal)

        # 成交记录本身不带止损，开仓订单的历史记录带 sl/tp；
        # 按 position_id 取最早一张带止损/止盈的订单，作为这一笔的计划价位。
        backfill: dict[int, tuple[float, str]] = {}
        level_backfill: dict[int, tuple[float | None, float | None]] = {}
        fills_backfill: dict[int, list[dict[str, Any]]] = {}
        written = 0
        for position_id, deals in groups.items():
            existing = self.store.journal_get(position_id, login)
            if existing:
                # 已经完整记录过；如果之后补上了截图，把 has_shot 补回来
                if not int(existing.get("has_shot") or 0) and self.shot_path(
                    login, position_id
                ).is_file():
                    self.store.journal_set_shot(position_id, login)
                # 老记录没有逐笔成交：趁历史还在补一次，交易图才能画出每一笔
                if not existing.get("fills"):
                    fills = _fills(deals)
                    if fills:
                        fills_backfill[position_id] = fills
                levels = order_levels.get(position_id)
                if levels:
                    # 老记录没有止损/止盈价时补一次，交易图才有计划价位可画
                    if (existing.get("sl") is None and levels[0] is not None) or (
                        existing.get("tp") is None and levels[1] is not None
                    ):
                        level_backfill[position_id] = levels
                    # 老记录没有风险时，用订单止损补一次，让历史交易也能进 R 统计
                    if not existing.get("risk") and levels[0] is not None:
                        risk = self._risk_money(
                            str(existing["symbol"]),
                            str(existing["side"]),
                            float(existing["volume"]),
                            float(existing["entry_price"]),
                            float(levels[0]),
                        )
                        if risk is not None and risk > 0:
                            backfill[position_id] = (risk, "order")
                continue
            entries = [d for d in deals if int(getattr(d, "entry", 0) or 0) == 0]
            exits = [d for d in deals if int(getattr(d, "entry", 0) or 0) in (1, 3)]
            if not entries or not exits:
                continue
            in_volume = sum(float(d.volume) for d in entries)
            out_volume = sum(float(d.volume) for d in exits)
            if out_volume + 1e-9 < in_volume:
                continue  # 还有仓位没平完

            entry_price = _weighted([(float(d.volume), float(d.price)) for d in entries])
            exit_price = _weighted([(float(d.volume), float(d.price)) for d in exits])
            fills = _fills([*entries, *exits])
            open_time = min(int(d.time) for d in entries)
            close_time = max(int(d.time) for d in exits)
            profit = sum(
                float(d.profit)
                + float(d.swap)
                + float(d.commission)
                + float(getattr(d, "fee", 0) or 0)
                for d in deals
            )
            last_exit = max(exits, key=lambda d: int(d.time))
            symbol = str(entries[0].symbol)
            side = "buy" if int(entries[0].type) == 0 else "sell"
            # 太老的 M1 历史多半已经取不到，回填时按上限跳过，避免几百次空请求
            if close_time >= mfe_cutoff:
                mfe, mae = self._excursion(
                    symbol, side, in_volume, entry_price, open_time, close_time
                )
            else:
                mfe, mae = None, None
            order_sl, order_tp = order_levels.get(position_id, (None, None))
            risk = (
                self._risk_money(symbol, side, in_volume, entry_price, order_sl)
                if order_sl is not None
                else None
            )
            self.store.upsert_journal(
                {
                    "login": int(login),
                    "position_id": position_id,
                    "symbol": symbol,
                    "side": side,
                    "volume": in_volume,
                    "entry_price": entry_price,
                    "exit_price": exit_price,
                    "profit": profit,
                    "swap": sum(float(d.swap) for d in deals),
                    "commission": sum(float(d.commission) for d in deals),
                    "open_time": open_time,
                    "close_time": close_time,
                    "duration_sec": max(0, close_time - open_time),
                    "mfe": mfe,
                    "mae": mae,
                    "tag": self.store.journal_tag_for_position(position_id, login),
                    "closed_by": _close_kind(str(getattr(last_exit, "comment", "") or "")),
                    "risk": risk if risk and risk > 0 else None,
                    "risk_source": "order" if risk and risk > 0 else None,
                    "sl": order_sl,
                    "tp": order_tp,
                    "server_offset": server_offset,
                    "fills": fills,
                }
            )
            # 截图可能在日志记录之前就上传了（成交后立刻截图，收盘后才配对完成），
            # 这里按文件补一次标记，前端才知道有图可看
            if self.shot_path(login, position_id).is_file():
                self.store.journal_set_shot(position_id, login)
            written += 1
        if backfill:
            self.store.journal_set_risks(login, backfill)
        if level_backfill:
            self.store.journal_set_levels(login, level_backfill)
        if fills_backfill:
            self.store.journal_set_fills(login, fills_backfill)
        times = [int(d.time) for deals in groups.values() for d in deals]
        self._touch_account_meta(
            login,
            min(times) if times else None,
            max(times) if times else None,
            force=bool(written),
        )
        return written

    def _touch_account_meta(
        self,
        login: int,
        first_trade_at: int | None = None,
        last_trade_at: int | None = None,
        force: bool = False,
    ) -> None:
        """更新账户的同步时间与交易时间范围；写库失败不能影响日志同步。"""
        now = time.monotonic()
        if not force and now - self._last_meta_touch < 60:
            return
        self._last_meta_touch = now
        try:
            self.store.account_meta_touch_sync(login, first_trade_at, last_trade_at)
        except Exception:  # noqa: BLE001 - 元信息只是辅助数据
            pass

    def _order_levels(
        self, login: int
    ) -> dict[int, tuple[float | None, float | None]]:
        """开仓订单历史里的止损/止盈价；两者各取该持仓最早一张带价位的订单。"""
        now = time.monotonic()
        if (
            self._orders_cache is not None
            and self._orders_cache[0] == login
            and now - self._orders_cache[1] < 120
        ):
            return self._orders_cache[2]
        out = self._order_levels_range(
            login,
            datetime.now() - timedelta(days=30),
            datetime.now() + timedelta(days=1),
        )
        self._orders_cache = (login, now, out)
        return out

    def _order_levels_range(
        self, login: int, start: datetime, end: datetime
    ) -> dict[int, tuple[float | None, float | None]]:
        """回填某段历史时，订单记录也要覆盖同一窗口，风险才有来源。"""
        try:
            orders = mt5.history_orders_get(start, end)
        except Exception:  # noqa: BLE001 - 读不到就退回下单意图里的止损
            orders = None
        earliest: dict[int, dict[str, tuple[int, float]]] = {}
        for order in orders or []:
            position_id = int(getattr(order, "position_id", 0) or 0)
            if position_id <= 0:
                continue
            created = int(getattr(order, "time_setup", 0) or 0)
            for key in ("sl", "tp"):
                price = float(getattr(order, key, 0) or 0)
                if price <= 0:
                    continue
                current = earliest.setdefault(position_id, {}).get(key)
                if current is None or created < current[0]:
                    earliest[position_id][key] = (created, price)
        out = {
            ticket: (
                levels.get("sl", (0, None))[1],
                levels.get("tp", (0, None))[1],
            )
            for ticket, levels in earliest.items()
        }
        return out

    def _excursion(
        self,
        symbol: str,
        side: str,
        volume: float,
        entry: float,
        open_time: int,
        close_time: int,
    ) -> tuple[float | None, float | None]:
        """用持仓期间的 M1 高低点折算最大浮盈/浮亏（账户货币）。"""
        try:
            bars = mt5.copy_rates_range(
                symbol,
                mt5.TIMEFRAME_M1,
                datetime.fromtimestamp(open_time - 60),
                datetime.fromtimestamp(close_time + 60),
            )
        except Exception:  # noqa: BLE001
            bars = None
        if bars is None or len(bars) == 0:
            return None, None
        highs = [float(bar["high"]) for bar in bars]
        lows = [float(bar["low"]) for bar in bars]
        base = mt5.ORDER_TYPE_BUY if side == "buy" else mt5.ORDER_TYPE_SELL
        best = max(highs) if side == "buy" else min(lows)
        worst = min(lows) if side == "buy" else max(highs)

        def pnl(price: float) -> float | None:
            try:
                value = mt5.order_calc_profit(base, symbol, volume, entry, price)
            except Exception:  # noqa: BLE001
                return None
            return float(value) if value is not None else None

        return pnl(best), pnl(worst)

    def _review_timezone(self) -> int:
        """复盘时区与复盘页共用一份设置，报表的时段分桶才对得上。"""
        getter = getattr(self.store, "review_setting_get", None)
        value = getter("timezone_offset_min") if getter is not None else None
        if isinstance(value, (int, float)) and -12 * 60 <= int(value) <= 14 * 60:
            return int(value)
        return _local_offset_min()

    # ---------- 统计 ----------

    def stats(
        self,
        days: int = 30,
        login: int = 0,
        server_offset: int | None = None,
        filters: dict | None = None,
        since: int | None = None,
        timezone_offset_min: int | None = None,
        scope: dict | None = None,
        accounts: list[dict] | None = None,
    ) -> dict:
        # journal 里存的是券商服务器时间；窗口边界要按账户自己的偏移加回去
        tz = (
            int(timezone_offset_min)
            if timezone_offset_min is not None
            else self._review_timezone()
        )
        current, logins, meta, offsets = self._scope_context(
            login, server_offset, scope, accounts
        )
        scope_out = {
            "mode": str((scope or {}).get("mode") or "current"),
            "logins": logins,
            "currentLogin": current,
        }
        starts = {
            item: _window_start(days, since, offsets.get(item) or 0, tz)
            for item in logins
        }
        if not logins:
            return self._empty_stats(
                days,
                extra={
                    "scope": scope_out,
                    "accounts": [],
                    "currencyGroups": [],
                    "mixedCurrency": False,
                },
            )

        # 每个账户按自己的窗口取数；单账户时与改造前完全一致
        rows: list[dict] = []
        for item in logins:
            rows.extend(
                self.store.journal_list(
                    limit=5001,
                    since=starts[item],
                    login=item,
                    filters=filters,
                )
            )
        truncated = len(rows) > 5000
        if truncated:
            rows.sort(key=lambda r: int(r["close_time"]), reverse=True)
            rows = rows[:5000]
        rows.sort(key=lambda r: int(r["close_time"]))
        if any(row.get("login") is None for row in rows):
            # 老测试/旧数据可能没有 login 字段；归到当前账户，不影响跨账户口径
            rows = [
                {**row, "login": int(row.get("login") or current)} for row in rows
            ]

        extras = self._scope_extras(rows, logins, meta, offsets, scope_out)
        if not rows:
            return self._empty_stats(days, extra=extras)

        # 初始风险依次取自订单止损、持仓止损记录、下单意图止损；按账户分别推导
        by_login: dict[int, list[dict]] = {}
        for row in rows:
            by_login.setdefault(int(row["login"]), []).append(row)
        risks: dict[tuple[int, int], float] = {}
        risk_sources = {"journal": 0, "order": 0, "position": 0, "intent": 0}
        for item, sub_rows in by_login.items():
            sub_risks, sub_sources = self._risk_detail(sub_rows, item)
            for ticket, risk in sub_risks.items():
                risks[(item, ticket)] = risk
            for key, value in sub_sources.items():
                risk_sources[key] = risk_sources.get(key, 0) + value

        summary, full_curve = self._summarize(rows, truncated)
        r_curve, hit1r = self._r_curve(rows, risks)
        # 「全部」区间时审计日志按一年内扫，够覆盖本地账户的历史
        plans, steps = self._template_events(days if days > 0 else 365)

        entries: dict[tuple[int, int], dict] = {}
        for item in logins:
            for ticket, value in self.store.execution_entry_map(item, starts[item]).items():
                entries[(item, ticket)] = value

        # 时段分桶按行上的偏移换算；账户时区未知的行不硬套当前账户时区
        hour_rows: list[dict] = []
        for row in rows:
            row_login = int(row["login"])
            fallback = offsets.get(row_login)
            if fallback is None:
                fallback = self.store.journal_offset_near(
                    row_login, int(row["close_time"])
                )
            offset_value = _row_offset(row, fallback)
            if offset_value is None:
                continue
            item = dict(row)
            item["_hour"] = (
                f"{datetime.fromtimestamp(int(row['close_time']) - offset_value + tz * 60, timezone.utc).hour:02d}:00"
            )
            hour_rows.append(item)

        currency_of = extras["_currency_of"]
        mixed = extras["mixedCurrency"]
        if mixed:
            # 金额不跨币种相加；币种明细在 currencyGroups 里
            for key in (
                "netPnl",
                "grossProfit",
                "grossLoss",
                "profitFactor",
                "expectancy",
                "avgWin",
                "avgLoss",
                "maxDrawdown",
                "bestTrade",
                "worstTrade",
            ):
                summary[key] = None

        def breakdown(key):
            return self._breakdown(rows, key, risks, currency_of)

        r_stats = _r_summary(r_curve, hit1r, len(rows))
        r_stats["sources"] = risk_sources
        return {
            "days": days,
            "summary": summary,
            "r": r_stats,
            "template": _plan_fidelity(rows, risks, plans, steps),
            "execution": _execution_cross(rows, entries),
            "bySymbol": breakdown(lambda r: r["symbol"]),
            # 与复盘/分析页同口径：平仓时间换算到复盘时区后的整点
            "byHour": self._breakdown(
                hour_rows, lambda r: r["_hour"], risks, currency_of
            ),
            "byTag": breakdown(lambda r: (r.get("tag") or "未标记")),
            "byDuration": breakdown(
                lambda r: _duration_bucket(int(r["duration_sec"]))
            ),
            # 多币种时金额曲线不能相加，改由 currencyGroups 分币种给出
            "curve": [] if mixed else self._downsample(full_curve),
            "rCurve": self._downsample(r_curve),
            **{k: v for k, v in extras.items() if not k.startswith("_")},
        }

    def account_offsets(
        self, scope: dict | None, server_offset: int | None, accounts: list[dict] | None
    ) -> dict[int, int | None]:
        """列表等只读查询复用同一套账户时区回退规则。"""
        _, _, _, offsets = self._scope_context(
            0, server_offset, scope, accounts
        )
        return offsets

    def _scope_context(
        self,
        login: int,
        server_offset: int | None,
        scope: dict | None,
        accounts: list[dict] | None,
    ) -> tuple[int, list[int], dict[int, dict], dict[int, int | None]]:
        """解析本次统计涉及的账户、账户元信息和每个账户的服务器偏移。

        当前账户沿用实时偏移；其他账户回退到最近一次连接时记下的偏移，
        从未记录过的账户返回 None，表示时区未知。
        """
        return scope_context(scope, login, server_offset, accounts)

    def _scope_extras(
        self,
        rows: list[dict],
        logins: list[int],
        meta: dict[int, dict],
        offsets: dict[int, int | None],
        scope_out: dict,
    ) -> dict:
        """账户列表、币种分组与多币种标记。"""
        currency_map = {
            item: self._account_currency(meta, item) for item in logins
        }
        currency_of = lambda row: currency_map.get(int(row["login"]))  # noqa: E731
        groups: dict[str | None, list[dict]] = {}
        for row in rows:
            groups.setdefault(currency_of(row), []).append(row)
        mixed = len(groups) > 1
        by_login: dict[int, list[dict]] = {}
        for row in rows:
            by_login.setdefault(int(row["login"]), []).append(row)

        account_rows = []
        for item in logins:
            sub_rows = by_login.get(item, [])
            info = meta.get(item) or {}
            account_rows.append(
                {
                    "login": item,
                    "label": str(info.get("label") or f"登录号 {item}"),
                    "currency": currency_map.get(item),
                    "removed": info.get("removed_at") is not None,
                    "serverOffset": offsets.get(item),
                    "trades": len(sub_rows),
                    "netPnl": round(sum(float(r["profit"]) for r in sub_rows), 2),
                    "firstCloseTime": min(
                        (int(r["close_time"]) for r in sub_rows), default=None
                    ),
                    "lastCloseTime": max(
                        (int(r["close_time"]) for r in sub_rows), default=None
                    ),
                }
            )

        currency_groups = []
        for currency in sorted(groups, key=lambda item: (item is None, item or "")):
            sub_rows = groups[currency]
            summary, curve = self._summarize(sub_rows)
            currency_groups.append(
                {
                    "key": currency or "unknown",
                    "currency": currency,
                    "accounts": [
                        item for item in logins if currency_map.get(item) == currency
                    ],
                    "summary": summary,
                    "curve": self._downsample(curve),
                }
            )
        return {
            "scope": scope_out,
            "accounts": account_rows,
            "currencyGroups": currency_groups,
            "mixedCurrency": mixed,
            "_currency_of": currency_of if mixed else None,
        }

    @staticmethod
    def _account_currency(meta: dict[int, dict], login: int) -> str | None:
        raw = (meta.get(login) or {}).get("currency")
        text = str(raw or "").strip()
        return text.upper() if text else None

    @staticmethod
    def _summarize(rows: list[dict], truncated: bool = False) -> tuple[dict, list[dict]]:
        """金额与胜率汇总；多币种时调用方按币种分组后分别调用。"""
        profits = [float(r["profit"]) for r in rows]
        wins = [p for p in profits if is_win(p)]
        losses = [p for p in profits if is_loss(p)]
        gross_profit = sum(wins)
        gross_loss = sum(losses)
        net = sum(profits)

        cumulative = 0.0
        peak = 0.0
        max_dd = 0.0
        curve: list[dict] = []
        for row in rows:
            cumulative += float(row["profit"])
            peak = max(peak, cumulative)
            max_dd = max(max_dd, peak - cumulative)
            curve.append(
                {
                    "t": int(row["close_time"]),
                    "pnl": round(float(row["profit"]), 2),
                    "cum": round(cumulative, 2),
                }
            )
        summary = {
            "trades": len(rows),
            "truncated": truncated,
            "wins": len(wins),
            "losses": len(losses),
            "winRate": round(len(wins) / len(rows) * 100, 1) if rows else None,
            "netPnl": round(net, 2),
            "grossProfit": round(gross_profit, 2),
            "grossLoss": round(gross_loss, 2),
            "profitFactor": round(gross_profit / abs(gross_loss), 2) if gross_loss else None,
            "expectancy": round(net / len(rows), 2) if rows else None,
            "avgWin": round(gross_profit / len(wins), 2) if wins else None,
            "avgLoss": round(gross_loss / len(losses), 2) if losses else None,
            "avgDurationSec": int(
                sum(int(r["duration_sec"]) for r in rows) / len(rows)
            )
            if rows
            else 0,
            "maxDrawdown": round(max_dd, 2),
            "bestTrade": round(max(profits), 2) if profits else None,
            "worstTrade": round(min(profits), 2) if profits else None,
        }
        return summary, curve

    @staticmethod
    def _empty_stats(days: int, extra: dict | None = None) -> dict:
        out = {
            "days": days,
            "summary": {
                "trades": 0,
                "truncated": False,
                "wins": 0,
                "losses": 0,
                "winRate": None,
                "netPnl": 0.0,
                "grossProfit": 0.0,
                "grossLoss": 0.0,
                "profitFactor": None,
                "expectancy": None,
                "avgWin": None,
                "avgLoss": None,
                "avgDurationSec": 0,
                "maxDrawdown": 0.0,
                "bestTrade": None,
                "worstTrade": None,
            },
            "r": {
                "trades": 0,
                "coverage": None,
                "avgR": None,
                "totalR": 0.0,
                "bestR": None,
                "worstR": None,
                "maxDrawdownR": 0.0,
                "hit1R": None,
                "sources": {"journal": 0, "order": 0, "position": 0, "intent": 0},
            },
            "template": {
                "planned": 0,
                "reached1R": 0,
                "breakeven": 0,
                "held": 0,
                "breakevenRate": None,
                "heldRate": None,
                "avgR": None,
            },
            "execution": {
                "matched": 0,
                "wins": {"trades": 0, "avgSlippage": None, "avgSpread": None},
                "losses": {"trades": 0, "avgSlippage": None, "avgSpread": None},
            },
            "bySymbol": [],
            "byHour": [],
            "byTag": [],
            "byDuration": [],
            "curve": [],
            "rCurve": [],
        }
        if extra:
            out.update(extra)
        return out

    @staticmethod
    def _downsample(curve: list[dict], limit: int = 300) -> list[dict]:
        if len(curve) <= limit:
            return curve
        step = len(curve) / limit
        return [curve[int(index * step)] for index in range(limit)]

    @staticmethod
    def _r_curve(
        rows: list[dict], risks: dict[tuple[int, int], float]
    ) -> tuple[list[dict], int]:
        cumulative = 0.0
        hit1r = 0
        curve: list[dict] = []
        for row in rows:
            risk = _lookup(risks, row)
            r = _r_multiple(float(row["profit"]), risk)
            if r is None:
                continue
            mfe = row.get("mfe")
            if mfe is not None and float(mfe) + 1e-9 >= float(risk):
                hit1r += 1
            cumulative += r
            curve.append(
                {
                    "t": int(row["close_time"]),
                    "r": round(r, 2),
                    "cum": round(cumulative, 2),
                }
            )
        return curve, hit1r

    def _risks(self, rows: list[dict], login: int) -> dict[int, float]:
        return self._risk_detail(rows, login)[0]

    def _risk_detail(
        self, rows: list[dict], login: int
    ) -> tuple[dict[int, float], dict[str, int]]:
        """每笔交易的初始风险（账户货币）与来源。

        优先级：已落库的订单止损 → 持仓期记录的止损 → 下单意图里的止损。
        算出来的风险会写回 journal，下次统计直接复用。
        """
        out: dict[int, float] = {}
        sources = {"journal": 0, "order": 0, "position": 0, "intent": 0}
        missing: list[dict] = []
        for row in rows:
            ticket = int(row["position_id"])
            stored = row.get("risk")
            if stored is not None and float(stored) > 0:
                out[ticket] = float(stored)
                source = str(row.get("risk_source") or "journal")
                sources[source] = sources.get(source, 0) + 1
            else:
                missing.append(row)
        if not missing:
            return out, sources

        tickets = [int(row["position_id"]) for row in missing]
        tracked = self.store.position_risk_map(login, tickets)
        pending: list[dict] = []
        persist: dict[int, tuple[float, str]] = {}
        for row in missing:
            ticket = int(row["position_id"])
            item = tracked.get(ticket)
            if item is not None and float(item["risk"]) > 0:
                out[ticket] = float(item["risk"])
                source = str(item.get("source") or "position")
                sources[source] = sources.get(source, 0) + 1
                persist[ticket] = (float(item["risk"]), source)
            else:
                pending.append(row)
        if pending:
            sls = self.store.intent_sl_map(
                login, [int(row["position_id"]) for row in pending]
            )
            for row in pending:
                ticket = int(row["position_id"])
                sl = sls.get(ticket)
                if sl is None:
                    continue
                risk = self._risk_money(
                    str(row["symbol"]),
                    str(row["side"]),
                    float(row["volume"]),
                    float(row["entry_price"]),
                    float(sl),
                )
                if risk is not None and risk > 0:
                    out[ticket] = risk
                    sources["intent"] += 1
                    persist[ticket] = (risk, "intent")
        if persist:
            self.store.journal_set_risks(login, persist)
        return out, sources

    def ensure_risks(self, rows: list[dict], login: int) -> dict[int, float]:
        """补齐传入行的 risk，供复盘/评分复用同一套风险推导。"""
        risks, _ = self._risk_detail(rows, login)
        for row in rows:
            if not row.get("risk"):
                risk = risks.get(int(row["position_id"]))
                if risk is not None and risk > 0:
                    row["risk"] = risk
                    row["risk_source"] = row.get("risk_source") or "derived"
        return risks

    def _risk_money(
        self, symbol: str, side: str, volume: float, entry: float, sl: float
    ) -> float | None:
        if entry <= 0 or sl <= 0 or volume <= 0:
            return None
        key = (symbol, side, round(abs(entry - sl), 10), round(volume, 4))
        if key in self._risk_cache:
            return self._risk_cache[key]
        base = mt5.ORDER_TYPE_BUY if side == "buy" else mt5.ORDER_TYPE_SELL
        try:
            value = mt5.order_calc_profit(base, symbol, volume, entry, sl)
        except Exception:  # noqa: BLE001 - 终端不可用时按没有风险处理
            value = None
        risk = None
        if value is not None and math.isfinite(float(value)):
            risk = abs(float(value))
        if len(self._risk_cache) > 4000:
            self._risk_cache.clear()
        self._risk_cache[key] = risk
        return risk

    def _template_events(
        self, days: int
    ) -> tuple[dict[int, dict], dict[int, list[dict]]]:
        """从审计 JSONL 里取模板设计划 / 执行阶段的事件，按 ticket 归并。"""
        now = time.monotonic()
        if (
            self._plan_cache is not None
            and self._plan_cache[0] == days
            and now - self._plan_cache[1] < 30
        ):
            return self._plan_cache[2], self._plan_cache[3]
        plans: dict[int, dict] = {}
        steps: dict[int, list[dict]] = {}
        audit_dir = self.store.base_dir / "audit"
        today = datetime.now(timezone.utc).date()
        for offset in range(max(1, days) + 1):
            path = audit_dir / f"{today - timedelta(days=offset)}.jsonl"
            try:
                lines = path.read_text(encoding="utf-8").splitlines()
            except OSError:
                continue
            for line in lines:
                if "position.template_" not in line:
                    continue
                try:
                    record = json.loads(line)
                except json.JSONDecodeError:
                    continue
                payload = record.get("payload")
                if not isinstance(payload, dict):
                    continue
                try:
                    ticket = int(payload.get("ticket") or 0)
                except (TypeError, ValueError):
                    continue
                if ticket <= 0:
                    continue
                kind = str(record.get("kind") or "")
                if kind == "position.template_plan.set":
                    plans[ticket] = payload
                elif kind == "position.template_step":
                    steps.setdefault(ticket, []).append(payload)
        self._plan_cache = (days, now, plans, steps)
        return plans, steps

    @staticmethod
    def _breakdown(
        rows: list[dict],
        key,
        risks: dict[tuple[int, int], float] | None = None,
        currency_of=None,
    ) -> list[dict]:
        buckets: dict[tuple, dict] = {}
        for row in rows:
            label = str(key(row))
            currency = currency_of(row) if currency_of is not None else None
            bucket_key = (currency, label) if currency_of is not None else label
            profit = float(row["profit"])
            item = buckets.setdefault(
                bucket_key,
                {
                    "key": label,
                    "trades": 0,
                    "wins": 0,
                    "pnl": 0.0,
                    "rSum": 0.0,
                    "rN": 0,
                    **({"currency": currency} if currency_of is not None else {}),
                },
            )
            item["trades"] += 1
            item["pnl"] += profit
            if is_win(profit):
                item["wins"] += 1
            if risks:
                r = _r_multiple(profit, _lookup(risks, row))
                if r is not None:
                    item["rSum"] += r
                    item["rN"] += 1
        out = []
        for item in buckets.values():
            trades = item["trades"]
            out.append(
                {
                    "key": item["key"],
                    "trades": trades,
                    "wins": item["wins"],
                    "pnl": round(item["pnl"], 2),
                    "winRate": round(item["wins"] / trades * 100, 1),
                    "expectancy": round(item["pnl"] / trades, 2),
                    "avgR": round(item["rSum"] / item["rN"], 2) if item["rN"] else None,
                    **(
                        {"currency": item["currency"]}
                        if "currency" in item
                        else {}
                    ),
                }
            )
        out.sort(key=lambda item: item["pnl"], reverse=True)
        return out

    # ---------- 截图 ----------

    def save_shot(
        self, login: int, position_id: int, data: str, meta: Any = None
    ) -> dict:
        raw = data.split(",", 1)[-1]
        try:
            blob = base64.b64decode(raw, validate=True)
        except Exception as exc:  # noqa: BLE001
            raise ValueError(f"截图解码失败: {exc}") from exc
        if len(blob) > 3 * 1024 * 1024:
            raise ValueError("截图超过 3MB")
        if not blob.startswith(b"\xff\xd8"):
            raise ValueError("只接受 JPEG 截图")
        folder = self.shots_dir / str(int(login or 0))
        folder.mkdir(parents=True, exist_ok=True)
        path = folder / f"{int(position_id)}.jpg"
        path.write_bytes(blob)

        cleaned = _clean_shot_meta(meta)
        sidecar = path.with_suffix(".json")
        try:
            if cleaned:
                sidecar.write_text(json.dumps(cleaned, ensure_ascii=False), encoding="utf-8")
            elif sidecar.is_file():
                # 新截图没有坐标时别留下上一张的旧锚点
                sidecar.unlink()
        except OSError:
            cleaned = None

        self.store.journal_set_shot(int(position_id), login)
        return {
            "positionId": int(position_id),
            "login": int(login or 0),
            "bytes": len(blob),
            "url": f"/shots/{int(login or 0)}/{path.name}",
            "annotated": bool(cleaned),
        }

    def shot_path(self, login: int, position_id: int) -> Path:
        """截图文件位置；按账户找不到时回退到旧版平铺目录。"""
        current = self.shots_dir / str(int(login or 0)) / f"{int(position_id)}.jpg"
        if current.is_file():
            return current
        legacy = self.shots_dir / f"{int(position_id)}.jpg"
        return legacy if legacy.is_file() else current
