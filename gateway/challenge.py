"""挑战进度与风险预算：按自设规则算目标进度、今日/总回撤余地与建议单笔风险。

本机自用，不替代券商风控。日期口径与复盘层一致：复盘时区的 YYYY-MM-DD；
日盈亏沿用风控的服务器日切口径（由 `risk.status` 提供）。
"""

from __future__ import annotations

import time
from datetime import date, datetime, timedelta, timezone
from typing import Any

from store import Store

DAY_FMT = "%Y-%m-%d"
MAX_NAME = 40
MAX_DAYS = 3650
# 目标可以很大（翻倍挑战），亏损/风险上限必须是 0–100
MAX_TARGET_PCT = 1000.0


class ChallengeError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def _local_offset_min() -> int:
    dst = time.daylight and time.localtime().tm_isdst
    seconds = time.altzone if dst else time.timezone
    return int(-seconds // 60)


def _num(value: Any, default: float = 0.0) -> float:
    try:
        if value is None:
            return default
        return float(value)
    except (TypeError, ValueError):
        return default


def _pct(value: Any, fallback: float, *, low: float = 0.0, high: float = 100.0) -> float:
    number = _num(value, fallback)
    return max(low, min(high, number))


def _int(value: Any, fallback: int, *, low: int, high: int) -> int:
    try:
        number = int(value)
    except (TypeError, ValueError):
        number = fallback
    return max(low, min(high, number))


class Challenge:
    def __init__(self, store: Store, journal: Any | None) -> None:
        self.store = store
        self._journal = journal

    # ---------- 时间 ----------

    def _offset_min(self) -> int:
        value = self.store.review_setting_get("timezone_offset_min")
        if isinstance(value, (int, float)) and -12 * 60 <= int(value) <= 14 * 60:
            return int(value)
        return _local_offset_min()

    def _today(self) -> date:
        local = time.time() + self._offset_min() * 60
        return datetime.fromtimestamp(local, timezone.utc).date()

    def _parse_day(self, value: Any) -> date:
        try:
            return datetime.strptime(str(value or ""), DAY_FMT).date()
        except ValueError as exc:
            raise ChallengeError("BAD_DATE", "日期格式应为 YYYY-MM-DD") from exc

    def _day_start(self, anchor: date) -> int:
        """本地自然日零点对应的 UTC 时间戳。"""
        midnight = datetime(anchor.year, anchor.month, anchor.day, tzinfo=timezone.utc)
        return int(midnight.timestamp()) - self._offset_min() * 60

    def _local_day_key(self, raw_ts: int, server_offset: int) -> str:
        local = int(raw_ts) - int(server_offset) + self._offset_min() * 60
        return datetime.fromtimestamp(local, timezone.utc).strftime(DAY_FMT)

    # ---------- 规则 ----------

    def _validate(
        self, params: dict[str, Any], login: int, account: dict[str, Any] | None
    ) -> dict[str, Any]:
        data = params.get("config") if isinstance(params.get("config"), dict) else params
        name = str(data.get("name") or "挑战").strip()[:MAX_NAME] or "挑战"
        start_day = (
            self._parse_day(data.get("startDay"))
            if data.get("startDay")
            else self._today()
        )
        account = account or {}
        start_balance = _num(data.get("startBalance"), 0.0)
        if start_balance <= 0:
            start_balance = _num(account.get("balance"), 0.0)
        if start_balance <= 0:
            raise ChallengeError("BAD_BALANCE", "起始余额必须大于 0")
        if start_balance > 1e12:
            raise ChallengeError("BAD_BALANCE", "起始余额超出范围")

        target = _pct(
            data.get("profitTargetPct"), 8.0, low=0.1, high=MAX_TARGET_PCT
        )
        daily = _pct(data.get("maxDailyLossPct"), 4.0, low=0.0, high=100.0)
        total = _pct(data.get("maxTotalLossPct"), 8.0, low=0.0, high=100.0)
        risk = _pct(data.get("riskPerTradePct"), 0.5, low=0.0, high=100.0)
        if daily <= 0 and total <= 0:
            raise ChallengeError("BAD_LOSS", "单日与总亏损上限至少要有一项大于 0")

        return {
            "enabled": bool(data.get("enabled", True)),
            "name": name,
            "startDay": start_day.strftime(DAY_FMT),
            "startBalance": round(start_balance, 2),
            "profitTargetPct": round(target, 2),
            "maxDailyLossPct": round(daily, 2),
            "maxTotalLossPct": round(total, 2),
            "minTradingDays": _int(
                data.get("minTradingDays"), 5, low=0, high=365
            ),
            "durationDays": _int(
                data.get("durationDays"), 30, low=1, high=MAX_DAYS
            ),
            "riskPerTradePct": round(risk, 2),
        }

    def _resolved_offset(self, login: int, server_offset: int | None) -> int:
        """实时偏移未知时用账户最近已知值；仍未知按 0 兜底，避免整页读取失败。"""
        if server_offset is not None:
            return int(server_offset)
        meta = self.store.account_meta_get(login) or {}
        value = meta.get("last_server_offset")
        return int(value) if value is not None else 0

    def _trading_days(
        self, login: int, start: date, today: date, server_offset: int | None
    ) -> int:
        offset = self._resolved_offset(login, server_offset)
        # 两端各放宽一天，再按每行记录自带的偏移归日过滤；
        # 老记录没有 server_offset 时才用账户偏移，边界附近的成交不会被漏掉。
        pad = 86400
        rows = self.store.journal_between(
            self._day_start(start) + offset - pad,
            self._day_start(today + timedelta(days=1)) + offset + pad,
            login,
        )
        start_key = start.strftime(DAY_FMT)
        end_key = today.strftime(DAY_FMT)
        days = set()
        for row in rows:
            row_offset = row.get("server_offset")
            key = self._local_day_key(
                int(row["close_time"]),
                int(row_offset) if row_offset is not None else offset,
            )
            if start_key <= key <= end_key:
                days.add(key)
        return len(days)

    # ---------- 进度 ----------

    @staticmethod
    def _account_payload(account: dict[str, Any] | None) -> dict[str, Any]:
        data = account or {}
        balance = _num(data.get("balance"), 0.0)
        equity = _num(data.get("equity"), balance)
        return {
            "login": int(data.get("login") or 0),
            "currency": str(data.get("currency") or ""),
            "balance": round(balance, 2),
            "equity": round(equity, 2),
        }

    def _progress(
        self,
        config: dict[str, Any],
        login: int,
        account: dict[str, Any] | None,
        risk: dict[str, Any] | None,
        server_offset: int | None,
    ) -> dict[str, Any]:
        today = self._today()
        start = self._parse_day(config["startDay"])
        start_balance = float(config["startBalance"])
        duration = int(config["durationDays"])
        end_day = start + timedelta(days=duration - 1)
        expired = today > end_day
        days_elapsed = max(0, (today - start).days + 1)
        days_left = max(0, min(duration, (end_day - today).days + 1))

        payload = self._account_payload(account)
        equity = payload["equity"] if payload["equity"] > 0 else None
        profit = round(equity - start_balance, 2) if equity is not None else None
        profit_pct = (
            round(profit / start_balance * 100, 2)
            if profit is not None and start_balance > 0
            else None
        )

        target_amount = round(start_balance * float(config["profitTargetPct"]) / 100, 2)
        target_remaining = (
            round(max(0.0, target_amount - profit), 2) if profit is not None else None
        )
        target_progress = (
            round(max(0.0, profit) / target_amount, 4)
            if profit is not None and target_amount > 0
            else None
        )
        pace_target = target_amount * min(1.0, days_elapsed / duration)
        pace_delta = round(profit - pace_target, 2) if profit is not None else None

        daily_limit = round(
            start_balance * float(config["maxDailyLossPct"]) / 100, 2
        )
        daily_loss = _num(risk.get("dailyLoss"), 0.0) if risk else None
        daily_remaining = (
            round(max(0.0, daily_limit - daily_loss), 2)
            if daily_loss is not None
            else None
        )
        daily_used = (
            round(min(1.0, daily_loss / daily_limit), 4)
            if daily_loss is not None and daily_limit > 0
            else None
        )

        total_limit = round(
            start_balance * float(config["maxTotalLossPct"]) / 100, 2
        )
        total_drawdown = (
            round(max(0.0, start_balance - equity), 2) if equity is not None else None
        )
        total_remaining = (
            round(max(0.0, total_limit - total_drawdown), 2)
            if total_drawdown is not None
            else None
        )
        total_used = (
            round(min(1.0, total_drawdown / total_limit), 4)
            if total_drawdown is not None and total_limit > 0
            else None
        )

        risk_amount = (
            round(equity * float(config["riskPerTradePct"]) / 100, 2)
            if equity is not None
            else None
        )
        risk_budget_trades = (
            int(daily_remaining // risk_amount)
            if daily_remaining is not None and risk_amount and risk_amount > 0
            else None
        )

        traded_days = self._trading_days(login, start, today, server_offset)
        if daily_limit > 0 and daily_loss is not None and daily_loss >= daily_limit:
            status = "daily_loss"
        elif (
            total_limit > 0
            and total_drawdown is not None
            and total_drawdown >= total_limit
        ):
            status = "total_loss"
        elif (
            profit is not None
            and profit >= target_amount
            and traded_days >= int(config["minTradingDays"])
        ):
            status = "passed"
        elif expired:
            status = "expired"
        else:
            status = "active"

        return {
            "status": status,
            "asOf": int(time.time()),
            "startDay": start.strftime(DAY_FMT),
            "endDay": end_day.strftime(DAY_FMT),
            "startBalance": start_balance,
            "balance": payload["balance"],
            "equity": payload["equity"],
            "currency": payload["currency"],
            "profit": profit,
            "profitPct": profit_pct,
            "targetAmount": target_amount,
            "targetRemaining": target_remaining,
            "targetProgress": target_progress,
            "paceDelta": pace_delta,
            "onPace": (pace_delta is not None and pace_delta >= 0),
            "dailyLimit": daily_limit,
            "dailyLoss": daily_loss,
            "dailyRemaining": daily_remaining,
            "dailyUsed": daily_used,
            "totalLimit": total_limit,
            "totalDrawdown": total_drawdown,
            "totalRemaining": total_remaining,
            "totalUsed": total_used,
            "tradingDays": traded_days,
            "minTradingDays": int(config["minTradingDays"]),
            "daysElapsed": days_elapsed,
            "daysLeft": days_left,
            "durationDays": duration,
            "expired": expired,
            "riskAmount": risk_amount,
            "riskBudgetTrades": risk_budget_trades,
        }

    # ---------- 接口 ----------

    def get(
        self,
        params: dict[str, Any],
        login: int,
        account: dict[str, Any] | None,
        risk: dict[str, Any] | None,
        server_offset: int | None,
    ) -> dict[str, Any]:
        config = self.store.challenge_get(login)
        return {
            "today": self._today().strftime(DAY_FMT),
            "config": config,
            "progress": (
                self._progress(config, login, account, risk, server_offset)
                if config is not None
                else None
            ),
            "account": self._account_payload(account),
        }

    def save(
        self, params: dict[str, Any], login: int, account: dict[str, Any] | None
    ) -> dict[str, Any]:
        config = self._validate(params, login, account)
        saved = self.store.challenge_save(login, config)
        try:
            self.store.audit(
                "challenge.save",
                {
                    "name": saved["name"],
                    "startDay": saved["startDay"],
                    "startBalance": saved["startBalance"],
                },
            )
        except Exception:  # noqa: BLE001 - 审计失败不影响保存
            pass
        return {"config": saved}

    def reset(self, params: dict[str, Any], login: int) -> dict[str, Any]:
        self.store.challenge_delete(login)
        return {"config": None}
