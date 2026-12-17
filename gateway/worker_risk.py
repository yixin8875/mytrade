from __future__ import annotations

from worker_base import *  # noqa: F401,F403
from worker_base import _num  # noqa: F401

# MT5 deal.type：2..6 是入金/出金/赠金/修正等账户资金流，7..11 是独立佣金类成本
EXTERNAL_FLOW_TYPES = frozenset({2, 3, 4, 5, 6})
COMMISSION_DEAL_TYPES = frozenset({7, 8, 9, 10, 11})
DAY_BASELINE_KEY = "risk.dayBaseline"
DAY_HALT_KEY = "risk.dailyHalt"
DAY_LOSS_KEY = "risk.dayHadLoss"
SIZE_THROTTLE_KEY = "risk.sizeThrottle"
DAY_SECONDS = 86400


def _deal_net(deal: Any) -> float:
    """一笔成交对已实现盈亏的净贡献。"""
    return (
        float(getattr(deal, "profit", 0) or 0)
        + float(getattr(deal, "swap", 0) or 0)
        + float(getattr(deal, "commission", 0) or 0)
        + float(getattr(deal, "fee", 0) or 0)
    )


def _is_naked_exposure(item: Any) -> bool:
    """持仓/挂单快照是否缺少有效止损；简化测试夹具不带品种/手数时不参与巡检。"""
    if not isinstance(item, dict):
        return False
    if not item.get("symbol") or item.get("side") not in ("buy", "sell"):
        return False
    try:
        volume = float(item.get("volume") or 0)
    except (TypeError, ValueError):
        return False
    if volume <= 0:
        return False
    try:
        return float(item.get("sl") or 0) <= 0
    except (TypeError, ValueError):
        return True


class WorkerRisk:
    def _require_account(self) -> dict:
        if not self._connected or self._account is None:
            raise GatewayError("DISCONNECTED", "MT5 终端未连接")
        return self._account

    def _auto_trading_on(self) -> bool:
        info = mt5.terminal_info()
        return bool(info and info.trade_allowed)

    def _set_trade_mode(self, p: dict) -> dict:
        mode = str(p.get("mode") or "")
        if mode not in ("readonly", "demo", "live"):
            raise GatewayError("BAD_MODE", "未知交易模式")
        account = self._require_account()
        if mode != "readonly" and not self._auto_trading_on():
            raise GatewayError("TRADE_DISABLED", "请在 MT5 工具栏打开 Algo Trading（自动交易）")
        if mode == "live":
            if not self.cfg.allow_live:
                raise GatewayError("LIVE_DISABLED", "实盘交易未在 gateway/config.json 中开启")
            if account["accountType"] != "real":
                raise GatewayError("NOT_REAL", "当前账户不是实盘账户")
        if mode == "demo" and account["accountType"] == "real":
            raise GatewayError("REAL_ACCOUNT", "当前是实盘账户，模拟模式已被阻止")
        if mode != "readonly" and not account["tradeAllowed"]:
            raise GatewayError("TRADE_DISABLED", "请在 MT5 中开启 Algo Trading")
        self._trade_mode = mode
        self.store.audit("trade.mode", {"mode": mode, "login": account["login"]})
        self._emit("gateway", self.health())
        return self.health()

    def _guard_trade(self) -> dict:
        account = self._require_account()
        # 当日亏损熔断属于保护性平仓：不受只读/模拟模式限制，只要求账户允许交易
        if getattr(self, "_risk_flatten_bypass", False):
            if not account["tradeAllowed"]:
                raise GatewayError("TRADE_DISABLED", "MT5 账户未允许交易")
            return account
        if self._trade_mode == "readonly":
            raise GatewayError("READ_ONLY", "交易未开启：实盘账户请先在顶部确认开启实盘交易")
        if not self._auto_trading_on():
            raise GatewayError("TRADE_DISABLED", "请在 MT5 工具栏打开 Algo Trading（自动交易）")
        if not account["tradeAllowed"]:
            raise GatewayError("TRADE_DISABLED", "MT5 账户未允许交易")
        if self._trade_mode == "demo" and account["accountType"] == "real":
            raise GatewayError("REAL_ACCOUNT", "实盘账户不允许模拟模式下单")
        if self._trade_mode == "live" and account["accountType"] != "real":
            raise GatewayError("NOT_REAL", "非实盘账户不允许实盘模式下单")
        return account

    def _guard_protective(self) -> dict:
        """保护性操作守卫：只读模式下仍允许平仓、撤单、收紧止损等降低风险的动作。"""
        account = self._require_account()
        if getattr(self, "_risk_flatten_bypass", False):
            if not account["tradeAllowed"]:
                raise GatewayError("TRADE_DISABLED", "MT5 账户未允许交易")
            return account
        if self._trade_mode == "readonly":
            if not self._auto_trading_on():
                raise GatewayError(
                    "TRADE_DISABLED", "请在 MT5 工具栏打开 Algo Trading（自动交易）"
                )
            if not account["tradeAllowed"]:
                raise GatewayError("TRADE_DISABLED", "MT5 账户未允许交易")
            return account
        return self._guard_trade()

    def _daily_halt_state(self, day_start: int, login: int) -> dict | None:
        """当日熔断停机记录；按 login 持久化，跨服务器日自动失效。"""
        local = getattr(self, "_daily_halt_memory", None)
        if (
            isinstance(local, dict)
            and int(local.get("login") or 0) == int(login)
            and int(local.get("dayStart") or 0) == int(day_start)
        ):
            return local
        if not login:
            return None
        try:
            cached = self.store.get_state(DAY_HALT_KEY, login)
        except Exception:  # noqa: BLE001 - 状态读取失败不能影响风控
            cached = None
        if isinstance(cached, dict) and int(cached.get("dayStart") or 0) == int(day_start):
            return cached
        return None

    def _day_had_loss(self, day_start: int, login: int) -> bool:
        """当日是否曾出现亏损（按 login + 服务器日持久化，次日自动失效）。"""
        if not login or not day_start:
            return False
        local = getattr(self, "_day_loss_memory", None)
        if (
            isinstance(local, dict)
            and int(local.get("login") or 0) == int(login)
            and int(local.get("dayStart") or 0) == int(day_start)
        ):
            return True
        try:
            cached = self.store.get_state(DAY_LOSS_KEY, login)
        except Exception:  # noqa: BLE001 - 状态读取失败按未记录处理
            cached = None
        if not isinstance(cached, dict):
            return False
        try:
            return int(cached.get("dayStart") or 0) == int(day_start)
        except (TypeError, ValueError):
            return False

    def _mark_day_had_loss(self, day_start: int, login: int, daily_loss: float) -> None:
        if not login or not day_start or daily_loss <= 0:
            return
        if self._day_had_loss(day_start, login):
            return
        record = {
            "dayStart": int(day_start),
            "at": int(time.time()),
            "maxLoss": round(float(daily_loss), 2),
        }
        try:
            self.store.set_state(DAY_LOSS_KEY, record, login)
        except Exception:  # noqa: BLE001 - 内存兜底仍能维持当日锁定
            pass
        self._day_loss_memory = {**record, "login": int(login)}
        try:
            self.store.audit("risk.day_had_loss", record)
        except Exception:  # noqa: BLE001
            pass

    def _size_cut_config(self, limits: dict | None = None) -> tuple[float, int, str]:
        """亏损降档配置：缺省字段视为关闭，存在但非法时返回错误（由调用方 fail-closed）。"""
        src = self._limits if limits is None else limits
        has_factor = "size_cut_factor" in src and src.get("size_cut_factor") is not None
        has_days = "size_cut_days" in src and src.get("size_cut_days") is not None
        factor = 1.0
        days = 0
        if not has_factor and not has_days:
            return factor, days, ""
        if has_factor:
            try:
                factor = float(src.get("size_cut_factor"))
            except (TypeError, ValueError):
                return 1.0, 0, "亏损降档系数无效"
            if not (math.isfinite(factor) and 0.1 <= factor <= 1.0):
                return 1.0, 0, "亏损降档系数必须在 0.1 到 1 之间"
        if has_days:
            raw_days = src.get("size_cut_days")
            if isinstance(raw_days, bool):
                return 1.0, 0, "亏损降档天数无效"
            try:
                numeric_days = float(raw_days)
            except (TypeError, ValueError):
                return 1.0, 0, "亏损降档天数无效"
            if not math.isfinite(numeric_days) or numeric_days != int(numeric_days):
                return 1.0, 0, "亏损降档天数无效"
            days = int(numeric_days)
            if not 0 <= days <= 30:
                return 1.0, 0, "亏损降档天数必须在 0 到 30 之间"
        return factor, days, ""

    @staticmethod
    def _valid_size_throttle_record(record: object) -> dict | None:
        """解析持久化的降档窗口；字段缺失/非法返回 None，由调用方按不可用处理。"""
        if not isinstance(record, dict):
            return None
        try:
            factor = float(record.get("factor"))
            start = int(record.get("startDayStart"))
            until = int(record.get("untilDayStart"))
        except (TypeError, ValueError):
            return None
        if not (math.isfinite(factor) and 0.0 < factor < 1.0):
            return None
        if (
            start <= 0
            or until <= start
            or start % DAY_SECONDS
            or until % DAY_SECONDS
        ):
            return None
        return {
            **record,
            "factor": factor,
            "startDayStart": start,
            "untilDayStart": until,
        }

    def _clear_size_throttle(self, login: int, record: dict) -> None:
        self._size_throttle_memory = {"login": int(login), "record": None}
        try:
            self.store.set_state(SIZE_THROTTLE_KEY, None, login)
        except Exception:  # noqa: BLE001
            pass
        try:
            self.store.audit(
                "risk.size_cut_expired",
                {
                    "untilDayStart": int(record.get("untilDayStart") or 0),
                    "factor": record.get("factor"),
                },
            )
        except Exception:  # noqa: BLE001
            pass

    def _size_throttle_info(self, day_start: int, login: int) -> dict:
        """返回当前账户的亏损降档窗口状态：inactive / pending / active / invalid。"""
        inactive = {
            "state": "inactive",
            "factor": 1.0,
            "startDayStart": 0,
            "untilDayStart": 0,
            "reason": "",
            "record": None,
        }
        if not day_start:
            return {**inactive, "state": "invalid", "error": "服务器日无效"}
        memory = getattr(self, "_size_throttle_memory", None)
        record: Any = None
        if (
            isinstance(memory, dict)
            and int(memory.get("login") or 0) == int(login)
            and "record" in memory
        ):
            record = memory.get("record")
        elif login:
            try:
                record = self.store.get_state(SIZE_THROTTLE_KEY, login)
            except Exception as exc:  # noqa: BLE001
                return {
                    **inactive,
                    "state": "invalid",
                    "error": f"读取亏损降档状态失败：{exc}",
                }
        else:
            return inactive
        if record is None:
            return inactive
        valid = self._valid_size_throttle_record(record)
        if valid is None:
            return {**inactive, "state": "invalid", "error": "亏损降档状态无效"}
        if int(valid["untilDayStart"]) <= int(day_start):
            self._clear_size_throttle(login, valid)
            return inactive
        state = "pending" if int(day_start) < int(valid["startDayStart"]) else "active"
        return {
            "state": state,
            "factor": float(valid["factor"]),
            "startDayStart": int(valid["startDayStart"]),
            "untilDayStart": int(valid["untilDayStart"]),
            "reason": str(valid.get("reason") or ""),
            "record": valid,
        }

    def _maybe_schedule_size_throttle(
        self,
        day_start: int,
        login: int,
        daily_loss: float,
        limit: float,
        flatten_limit: float,
        data_ok: bool,
        daily_halt: dict | None,
    ) -> None:
        """触及日亏上限/熔断线时落盘降档窗口，次日开始执行；重复触发只延窗不叠乘。"""
        if not (data_ok and login and day_start):
            return
        factor, days, cfg_error = self._size_cut_config()
        if cfg_error or factor >= 1.0 or days <= 0:
            return
        hit_limit = limit > 0 and daily_loss >= limit
        hit_flatten = flatten_limit > 0 and daily_loss >= flatten_limit
        if not (hit_limit or hit_flatten or daily_halt is not None):
            return
        info = self._size_throttle_info(day_start, login)
        if info["state"] == "invalid":
            return
        new_start = int(day_start) + DAY_SECONDS
        new_until = new_start + days * DAY_SECONDS
        existing = info.get("record") if info["state"] in ("active", "pending") else None
        if existing is not None:
            ex_start = int(existing["startDayStart"])
            ex_until = int(existing["untilDayStart"])
            ex_factor = float(existing["factor"])
            start = min(ex_start, new_start)
            until = max(ex_until, new_until)
            applied_factor = min(ex_factor, factor)
            if start == ex_start and until == ex_until and applied_factor >= ex_factor - 1e-9:
                return
        else:
            start = new_start
            until = new_until
            applied_factor = factor
        reason = (
            "daily_flatten"
            if daily_halt is not None or (hit_flatten and not hit_limit)
            else "daily_loss"
        )
        record = {
            "factor": round(float(applied_factor), 6),
            "startDayStart": int(start),
            "untilDayStart": int(until),
            "days": int(days),
            "reason": reason,
            "triggerDayStart": int(day_start),
            "triggerDailyLoss": round(float(daily_loss), 2),
            "at": int(time.time()),
        }
        try:
            self.store.set_state(SIZE_THROTTLE_KEY, record, login)
        except Exception:  # noqa: BLE001 - 内存兜底仍能阻止降档窗口丢失
            pass
        self._size_throttle_memory = {"login": int(login), "record": record}
        try:
            self.store.audit("risk.size_cut_triggered", record)
        except Exception:  # noqa: BLE001
            pass

    def _effective_risk_limits(self) -> dict:
        """当前账户实际生效的单笔上限（降档中会按系数缩小）；状态异常时拒绝放行。"""
        limits = dict(self._limits)
        factor, _days, cfg_error = self._size_cut_config(limits)
        if cfg_error:
            raise GatewayError("RISK_UNAVAILABLE", f"风控数据不可用：{cfg_error}")
        info = self._size_throttle_info(self._day_start(), self._login())
        if info["state"] == "invalid":
            raise GatewayError("RISK_UNAVAILABLE", "风控数据不可用：亏损降档状态异常")
        if info["state"] == "active":
            applied = float(info["factor"])
            if factor < 1.0:
                applied = min(applied, factor)
            if not (math.isfinite(applied) and 0.0 < applied < 1.0):
                raise GatewayError("RISK_UNAVAILABLE", "风控数据不可用：亏损降档系数异常")
            limits["max_lot"] = float(limits.get("max_lot") or 0.0) * applied
            limits["max_risk_pct"] = float(limits.get("max_risk_pct") or 0.0) * applied
        return limits

    def _compute_risk(self) -> dict:
        """当日盈亏、开仓次数、连亏、冷却和停机状态，全部按券商服务器时间算。"""
        account = self._account or {}
        limits = self._limits
        day_start = self._day_start()
        login = self._login()
        daily_halt = self._daily_halt_state(day_start, login)

        history_ok = True
        raw: Any = ()
        deals: list[Any] = []
        try:
            raw = mt5.history_deals_get(
                datetime.now() - timedelta(days=3), datetime.now() + timedelta(days=2)
            ) or ()
            deals = [d for d in raw if int(getattr(d, "time", 0)) >= day_start]
        except Exception:  # noqa: BLE001 - 读不到不能当成「今日没亏」，交给闸门兜底
            history_ok = False
            raw = ()
            deals = []

        # 0/1 是买卖成交；7..11 是独立佣金/隔夜费，计入已实现成本但不计入开仓次数
        trades = [d for d in deals if int(getattr(d, "type", 2)) < 2]
        costs = [d for d in deals if int(getattr(d, "type", 2)) in COMMISSION_DEAL_TYPES]
        flows = [d for d in deals if int(getattr(d, "type", 2)) in EXTERNAL_FLOW_TYPES]
        realized = sum(_deal_net(d) for d in trades) + sum(_deal_net(d) for d in costs)
        external_flow = sum(float(getattr(d, "profit", 0) or 0) for d in flows)
        floating = sum(
            float(p.get("profit") or 0) + float(p.get("swap") or 0) for p in self._positions
        )
        day_pnl = realized + floating

        balance = float(account.get("balance") or 0)
        day_start_balance, baseline_source = self._resolve_day_baseline(
            day_start, login, balance, realized, external_flow, history_ok
        )
        mode = str(limits.get("daily_loss_mode") or "percent").strip().lower()
        if mode == "amount":
            amount = float(limits.get("daily_loss_amount") or 0.0)
            limit = max(0.0, amount) if amount > 0 else 0.0
            baseline_bad = False
        else:
            pct = float(limits.get("daily_loss_pct") or 0.0)
            baseline_bad = not (
                math.isfinite(day_start_balance) and day_start_balance > 0
            )
            limit = (
                max(0.0, day_start_balance * pct / 100.0)
                if pct > 0 and not baseline_bad
                else 0.0
            )
        flatten_pct = float(limits.get("daily_flatten_pct") or 0.0)
        flatten_limit = (
            limit * flatten_pct / 100.0 if limit > 0 and flatten_pct > 0 else 0.0
        )
        daily_loss = max(0.0, -day_pnl)
        remaining = max(0.0, limit - daily_loss) if limit > 0 else 0.0
        if daily_loss > 0:
            self._mark_day_had_loss(day_start, login, daily_loss)
        day_had_loss = daily_loss > 0 or self._day_had_loss(day_start, login)
        data_ok = history_ok and not baseline_bad
        self._maybe_schedule_size_throttle(
            day_start, login, daily_loss, limit, flatten_limit, data_ok, daily_halt
        )
        cut_factor_cfg, _cut_days_cfg, cut_cfg_error = self._size_cut_config(limits)
        throttle = self._size_throttle_info(day_start, login)
        throttle_bad = bool(cut_cfg_error) or throttle["state"] == "invalid"
        throttle_error = cut_cfg_error or str(throttle.get("error") or "亏损降档状态异常")
        throttle_state = "inactive" if throttle_bad else throttle["state"]
        record_factor = float(throttle.get("factor") or 1.0)
        applied_factor = 1.0
        if throttle_state == "active":
            applied_factor = record_factor
            if cut_factor_cfg < 1.0:
                applied_factor = min(applied_factor, cut_factor_cfg)
        raw_max_lot = float(limits.get("max_lot") or 0.0)
        raw_max_risk_pct = float(limits.get("max_risk_pct") or 0.0)
        effective_max_lot = raw_max_lot * applied_factor
        effective_max_risk_pct = raw_max_risk_pct * applied_factor
        cut_factor_display = (
            applied_factor
            if throttle_state == "active"
            else record_factor
            if throttle_state == "pending"
            else 1.0
        )
        naked_positions = sum(
            1 for item in self._positions or [] if _is_naked_exposure(item)
        )
        naked_orders = sum(
            1 for item in self._orders or [] if _is_naked_exposure(item)
        )

        entries = [d for d in trades if int(getattr(d, "entry", 0)) == 0]

        # 按持仓聚合平仓成交：分批止盈 / 剩余保本会产生多张成交，逐笔判亏
        # 会把「先止盈后保本小亏」的盈利单误判成亏损；未平完的持仓不算一笔。
        groups: dict[object, dict] = {}
        for index, deal in enumerate(raw):
            kind = int(getattr(deal, "type", 2))
            if kind in EXTERNAL_FLOW_TYPES:
                continue
            position_id = int(getattr(deal, "position_id", 0) or 0)
            item = groups.setdefault(
                position_id or f"deal-{index}",
                {
                    "positionId": position_id,
                    "net": 0.0,
                    "volumeIn": 0.0,
                    "volumeOut": 0.0,
                    "exits": 0,
                    "closeAt": 0,
                },
            )
            item["net"] += _deal_net(deal)
            if kind < 2:
                entry_kind = int(getattr(deal, "entry", 0) or 0)
                volume = float(getattr(deal, "volume", 0) or 0)
                if entry_kind == 0:
                    item["volumeIn"] += volume
                elif entry_kind in (1, 3):
                    item["volumeOut"] += volume
                    item["exits"] += 1
                    item["closeAt"] = max(
                        item["closeAt"], int(getattr(deal, "time", 0) or 0)
                    )
        closed = [
            item
            for item in groups.values()
            if item["exits"]
            and item["volumeOut"] + 1e-9 >= item["volumeIn"]
            and item["closeAt"] >= day_start
        ]
        closed.sort(key=lambda item: item["closeAt"])

        # 小额亏损只算保本：不累计连亏，也不把已有连亏清零。
        ignore_under = float(limits.get("ignore_loss_under") or 0)
        consecutive = 0
        last_loss_at = 0
        for item in reversed(closed):
            net = float(item["net"])
            if net >= 0:
                break
            if ignore_under > 0 and -net < ignore_under:
                continue
            consecutive += 1
            if not last_loss_at:
                last_loss_at = int(item["closeAt"])

        cooldown_until = 0
        if (
            limits["max_consecutive_losses"]
            and consecutive >= limits["max_consecutive_losses"]
            and last_loss_at
        ):
            cooldown_until = last_loss_at + int(limits["cooldown_minutes"] * 60)
        now = self._server_now()
        cooldown_remaining = max(0, cooldown_until - now) if cooldown_until else 0

        halted = bool(self._halted)
        block_reason = ""
        block_code = ""
        if halted:
            block_code = "halted"
            block_reason = "已停机：" + str((self._halted or {}).get("reason") or "手动停止")
        elif daily_halt is not None:
            block_code = "daily_loss"
            block_reason = (
                f"今日亏损已达熔断线 {flatten_limit:.2f}，已自动全平并停止交易至次日"
            )
        elif not history_ok:
            block_code = "data_unavailable"
            block_reason = "风控数据不可用：无法读取当日成交，已暂停开仓"
        elif baseline_bad:
            block_code = "data_unavailable"
            block_reason = "风控数据不可用：日初余额无效，已暂停开仓"
        elif throttle_bad:
            block_code = "data_unavailable"
            block_reason = f"风控数据不可用：{throttle_error}，已暂停开仓"
        elif limit > 0 and daily_loss >= limit:
            block_code = "daily_loss"
            block_reason = f"今日亏损 {daily_loss:.2f} 已达上限 {limit:.2f}"
        elif naked_positions or naked_orders:
            parts = []
            if naked_positions:
                parts.append(f"持仓 {naked_positions} 个")
            if naked_orders:
                parts.append(f"挂单 {naked_orders} 个")
            block_code = "naked_stop"
            block_reason = f"存在未设置止损的{'、'.join(parts)}，已禁止开新仓"
        elif cooldown_remaining > 0:
            block_code = "cooldown"
            block_reason = (
                f"连续亏损 {consecutive} 次，冷却 {max(1, cooldown_remaining // 60)} 分钟"
            )
        elif limits["max_trades_per_day"] and len(entries) >= limits["max_trades_per_day"]:
            block_code = "max_trades"
            block_reason = f"今日开仓 {len(entries)} 次已达上限 {limits['max_trades_per_day']}"

        return {
            "dayStartBalance": round(day_start_balance, 2),
            "dayPnl": round(day_pnl, 2),
            "dailyLoss": round(daily_loss, 2),
            "dailyLossLimit": round(limit, 2),
            "dailyFlattenLimit": round(flatten_limit, 2),
            "dailyHalt": daily_halt is not None,
            "dayHadLoss": day_had_loss,
            "sizeCutActive": throttle_state == "active",
            "sizeCutPending": throttle_state == "pending",
            "sizeCutFactor": round(cut_factor_display, 6),
            "sizeCutStart": int(throttle.get("startDayStart") or 0)
            if throttle_state in ("active", "pending")
            else 0,
            "sizeCutUntil": int(throttle.get("untilDayStart") or 0)
            if throttle_state in ("active", "pending")
            else 0,
            "sizeCutReason": str(throttle.get("reason") or "")
            if throttle_state in ("active", "pending")
            else "",
            "effectiveMaxLot": round(effective_max_lot, 8),
            "effectiveMaxRiskPct": round(effective_max_risk_pct, 8),
            "nakedPositions": naked_positions,
            "nakedOrders": naked_orders,
            "remaining": round(remaining, 2),
            "externalFlow": round(external_flow, 2),
            "baselineSource": baseline_source,
            "dataOk": data_ok,
            "serverDayStart": int(day_start),
            "tradesToday": len(entries),
            "maxTrades": int(limits["max_trades_per_day"] or 0),
            "consecutiveLosses": consecutive,
            "maxConsecutiveLosses": int(limits["max_consecutive_losses"] or 0),
            "cooldownUntil": cooldown_until,
            "cooldownRemainingSec": cooldown_remaining,
            "halted": halted,
            "haltReason": str((self._halted or {}).get("reason") or ""),
            "canTrade": not block_reason,
            "blockReason": block_reason,
            "blockCode": block_code,
        }

    def _resolve_day_baseline(
        self,
        day_start: int,
        login: int,
        balance: float,
        realized: float,
        external_flow: float,
        history_ok: bool,
    ) -> tuple[float, str]:
        """返回当日起始余额与来源。

        当天第一次算出来就落库，之后余额再变（成交、入出金）也不重算，
        避免基准随账户余额漂移。历史读不到时无法反推，来源记为 none。
        """
        if login:
            try:
                cached = self.store.get_state(DAY_BASELINE_KEY, login)
            except Exception:  # noqa: BLE001 - 状态读取失败不能影响风控
                cached = None
            if isinstance(cached, dict) and int(cached.get("dayStart") or 0) == int(day_start):
                try:
                    value = float(cached["balance"])
                except (KeyError, TypeError, ValueError):
                    value = 0.0
                if math.isfinite(value) and value > 0:
                    return value, str(cached.get("source") or "recorded")
        if not history_ok or not login:
            return balance, "none"
        if not (math.isfinite(balance) and balance > 0):
            return balance, "none"
        # 反推：当前余额 = 日初余额 + 净入出金 + 当日已实现，所以日初余额要扣掉后两项
        inferred = balance - realized - external_flow
        if not (math.isfinite(inferred) and inferred > 0):
            return balance, "none"
        record = {
            "dayStart": int(day_start),
            "balance": round(inferred, 2),
            "source": "inferred",
            "at": int(time.time()),
        }
        try:
            self.store.set_state(DAY_BASELINE_KEY, record, login)
            self.store.audit("risk.baseline", record)
        except Exception:  # noqa: BLE001 - 落库失败只影响基准稳定性
            pass
        return inferred, "inferred"

    def _risk_unavailable(self, reason: str) -> dict:
        """风控算不出来时的兜底状态：字段照常给，但禁止开仓。"""
        limits = self._limits
        return {
            "dayStartBalance": 0.0,
            "dayPnl": 0.0,
            "dailyLoss": 0.0,
            "dailyLossLimit": 0.0,
            "dailyFlattenLimit": 0.0,
            "dailyHalt": False,
            "dayHadLoss": False,
            "sizeCutActive": False,
            "sizeCutPending": False,
            "sizeCutFactor": 1.0,
            "sizeCutStart": 0,
            "sizeCutUntil": 0,
            "sizeCutReason": "",
            "effectiveMaxLot": float(limits.get("max_lot") or 0.0),
            "effectiveMaxRiskPct": float(limits.get("max_risk_pct") or 0.0),
            "nakedPositions": 0,
            "nakedOrders": 0,
            "remaining": 0.0,
            "tradesToday": 0,
            "maxTrades": int(limits["max_trades_per_day"] or 0),
            "consecutiveLosses": 0,
            "maxConsecutiveLosses": int(limits["max_consecutive_losses"] or 0),
            "cooldownUntil": 0,
            "cooldownRemainingSec": 0,
            "halted": bool(self._halted),
            "haltReason": str((self._halted or {}).get("reason") or ""),
            "canTrade": False,
            "blockReason": reason,
            "blockCode": "data_unavailable",
            "externalFlow": 0.0,
            "baselineSource": "none",
            "dataOk": False,
            "serverDayStart": int(self._day_start()),
        }

    def _apply_daily_guard(self, risk: dict) -> dict:
        """触达熔断线时落盘当日停机，并在可交易模式下自动全平（失败每 3 秒重试）。"""
        flatten_limit = float(risk.get("dailyFlattenLimit") or 0)
        if flatten_limit <= 0 or not risk.get("dataOk"):
            return risk
        daily_loss = float(risk.get("dailyLoss") or 0)
        if daily_loss < flatten_limit:
            return risk
        if getattr(self, "_daily_flattening", False):
            return risk
        login = self._login()
        day_start = int(risk.get("serverDayStart") or 0)
        if not login or not day_start:
            return risk
        record = self._daily_halt_state(day_start, login)
        if record is None:
            record = {
                "dayStart": day_start,
                "reason": "daily_flatten",
                "dailyLoss": round(daily_loss, 2),
                "limit": float(risk.get("dailyLossLimit") or 0),
                "flattenLimit": round(flatten_limit, 2),
                "at": int(time.time()),
            }
            try:
                self.store.set_state(DAY_HALT_KEY, record, login)
            except Exception:  # noqa: BLE001 - 内存兜底仍会阻止当日再开仓
                pass
            self._daily_halt_memory = {**record, "login": login}
            try:
                self.store.audit("risk.daily_halt", record)
            except Exception:  # noqa: BLE001
                pass
            risk = self._compute_risk()
        # 只读模式不发任何单：只停机通知，不越权平仓
        if str(self._trade_mode or "").lower() == "readonly":
            return risk
        if getattr(self, "_daily_flatten_done", None) == (login, day_start):
            return risk
        now = time.monotonic()
        if now < float(getattr(self, "_daily_flatten_next", 0.0) or 0.0):
            return risk
        self._daily_flattening = True
        self._risk_flatten_bypass = True
        left = -1
        detail: dict = {}
        try:
            try:
                result = self._flatten({})
                remaining = result.get("remaining") or {}
                left = int(remaining.get("positions") or 0) + int(
                    remaining.get("orders") or 0
                )
                detail = {"remaining": left}
            except Exception as exc:  # noqa: BLE001 - 平仓失败必须下轮重试
                detail = {"error": f"{type(exc).__name__}: {exc}"}
            if left == 0:
                self._daily_flatten_done = (login, day_start)
                self._daily_flatten_next = 0.0
            else:
                self._daily_flatten_next = time.monotonic() + 3.0
            try:
                self.store.audit(
                    "risk.daily_flatten",
                    {
                        "dayStart": day_start,
                        "dailyLoss": round(daily_loss, 2),
                        "flattenLimit": round(flatten_limit, 2),
                        **detail,
                    },
                )
            except Exception:  # noqa: BLE001
                pass
            if left != 0:
                try:
                    self._stability_record(
                        "risk.daily_flatten_failed",
                        "warn",
                        login=login,
                        detail=detail,
                    )
                except Exception:  # noqa: BLE001
                    pass
        finally:
            self._risk_flatten_bypass = False
            self._daily_flattening = False
        return self._compute_risk()

    def _poll_risk(self, force: bool = False) -> dict | None:
        if not self._connected or self._account is None:
            return self._risk
        try:
            risk = self._compute_risk()
        except Exception as exc:  # noqa: BLE001 - 算不出来时必须 fail-closed，不能沿用旧状态
            self._last_error = {"code": -1, "message": f"风控状态计算失败: {exc}"}
            risk = self._risk_unavailable("风控数据不可用：状态计算失败，已暂停开仓")
        risk = self._apply_daily_guard(risk)
        if force or risk != self._risk:
            self._risk = risk
            if risk.get("blockCode") == "data_unavailable":
                self._stability_record(
                    "risk.unavailable",
                    "warn",
                    login=self._login(),
                    detail={"reason": risk.get("blockReason"), "source": "poll"},
                )
            self._emit("risk", risk)
        return risk

    def _risk_block(self) -> str:
        """开新仓前的硬风控检查，返回拦截原因；空串表示可以开仓。"""
        risk = self._risk or self._compute_risk()
        return str(risk.get("blockReason") or "")

    def _default_risk_amount(self) -> float:
        """没有止损时按单笔最大风险估算一档占用（含亏损降档后的有效上限）。"""
        account = self._account or {}
        equity = float(account.get("equity") or 0) or float(account.get("balance") or 0)
        limits = self._effective_risk_limits()
        pct = float(limits.get("max_risk_pct") or 0)
        return max(0.0, equity * pct / 100.0)

    def _loss_at_price(
        self, side: object, symbol: object, volume: float, entry: float, sl: float
    ) -> float | None:
        """按止损价折算最大亏损；止损已在盈利侧时算 0，算不出返回 None。"""
        if not (volume > 0 and entry > 0 and sl > 0) or not symbol:
            return None
        base = mt5.ORDER_TYPE_BUY if str(side) == "buy" else mt5.ORDER_TYPE_SELL
        try:
            value = mt5.order_calc_profit(base, str(symbol), volume, entry, sl)
        except Exception:  # noqa: BLE001
            return None
        if value is None:
            return None
        loss = -float(value)
        return loss if loss > 0 else 0.0

    def _reserved_daily_risk(self) -> float:
        """现有持仓 + 活动挂单按止损折算的潜在亏损，无止损按单笔最大风险占一档。"""
        fallback = self._default_risk_amount()
        total = 0.0
        for pos in self._positions or []:
            risk = self._loss_at_price(
                pos.get("side"),
                pos.get("symbol"),
                float(pos.get("volume") or 0),
                float(pos.get("openPrice") or 0),
                float(pos.get("sl") or 0),
            )
            total += fallback if risk is None else risk
        for order in self._orders or []:
            risk = self._loss_at_price(
                order.get("side"),
                order.get("symbol"),
                float(order.get("volume") or 0),
                float(order.get("price") or 0),
                float(order.get("sl") or 0),
            )
            total += fallback if risk is None else risk
        return total

    def _check_daily_budget(self, risk: dict, a: dict) -> None:
        """开仓前预占当日亏损额度：已亏 + 持仓/挂单风险 + 本单风险不得超过上限。"""
        limit = float(risk.get("dailyLossLimit") or 0)
        if limit <= 0:
            return
        daily_loss = float(risk.get("dailyLoss") or 0)
        reserved = self._reserved_daily_risk()
        order_risk = self._loss_at_price(
            a.get("side"),
            a.get("symbol"),
            float(a.get("volume") or 0),
            float(a.get("price") or 0),
            float(a.get("sl") or 0),
        )
        if order_risk is None:
            order_risk = self._default_risk_amount()
        available = limit - daily_loss - reserved
        if available <= 0 or order_risk > available + 1e-6:
            raise GatewayError(
                "RISK_BUDGET",
                f"今日剩余亏损额度不足：可用 {max(0.0, available):.2f}，"
                f"本单风险 {order_risk:.2f}",
            )

    def _halt(self, p: dict) -> dict:
        reason = str(p.get("reason") or "手动停机")
        close_all = bool(p.get("closeAll"))
        self._halted = {"reason": reason, "at": int(time.time())}
        self.store.set_state("halted", self._halted, self._login())
        self.store.audit("system.halt", {"reason": reason, "closeAll": close_all})
        closed: list[dict] = []
        cancelled: list[dict] = []
        if close_all:
            # 停机必须连挂单一起撤：只平仓的话，券商侧挂单仍可能成交，
            # 等于绕过了「禁止再开仓」。
            try:
                result = self._flatten({})
                closed = result.get("closed", [])
                cancelled = result.get("cancelled", [])
            except GatewayError as exc:
                closed = [{"error": exc.message}]
        self._poll_risk(force=True)
        self._emit("gateway", self.health())
        return {
            "halted": True,
            "reason": reason,
            "closed": closed,
            "cancelled": cancelled,
        }

    def _resume(self, p: dict) -> dict:
        self._halted = None
        self.store.set_state("halted", None, self._login())
        self.store.audit("system.resume", {})
        self._poll_risk(force=True)
        self._emit("gateway", self.health())
        return {"halted": False}

    def _apply_trade_snapshot(self, positions: Any, orders: Any) -> None:
        next_positions = [self._position_payload(p) for p in positions] if positions else []
        next_orders = [self._order_payload(o) for o in orders] if orders else []
        if next_positions != self._positions:
            previous = self._positions
            primed = bool(getattr(self, "_positions_primed", False))
            self._positions = next_positions
            self._emit("positions", next_positions)
            # 第一份快照只对齐基线；否则重连/切账户时会把手里的持仓当成新成交补播
            if primed:
                self._emit_position_events(previous, next_positions)
        self._positions_primed = True
        if next_orders != self._orders:
            self._orders = next_orders
            self._emit("orders", next_orders)
        self._capture_position_risks(positions)

    def _poll_trade_state(self) -> None:
        self._apply_trade_snapshot(mt5.positions_get(), mt5.orders_get())

    def _refresh_exposure_before_order(self) -> None:
        """开仓前强制刷新持仓/挂单快照；刷新失败时按风控不可用拒绝下单。"""
        try:
            positions = mt5.positions_get()
            orders = mt5.orders_get()
        except Exception as exc:  # noqa: BLE001 - 拿不到最新敞口时不能放行
            raise GatewayError("RISK_UNAVAILABLE", f"无法刷新持仓/挂单：{exc}") from exc
        if positions is None or orders is None:
            raise GatewayError("RISK_UNAVAILABLE", "无法刷新持仓/挂单：MT5 未返回数据")
        self._apply_trade_snapshot(positions, orders)

    def _emit_position_events(self, previous: list[dict], current: list[dict]) -> None:
        """持仓快照差异 → 成交/平仓事件，供前端播放可区分的声音。

        MT5 没有「持仓已平」推送，只能靠快照差异推断；平仓原因再去成交历史里认。
        """
        prev_by = {int(item.get("ticket") or 0): item for item in previous}
        current_by = {int(item.get("ticket") or 0): item for item in current}
        for ticket, position in current_by.items():
            old = prev_by.get(ticket)
            if old is None:
                self._emit_position_event(
                    "opened",
                    ticket,
                    position,
                    volume=float(position.get("volume") or 0),
                    price=position.get("openPrice"),
                    partial=False,
                )
                continue
            delta = float(position.get("volume") or 0) - float(old.get("volume") or 0)
            if abs(delta) <= 1e-9:
                continue
            if delta > 0:
                self._emit_position_event(
                    "opened",
                    ticket,
                    position,
                    volume=delta,
                    price=position.get("openPrice"),
                    partial=True,
                )
            else:
                self._emit_position_event(
                    "closed",
                    ticket,
                    old,
                    volume=-delta,
                    partial=True,
                )
        for ticket, old in prev_by.items():
            if ticket in current_by:
                continue
            self._emit_position_event(
                "closed",
                ticket,
                old,
                volume=float(old.get("volume") or 0),
                partial=False,
            )

    def _emit_position_event(
        self,
        kind: str,
        ticket: int,
        position: dict,
        *,
        volume: float,
        price: float | None = None,
        partial: bool,
    ) -> None:
        payload = {
            "type": kind,
            "ticket": ticket,
            "symbol": position.get("symbol"),
            "side": position.get("side"),
            "volume": volume,
            "price": price,
            "partial": partial,
            "at": int(time.time()),
        }
        if kind == "closed":
            info = self._close_deal_info(ticket, partial=partial)
            payload.update(
                {
                    "price": info["price"],
                    "reason": info["reason"],
                    "profit": info["profit"],
                    "deal": info["deal"],
                }
            )
        self._emit("positionEvent", payload)

    def _close_deal_info(self, ticket: int, *, partial: bool) -> dict:
        """从成交历史里认出平仓原因与成交价。

        持仓快照不含平仓原因，只有 deal.reason 能区分止盈、止损、强平和手动平仓。
        历史读不到时按「其它」返回，声音仍会响，只是分不出类型。
        """
        getter = getattr(mt5, "history_deals_get", None)
        closes: list[Any] = []
        if callable(getter):
            try:
                deals = getter(position=ticket) or ()
            except Exception:  # noqa: BLE001 - 历史不可用不能影响持仓轮询
                deals = ()
            closes = [
                deal
                for deal in deals
                if int(getattr(deal, "entry", 0)) in (1, 3)
                and int(getattr(deal, "type", 2)) < 2
            ]
        if not closes:
            return {"reason": "other", "price": None, "profit": None, "deal": None}
        # 部分平仓只看最近一笔；整仓平掉时把该持仓所有平仓成交的净额加总
        chosen = closes[-1:] if partial else closes
        last = max(
            chosen,
            key=lambda item: (
                int(getattr(item, "time", 0)),
                int(getattr(item, "ticket", 0)),
            ),
        )
        profit = 0.0
        for deal in chosen:
            profit += float(getattr(deal, "profit", 0) or 0)
            profit += float(getattr(deal, "swap", 0) or 0)
            profit += float(getattr(deal, "commission", 0) or 0)
            profit += float(getattr(deal, "fee", 0) or 0)
        return {
            "reason": self._close_reason(getattr(last, "reason", -1)),
            "price": float(getattr(last, "price", 0) or 0) or None,
            "profit": round(profit, 2),
            "deal": int(getattr(last, "ticket", 0) or 0) or None,
        }

    @staticmethod
    def _close_reason(code: Any) -> str:
        value = _num(code, -1)
        if value == int(getattr(mt5, "DEAL_REASON_SL", 4)):
            return "sl"
        if value == int(getattr(mt5, "DEAL_REASON_TP", 5)):
            return "tp"
        if value == int(getattr(mt5, "DEAL_REASON_SO", 6)):
            return "so"
        if value in (0, 1, 2):
            return "manual"
        if value == 3:
            return "auto"
        return "other"

    def _risk_for(
        self, symbol: str, side: str, volume: float, entry: float, sl: float
    ) -> float | None:
        """按开仓价与止损价折算初始风险（账户货币的绝对值）。"""
        if entry <= 0 or sl <= 0 or volume <= 0:
            return None
        base = mt5.ORDER_TYPE_BUY if side == "buy" else mt5.ORDER_TYPE_SELL
        try:
            value = mt5.order_calc_profit(base, symbol, volume, entry, sl)
        except Exception:  # noqa: BLE001
            return None
        if value is None:
            return None
        risk = abs(float(value))
        return risk if math.isfinite(risk) and risk > 0 else None

    def _capture_position_risks(self, positions: Any) -> None:
        """持仓一旦带上止损就把初始风险落库，之后统计 R 不再依赖下单意图。

        手动在终端开的单、先开仓后补止损的单也能被覆盖。
        """
        login = self._login()
        if login <= 0:
            return
        for position in positions or []:
            ticket = int(position.ticket)
            sl = float(position.sl or 0)
            if sl <= 0 or ticket in self._risk_tracked:
                continue
            side = "buy" if int(position.type) == 0 else "sell"
            risk = self._risk_for(
                str(position.symbol), side, float(position.volume), float(position.price_open), sl
            )
            if risk is None:
                continue
            self.store.record_position_risk(
                {
                    "login": login,
                    "position_id": ticket,
                    "symbol": str(position.symbol),
                    "side": side,
                    "volume": float(position.volume),
                    "entry": float(position.price_open),
                    "sl": sl,
                    "risk": risk,
                    "source": "position",
                }
            )
            self._risk_tracked[ticket] = sl

    def _stop_out_price(self, position: Any, info: Any) -> float | None:
        """只持有这一单时，账户净值跌到券商强平线对应的价格（估算）。"""
        account = self._account or {}
        margin_used = float(account.get("margin") or 0)
        equity = float(account.get("equity") or 0)
        level = float(account.get("marginSoSo") or 0)
        if margin_used <= 0 or equity <= 0 or level <= 0 or level > 100:
            return None
        buy = int(position.type) == 0
        base = mt5.ORDER_TYPE_BUY if buy else mt5.ORDER_TYPE_SELL
        volume = float(position.volume)
        entry = float(position.price_open)
        profit_now = float(position.profit)
        point = float(getattr(info, "point", 0) or 0)
        if point <= 0:
            return None
        target = level / 100.0 * margin_used - equity + profit_now
        delta = max(point * 100.0, entry * 0.001)
        test_price = entry - delta if buy else entry + delta
        p_entry = mt5.order_calc_profit(base, position.symbol, volume, entry, entry)
        p_test = mt5.order_calc_profit(base, position.symbol, volume, entry, test_price)
        if p_entry is None or p_test is None:
            return None
        # test_price 对多头是向下、对空头是向上，斜率的分母要跟着方向取符号，
        # 否则多头算出的强平价会跑到入场价上方被当成无效值丢掉。
        move = -delta if buy else delta
        slope = (float(p_test) - float(p_entry)) / move
        if abs(slope) < 1e-12:
            return None
        price = entry + (target - float(p_entry)) / slope
        if buy and price >= entry:
            return None
        if not buy and price <= entry:
            return None
        # 手数很小、净值远高于保证金时算出来会离谱到负数，直接不显示
        if price <= 0 or abs(price - entry) > entry * 0.5:
            return None
        return align_price(price, info)

    def _position_payload(self, p: Any) -> dict:
        # 打到止损/止盈时的盈亏（账户货币），图表上直接显示金额
        sl_profit = tp_profit = None
        base = mt5.ORDER_TYPE_BUY if p.type == 0 else mt5.ORDER_TYPE_SELL
        try:
            if p.sl:
                result = mt5.order_calc_profit(
                    base, p.symbol, float(p.volume), float(p.price_open), float(p.sl)
                )
                sl_profit = None if result is None else float(result)
            if p.tp:
                result = mt5.order_calc_profit(
                    base, p.symbol, float(p.volume), float(p.price_open), float(p.tp)
                )
                tp_profit = None if result is None else float(result)
        except Exception:  # noqa: BLE001 - 显示用，算不出来就不显示
            pass
        trailing = self._trailing.get(int(p.ticket))
        stop_out = None
        try:
            info = mt5.symbol_info(p.symbol)
            if info is not None:
                stop_out = self._stop_out_price(p, info)
        except Exception:  # noqa: BLE001 - 估算失败就不显示
            stop_out = None
        return {
            "ticket": int(p.ticket),
            "identifier": int(getattr(p, "identifier", p.ticket)),
            "symbol": p.symbol,
            "side": "buy" if p.type == 0 else "sell",
            "volume": float(p.volume),
            "openPrice": float(p.price_open),
            "sl": float(p.sl) or None,
            "tp": float(p.tp) or None,
            "profit": float(p.profit),
            "slProfit": sl_profit,
            "tpProfit": tp_profit,
            "stopOutPrice": stop_out,
            "trailing": trailing,
            "swap": float(p.swap),
            "commission": _num(getattr(p, "commission", 0)),
            "magic": int(p.magic),
            "comment": p.comment,
            "openTime": int(p.time),
            # 分批止盈计划随持仓一起下发，图上的拖拽线和面板都由它驱动
            "plan": self._position_plan(int(p.ticket)),
        }

    def _order_payload(self, o: Any) -> dict:
        otype = int(o.type)
        side = "buy" if otype in (0, 2, 4, 6) else "sell"
        kind = "market" if otype in (0, 1) else ("limit" if otype in (2, 3) else "stop")
        return {
            "ticket": int(o.ticket),
            "symbol": o.symbol,
            "type": kind,
            "side": side,
            "volume": float(o.volume_current),
            "initialVolume": float(o.volume_initial),
            "filledVolume": max(0.0, float(o.volume_initial) - float(o.volume_current)),
            "price": float(o.price_open),
            "sl": float(o.sl) or None,
            "tp": float(o.tp) or None,
            "state": ORDER_STATES.get(int(o.state), "unknown"),
            "comment": o.comment,
            "magic": int(o.magic),
            "createdAt": int(o.time_setup),
            "expiration": int(o.time_expiration) or None,
        }

    def _auto_move_breakeven(
        self, ticket: int, plan: dict, position: dict, info: Any, tick: Any
    ) -> float | None:
        """把止损移到开仓价；已在保本或更好、或保本放不下时返回 None。

        position 是 `_position_payload` 的 dict（openPrice/sl/tp），不是 MT5 的
        TradePosition 对象；早期版本按对象取属性，导致所有移保本阶段抛 AttributeError。
        """
        point = float(info.point)
        buy = str(plan.get("side")) == "buy"
        entry = float(plan.get("entry") or position.get("openPrice") or 0)
        stops = max(
            int(getattr(info, "trade_stops_level", 0) or 0),
            int(getattr(info, "trade_freeze_level", 0) or 0),
        )
        min_dist = (max(stops, 1) + 5) * point
        offset = self._plan_offset_points(plan.get("breakevenOffsetPoints")) * point
        price = float(tick.bid if buy else tick.ask)
        target = align_price(entry + offset if buy else entry - offset, info)
        # 开仓价还不在现价有利一侧、或留不出最小止损距离：保持原止损，
        # 不能像旧版那样把它压到现价旁边，否则一次正常回撤就会打掉剩余仓位。
        if buy and target > price - min_dist:
            return None
        if not buy and target < price + min_dist:
            return None
        current_sl = float(position.get("sl") or 0)
        if current_sl:
            if buy and current_sl >= target - point / 2:
                return None
            if not buy and current_sl <= target + point / 2:
                return None
        request = {
            "action": mt5.TRADE_ACTION_SLTP,
            "symbol": position["symbol"],
            "position": ticket,
            "sl": target,
            "tp": float(position.get("tp") or 0),
            "magic": self.cfg.magic,
        }
        self._result_or_raise(mt5.order_send(request), "position.template_step.breakeven")
        return target

    def _template_pause_reason(self) -> str:
        """只读或停机时暂停模板阶段：保护性动作也不发单，恢复可交易后继续。"""
        if str(self._trade_mode or "").lower() == "readonly":
            return "readonly"
        if self._halted:
            return "halted"
        return ""

    def _auto_breakeven(self) -> None:
        """模板开仓的分批止盈 / 保本：每轮最多推进一步，失败 3 秒后重试。"""
        if not self._connected:
            return
        self._recover_plan_intents()
        self._adopt_pending_template_plans()
        if not self._auto_be:
            return
        # 只读/暂停时也把被手动减过的计划基准纠正回来；只改本地 state
        self._reconcile_plan_bases()
        changed = False
        # 暂停期间也要清掉已不存在的持仓，避免状态越积越多
        for ticket in list(self._auto_be):
            if not any(item["ticket"] == ticket for item in self._positions):
                self._auto_be.pop(ticket, None)
                changed = True
        reason = self._template_pause_reason()
        if reason:
            if reason != self._auto_be_pause_reason:
                self._auto_be_pause_reason = reason
                self.store.audit(
                    "position.template_plan.paused",
                    {
                        "reason": reason,
                        "tradeMode": self._trade_mode,
                        "halted": bool(self._halted),
                        "plans": len(self._auto_be),
                    },
                )
            if changed:
                self._save_auto_be()
            return
        if self._auto_be_pause_reason:
            self.store.audit(
                "position.template_plan.resumed",
                {"plans": len(self._auto_be)},
            )
            self._auto_be_pause_reason = ""
            changed = True
        for ticket, plan in list(self._auto_be.items()):
            position = next((x for x in self._positions if x["ticket"] == ticket), None)
            if position is None:
                self._auto_be.pop(ticket, None)
                changed = True
                continue
            if time.monotonic() < float(plan.get("next") or 0):
                continue
            info = mt5.symbol_info(position["symbol"])
            tick = mt5.symbol_info_tick(position["symbol"])
            if info is None or tick is None:
                continue
            buy = str(plan.get("side")) == "buy"
            price = float(tick.bid if buy else tick.ask)
            # 按触发价排序后再取第一档：手动计划的数组顺序不代表执行顺序
            steps = self._sort_plan_steps(self._plan_steps(plan), plan)
            step = next(
                (item for item in steps if not item.get("done") and not item.get("skipped")),
                None,
            )
            if step is None:
                # 全部走完也保留计划：面板要显示历史，持仓消失时上面才清理
                continue
            trigger = self._step_trigger(step, plan)
            if trigger is None:
                # 旧模板算不出触发价（例如 risk=0），留着只会每轮空转
                self._auto_be.pop(ticket, None)
                changed = True
                continue
            tp = float(position.get("tp") or 0)
            half = self._plan_tick(info) / 2 or 1e-9
            if tp > 0 and (trigger >= tp - half if buy else trigger <= tp + half):
                # 最终止盈被拖到某一档之前：这一档永远轮不到，等用户调整，不执行也不报错
                continue
            if (buy and price < trigger) or (not buy and price > trigger):
                continue
            at_r = self._step_at_r(trigger, plan)
            if at_r is None:
                at_r = float(step.get("atR") or 0)
            step_id = str(step.get("id") or "step")
            # 备注带档位 id：发单成功但响应丢失时，下一轮靠它查到已成交，避免重复平仓
            comment = f"plan-{step_id}"[:31]
            percent = step.get("closePercent")
            moved = None
            closed = None
            recovered = False
            try:
                if self._step_filled(ticket, comment):
                    recovered = True
                    self.store.audit(
                        "position.plan.step.recovered",
                        {"ticket": ticket, "stepId": step_id, "comment": comment},
                    )
                else:
                    # 先移止损再分批：移保本是幂等的（已到保本就返回 None），
                    # 这样即使平仓失败重试，也不会把同一阶段平两次。
                    moved = (
                        self._auto_move_breakeven(ticket, plan, position, info, tick)
                        if step.get("moveBreakeven")
                        else None
                    )
                    if percent is not None:
                        closed = self._auto_partial_close(ticket, percent, comment, plan)
            except Exception as exc:  # noqa: BLE001 - 单条计划失败不能中断整轮轮询
                plan["next"] = time.monotonic() + 3.0
                self.store.audit(
                    "position.template_step.failed",
                    {
                        "ticket": ticket,
                        "stepId": step_id,
                        "atR": at_r,
                        "error": str(exc),
                        "type": type(exc).__name__,
                    },
                )
                self._stability_record(
                    "plan.step_failed",
                    "warn",
                    login=self._login(),
                    detail={
                        "ticket": ticket,
                        "stepId": step_id,
                        "type": type(exc).__name__,
                        "error": str(exc),
                    },
                )
                continue
            step["done"] = True
            # 有比例却平不出来 = 仓位拆不开；只移保本的档位不算跳过
            skipped = percent is not None and closed is None and not recovered
            step["skipped"] = skipped
            changed = True
            source = str(plan.get("source") or "template")
            # 勾了移保本却没动止损：多半是还没回本或离现价太近（保本放不下）
            breakeven_skipped = bool(step.get("moveBreakeven")) and not recovered and moved is None
            self.store.audit(
                "position.plan.step",
                {
                    "ticket": ticket,
                    "stepId": step_id,
                    "price": trigger,
                    "atR": at_r,
                    "closedVolume": closed,
                    "breakeven": moved,
                    "breakevenSkipped": breakeven_skipped,
                    "skipped": skipped,
                    "recovered": recovered,
                    "source": source,
                },
            )
            if source == "template":
                # 旧审计名保留：历史日志仍按模板阶段读取
                self.store.audit(
                    "position.template_step",
                    {
                        "ticket": ticket,
                        "atR": at_r,
                        "closedVolume": closed,
                        "breakeven": moved,
                    },
                )
            if closed is not None or skipped:
                self._emit(
                    "templateStep",
                    {
                        "ticket": ticket,
                        "symbol": position["symbol"],
                        "stepId": step_id,
                        "price": trigger,
                        "atR": at_r,
                        "volume": closed or 0.0,
                        "skipped": skipped,
                        "source": source,
                    },
                )
            if moved is not None:
                self._emit(
                    "autoBreakeven",
                    {
                        "ticket": ticket,
                        "sl": moved,
                        "symbol": position["symbol"],
                        "r": at_r,
                    },
                )
            self._poll_trade_state()
        if changed:
            self._save_auto_be()
            self._poll_trade_state()

    def _trail_positions(self) -> None:
        """移动止损：价格往盈利方向走时，把 SL 保持在一定距离外，只进不退。"""
        if not self._trailing or not self._connected:
            return
        now = time.monotonic()
        changed = False
        removed = False
        for ticket, record in list(self._trailing.items()):
            if now < self._trail_next.get(ticket, 0):
                continue
            position = next((x for x in self._positions if x["ticket"] == ticket), None)
            if position is None:
                self._trailing.pop(ticket, None)
                self._trail_next.pop(ticket, None)
                removed = True
                continue
            info = mt5.symbol_info(position["symbol"])
            tick = mt5.symbol_info_tick(position["symbol"])
            if info is None or tick is None:
                continue
            point = float(info.point)
            dist = float(record.get("distancePoints") or 0) * point
            step = float(record.get("stepPoints") or 0) * point
            buy = position["side"] == "buy"
            current_sl = float(position["sl"] or 0)
            if buy:
                desired = float(tick.bid) - dist
                better = current_sl <= 0 or desired > current_sl + step - 1e-9
            else:
                desired = float(tick.ask) + dist
                better = current_sl <= 0 or desired < current_sl - step + 1e-9
            if not better:
                continue
            desired = align_price(desired, info)
            request = {
                "action": mt5.TRADE_ACTION_SLTP,
                "symbol": position["symbol"],
                "position": ticket,
                "sl": desired,
                "tp": float(position["tp"] or 0),
                "magic": self.cfg.magic,
            }
            try:
                self._result_or_raise(mt5.order_send(request), "position.trailing")
            except GatewayError:
                self._trail_next[ticket] = now + 3.0
                continue
            self._trail_next[ticket] = now + 0.5
            changed = True
        if removed:
            self._save_trailing()
        if changed:
            self._poll_trade_state()
