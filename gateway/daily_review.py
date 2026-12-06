"""盘后 3 分钟总结：把当天数据汇成一张卡片，再保存三句回答。

只做本地聚合与保存，不触发 AI、不改动交易数据。日期口径与复盘层 /
例行清单一致：复盘时区（review_settings.timezone_offset_min）的 YYYY-MM-DD。
"""

from __future__ import annotations

import time
from datetime import date, datetime, timedelta, timezone
from typing import Any

from journal import _r_multiple
from routines import Routines
from store import Store

DAY_FMT = "%Y-%m-%d"
# 与例行清单一致：今天和最近 7 天可写，更早只读
EDIT_DAYS = 7
MAX_ANSWER = 2000
MAX_DAYS = 90
# 审计文件按 UTC 日落盘；一次查询最多扫这么多条纪律事件
AUDIT_LIMIT = 5000


class DailyReviewError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def _local_offset_min() -> int:
    dst = time.daylight and time.localtime().tm_isdst
    seconds = time.altzone if dst else time.timezone
    return int(-seconds // 60)


def _float_or_none(value: Any) -> float | None:
    try:
        if value is None:
            return None
        return float(value)
    except (TypeError, ValueError):
        return None


class DailyReview:
    def __init__(self, store: Store, journal: Any | None, routines: Routines) -> None:
        self.store = store
        self._journal = journal
        self._routines = routines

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
            raise DailyReviewError("BAD_DATE", "日期格式应为 YYYY-MM-DD") from exc

    def _day_start(self, anchor: date) -> int:
        """本地自然日零点对应的 UTC 时间戳。"""
        midnight = datetime(anchor.year, anchor.month, anchor.day, tzinfo=timezone.utc)
        return int(midnight.timestamp()) - self._offset_min() * 60

    @staticmethod
    def _editable(anchor: date, today: date) -> bool:
        return 0 <= (today - anchor).days <= EDIT_DAYS

    # ---------- 聚合 ----------

    @staticmethod
    def _r_stats(rows: list[dict[str, Any]]) -> dict[str, Any]:
        values: list[float] = []
        cumulative = 0.0
        peak = 0.0
        drawdown = 0.0
        for row in rows:
            r = _r_multiple(float(row["profit"]), _float_or_none(row.get("risk")))
            if r is None:
                continue
            values.append(r)
            cumulative += r
            peak = max(peak, cumulative)
            drawdown = max(drawdown, peak - cumulative)
        total = sum(values)
        return {
            "avgR": round(total / len(values), 2) if values else None,
            "totalR": round(total, 2),
            "maxDrawdownR": round(drawdown, 2),
            "rCoverage": len(values),
        }

    @staticmethod
    def _summarize(rows: list[dict[str, Any]]) -> dict[str, Any]:
        """没有 journal 实例时的最小汇总（测试 / 降级场景）。"""
        profits = [float(row["profit"]) for row in rows]
        wins = [value for value in profits if value > 0]
        losses = [value for value in profits if value < 0]
        return {
            "trades": len(rows),
            "wins": len(wins),
            "losses": len(losses),
            "winRate": round(len(wins) / len(rows) * 100, 1) if rows else None,
            "netPnl": round(sum(profits), 2),
        }

    def _resolved_offset(self, login: int, server_offset: int | None) -> int:
        """实时偏移未知时用账户最近已知值；仍未知按 0 兜底，避免整页读取失败。"""
        if server_offset is not None:
            return int(server_offset)
        meta = self.store.account_meta_get(login) or {}
        value = meta.get("last_server_offset")
        return int(value) if value is not None else 0

    def _trade_metrics(
        self, login: int, start: int, end: int, server_offset: int | None
    ) -> dict[str, Any]:
        # journal 存券商服务器时间，窗口两端都要加回服务器偏移
        offset = self._resolved_offset(login, server_offset)
        rows = self.store.journal_between(start + offset, end + offset, login)
        if not rows:
            return {
                "trades": 0,
                "wins": 0,
                "losses": 0,
                "winRate": None,
                "netPnl": 0.0,
                "avgR": None,
                "totalR": 0.0,
                "maxDrawdownR": 0.0,
                "rCoverage": 0,
                "maxFloatingLoss": None,
            }
        if self._journal is not None:
            self._journal.ensure_risks(rows, login)
        summary = (
            self._journal._summarize(rows)[0]
            if self._journal is not None
            else self._summarize(rows)
        )
        r_stats = self._r_stats(rows)
        maes = [
            float(row["mae"])
            for row in rows
            if _float_or_none(row.get("mae")) is not None
        ]
        return {
            "trades": summary["trades"],
            "wins": summary["wins"],
            "losses": summary["losses"],
            "winRate": summary["winRate"],
            "netPnl": summary["netPnl"],
            **r_stats,
            "maxFloatingLoss": round(min(maes), 2) if maes else None,
        }

    def _execution_metrics(self, login: int, start: int, end: int) -> dict[str, Any]:
        rows = self.store.execution_rows_between(login, start, end)
        spreads = [
            float(row["spread_points"])
            for row in rows
            if row.get("spread_points") is not None
        ]
        filled = [
            row
            for row in rows
            if str(row.get("state")) in ("filled", "accepted", "working")
        ]
        slips = [
            float(row["slippage_points"])
            for row in filled
            if row.get("slippage_points") is not None
        ]
        return {
            "orders": len(rows),
            "rejected": sum(1 for row in rows if row.get("state") == "rejected"),
            "avgSpread": round(sum(spreads) / len(spreads), 2) if spreads else None,
            "avgSlippage": round(sum(slips) / len(slips), 2) if slips else None,
        }

    def _discipline_metrics(self, login: int, start: int, end: int) -> dict[str, Any]:
        gates = self.store.pre_trade_gates_between(login, start, end)
        states = [str(gate.get("state") or "") for gate in gates]
        client_ids = {
            str(gate.get("client_id")) for gate in gates if gate.get("client_id")
        }
        blocked, incomplete = self._discipline_audit_counts(client_ids, start, end)
        passed = states.count("passed")
        overridden = states.count("overridden")
        decided = passed + overridden
        return {
            "attempts": len(gates),
            "passed": passed,
            "overridden": overridden,
            "skipped": states.count("skipped"),
            "pending": states.count("pending"),
            "blocked": blocked,
            "incomplete": incomplete,
            "completionRate": round(passed / decided, 3) if decided else None,
            "overrideRate": round(overridden / decided, 3) if decided else None,
        }

    def _discipline_audit_counts(
        self, client_ids: set[str], start: int, end: int
    ) -> tuple[int, int]:
        """审计文件按 UTC 日落盘：遍历覆盖窗口的文件，再按本地时间过滤。"""
        if not client_ids:
            return 0, 0
        blocked = incomplete = 0
        cursor = datetime.fromtimestamp(start, timezone.utc).date()
        last = datetime.fromtimestamp(max(start, end - 1), timezone.utc).date()
        while cursor <= last:
            records = self.store.audit_query(
                cursor.strftime(DAY_FMT), "discipline.", None, AUDIT_LIMIT
            )
            for record in records:
                kind = str(record.get("kind") or "")
                if kind not in ("discipline.blocked", "discipline.incomplete"):
                    continue
                payload = record.get("payload")
                client_id = (
                    str(payload.get("clientId") or "")
                    if isinstance(payload, dict)
                    else ""
                )
                if client_id not in client_ids:
                    continue
                stamp = self._audit_ts(record.get("ts"))
                if stamp is None or not (start <= stamp < end):
                    continue
                if kind == "discipline.blocked":
                    blocked += 1
                else:
                    incomplete += 1
            cursor += timedelta(days=1)
        return blocked, incomplete

    @staticmethod
    def _audit_ts(value: Any) -> int | None:
        try:
            parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        except ValueError:
            return None
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return int(parsed.timestamp())

    def _routine_metrics(self, key: str, login: int) -> dict[str, Any]:
        day = self._routines.day({"date": key}, login)
        post = day["phases"]["post"]
        done_post = sum(1 for item in post if item["done"])
        summary = day["summary"]
        return {
            "total": summary["total"],
            "done": summary["done"],
            "rate": summary["rate"],
            "postTotal": len(post),
            "postDone": done_post,
            "postRate": (done_post / len(post)) if post else None,
        }

    def metrics_for(
        self, anchor: date, login: int, server_offset: int | None
    ) -> dict[str, Any]:
        start = self._day_start(anchor)
        end = start + 86400
        return {
            **self._trade_metrics(login, start, end, server_offset),
            **self._execution_metrics(login, start, end),
            "discipline": self._discipline_metrics(login, start, end),
            "routines": self._routine_metrics(anchor.strftime(DAY_FMT), login),
        }

    # ---------- 接口 ----------

    def preview(
        self, params: dict[str, Any], login: int, server_offset: int | None
    ) -> dict[str, Any]:
        anchor = (
            self._parse_day(params.get("date")) if params.get("date") else self._today()
        )
        today = self._today()
        key = anchor.strftime(DAY_FMT)
        return {
            "day": key,
            "today": today.strftime(DAY_FMT),
            "editable": self._editable(anchor, today),
            "metrics": self.metrics_for(anchor, login, server_offset),
            "review": self.store.daily_review_get(login, key),
        }

    def save(self, params: dict[str, Any], login: int) -> dict[str, Any]:
        anchor = (
            self._parse_day(params.get("date")) if params.get("date") else self._today()
        )
        if not self._editable(anchor, self._today()):
            raise DailyReviewError("LOCKED", "只能写今天和最近 7 天的总结")
        key = anchor.strftime(DAY_FMT)
        answers = {
            "best": str(params.get("best") or "").strip()[:MAX_ANSWER],
            "worst": str(params.get("worst") or "").strip()[:MAX_ANSWER],
            "next": str(params.get("next") or "").strip()[:MAX_ANSWER],
        }
        review = self.store.daily_review_save(login, key, answers)
        try:
            self.store.audit(
                "daily.review.save",
                {
                    "day": key,
                    "filled": sum(1 for value in answers.values() if value),
                },
            )
        except Exception:  # noqa: BLE001 - 审计失败不影响保存
            pass
        return {"day": key, "review": review}

    def get(self, params: dict[str, Any], login: int) -> dict[str, Any]:
        anchor = (
            self._parse_day(params.get("date")) if params.get("date") else self._today()
        )
        key = anchor.strftime(DAY_FMT)
        return {"day": key, "review": self.store.daily_review_get(login, key)}

    def list(self, params: dict[str, Any], login: int) -> dict[str, Any]:
        raw = params.get("days")
        try:
            days = 7 if raw is None or raw == "" else int(raw)
        except (TypeError, ValueError):
            days = 7
        days = max(1, min(MAX_DAYS, days))
        today = self._today()
        start = today - timedelta(days=days - 1)
        return {
            "days": days,
            "today": today.strftime(DAY_FMT),
            "reviews": self.store.daily_review_list(
                login, start.strftime(DAY_FMT), today.strftime(DAY_FMT)
            ),
        }
