"""运行稳定性遥测：离散事件采集、按天聚合与保留期清理。

只服务本机自用：不联网、不上传。所有写入失败都静默降级，绝不影响交易。
"""

from __future__ import annotations

import json
import math
import time
import uuid
from datetime import datetime, timedelta
from typing import Any

RETENTION_DAYS = 90
MAX_DETAIL_CHARS = 2000
MAX_DETAIL_STR = 200
SEVERITIES = frozenset({"info", "warn", "error"})


def _clean(value: Any, depth: int = 0) -> Any:
    """把 detail 收敛成小 JSON：限深度、限长度，避免写进订单原文或凭据。"""
    if depth > 3:
        return None
    if isinstance(value, str):
        return value[:MAX_DETAIL_STR]
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, dict):
        return {
            str(key)[:40]: _clean(item, depth + 1)
            for key, item in list(value.items())[:30]
        }
    if isinstance(value, (list, tuple)):
        return [_clean(item, depth + 1) for item in list(value)[:30]]
    return str(value)[:MAX_DETAIL_STR]


def _percentile(values: list[int], pct: float) -> int:
    if not values:
        return 0
    ordered = sorted(values)
    rank = max(1, math.ceil(pct / 100 * len(ordered)))
    return int(ordered[min(len(ordered) - 1, rank - 1)])


def _day_key(ts: int) -> str:
    return datetime.fromtimestamp(ts).strftime("%Y-%m-%d")


def _midnight(day: datetime) -> datetime:
    return day.replace(hour=0, minute=0, second=0, microsecond=0)


class Stability:
    """网关运行稳定性记录器。由工作线程与事件循环共同调用，线程安全依赖 Store。"""

    def __init__(self, store: Any, retention_days: int = RETENTION_DAYS) -> None:
        self.store = store
        self.retention_days = max(1, int(retention_days or RETENTION_DAYS))
        self.boot_id = ""
        self.started_at = 0
        self.parent_pid: int | None = None
        self.restarted_during_session = False
        self._last_prune_day = ""

    # ---------- lifecycle ----------

    def start_run(self, version: str, parent_pid: int | None) -> dict:
        now = int(time.time())
        self.boot_id = f"{now:x}-{uuid.uuid4().hex[:6]}"
        self.started_at = now
        self.parent_pid = parent_pid
        previous = self._get_state("stability.lastBoot") or {}
        self.record(
            "gateway.start",
            detail={"version": version, "bootId": self.boot_id, "parentPid": parent_pid},
        )
        self.restarted_during_session = False
        if isinstance(previous, dict) and previous.get("bootId"):
            same_parent = bool(parent_pid) and int(previous.get("parentPid") or 0) == int(
                parent_pid
            )
            if same_parent:
                # 同一个应用进程里网关重新启动：说明 sidecar 崩过，不是用户开关应用
                self.restarted_during_session = True
                self.record(
                    "gateway.restart_during_session",
                    "warn",
                    detail={
                        "previousBootId": previous.get("bootId"),
                        "gapSec": max(0, now - int(previous.get("startedAt") or now)),
                    },
                )
        self._set_state(
            "stability.lastBoot",
            {
                "bootId": self.boot_id,
                "startedAt": now,
                "parentPid": parent_pid,
                "version": version,
            },
        )
        self.prune(now)
        return {
            "bootId": self.boot_id,
            "startedAt": now,
            "restarted": self.restarted_during_session,
        }

    def stop(self) -> None:
        if not self.started_at:
            return
        self.record(
            "gateway.stop",
            detail={"uptimeSec": max(0, int(time.time() - self.started_at))},
        )

    # ---------- write ----------

    def record(
        self,
        kind: str,
        severity: str = "info",
        *,
        login: int = 0,
        method: str | None = None,
        duration_ms: int | None = None,
        detail: dict | None = None,
    ) -> None:
        try:
            payload = json.dumps(_clean(detail or {}), ensure_ascii=False, default=str)
            if len(payload) > MAX_DETAIL_CHARS:
                payload = json.dumps(
                    {"truncated": payload[:MAX_DETAIL_CHARS]}, ensure_ascii=False
                )
            self.store.stability_record(
                int(time.time()),
                int(login or 0),
                str(kind),
                severity if severity in SEVERITIES else "info",
                method,
                duration_ms,
                payload,
            )
        except Exception:  # noqa: BLE001 - 遥测失败不能影响交易
            pass

    def prune(self, now: int | None = None) -> int:
        current = int(now if now is not None else time.time())
        self._last_prune_day = _day_key(current)
        try:
            return int(
                self.store.stability_prune(
                    current - self.retention_days * 86400
                )
            )
        except Exception:  # noqa: BLE001
            return 0

    def _maybe_prune(self, now: int) -> None:
        day = _day_key(now)
        if day != self._last_prune_day:
            self.prune(now)

    # ---------- read ----------

    def summary(
        self,
        days: int = 7,
        login: int = 0,
        connected: bool | None = None,
        version: str = "",
    ) -> dict:
        days = max(1, min(30, int(days or 7)))
        now = int(time.time())
        self._maybe_prune(now)
        today = _midnight(datetime.fromtimestamp(now))
        first = today - timedelta(days=days - 1)
        since = int(first.timestamp())
        logins = [0, int(login)] if login else None
        # 多账户时同一天可能有多个 login，按当前账户 + 网关级事件聚合
        try:
            events = self.store.stability_query(since, now, logins=logins)
            recent = self.store.stability_recent(since, now, logins=logins, limit=20)
        except Exception:  # noqa: BLE001
            events, recent = [], []

        buckets: dict[str, dict] = {}
        for offset in range(days):
            key = (first + timedelta(days=offset)).strftime("%Y-%m-%d")
            buckets[key] = self._empty_day(key)
        command_ms: dict[str, list[int]] = {key: [] for key in buckets}
        disconnect_open: int | None = None
        totals = {
            "starts": 0,
            "restarts": 0,
            "connects": 0,
            "disconnects": 0,
            "disconnectSec": 0,
            "connectFailed": 0,
            "commands": 0,
            "errors": 0,
            "timeouts": 0,
            "unknown": 0,
            "slow": 0,
            "reconcileRuns": 0,
            "reconcileNotFound": 0,
            "reconcileNotApplied": 0,
            "reconcileSkipped": 0,
            "planFailures": 0,
            "intentsRecovered": 0,
            "intentsDropped": 0,
            "riskUnavailable": 0,
            "riskBlocked": 0,
        }
        all_ms: list[int] = []
        reasons: dict[str, int] = {}

        for event in events:
            kind = str(event.get("kind") or "")
            detail = self._detail(event)
            key = _day_key(int(event.get("ts") or now))
            bucket = buckets.get(key)
            if bucket is None:
                continue
            if kind == "gateway.start":
                bucket["starts"] += 1
                totals["starts"] += 1
            elif kind == "gateway.restart_during_session":
                bucket["restarts"] += 1
                totals["restarts"] += 1
            elif kind == "mt5.connect":
                bucket["connects"] += 1
                totals["connects"] += 1
                if disconnect_open is not None:
                    self._add_span(buckets, disconnect_open, int(event["ts"]))
                    totals["disconnectSec"] += max(0, int(event["ts"]) - disconnect_open)
                    disconnect_open = None
            elif kind == "mt5.disconnect":
                bucket["disconnects"] += 1
                totals["disconnects"] += 1
                if disconnect_open is None:
                    disconnect_open = int(event.get("ts") or now)
            elif kind == "mt5.connect_failed":
                bucket["connectFailed"] += 1
                totals["connectFailed"] += 1
            elif kind == "command":
                duration = int(event.get("duration_ms") or 0)
                bucket["commands"] += 1
                totals["commands"] += 1
                command_ms.setdefault(key, []).append(duration)
                all_ms.append(duration)
            elif kind == "command.error":
                bucket["errors"] += 1
                totals["errors"] += 1
            elif kind == "command.timeout":
                bucket["timeouts"] += 1
                totals["timeouts"] += 1
            elif kind == "command.result_unknown":
                bucket["unknown"] += 1
                totals["unknown"] += 1
            elif kind == "command.slow":
                bucket["slow"] += 1
                totals["slow"] += 1
            elif kind == "reconcile.run":
                bucket["reconcileRuns"] += 1
                totals["reconcileRuns"] += 1
                not_found = int(detail.get("notFound") or 0)
                not_applied = int(detail.get("notApplied") or 0)
                skipped = int(detail.get("skipped") or 0)
                bucket["reconcileNotFound"] += not_found
                bucket["reconcileNotApplied"] += not_applied
                totals["reconcileNotFound"] += not_found
                totals["reconcileNotApplied"] += not_applied
                totals["reconcileSkipped"] += skipped
                bucket["reconcileSkipped"] += skipped
            elif kind == "plan.step_failed":
                bucket["planFailures"] += 1
                totals["planFailures"] += 1
            elif kind == "plan.intent_recovered":
                bucket["intentsRecovered"] += 1
                totals["intentsRecovered"] += 1
            elif kind == "plan.intent_dropped":
                bucket["intentsDropped"] += 1
                totals["intentsDropped"] += 1
            elif kind == "risk.unavailable":
                bucket["riskUnavailable"] += 1
                totals["riskUnavailable"] += 1
            elif kind == "risk.blocked":
                bucket["riskBlocked"] += 1
                totals["riskBlocked"] += 1
                reason = str(detail.get("category") or "other")[:40]
                reasons[reason] = reasons.get(reason, 0) + 1

        if disconnect_open is not None:
            # 目前仍断开：把已持续时长算进来（上限到当前时间）
            self._add_span(buckets, disconnect_open, now)
            totals["disconnectSec"] += max(0, now - disconnect_open)

        for key, bucket in buckets.items():
            durations = command_ms.get(key) or []
            bucket["p50Ms"] = _percentile(durations, 50)
            bucket["p95Ms"] = _percentile(durations, 95)

        top_reasons = [
            {"reason": reason, "count": count}
            for reason, count in sorted(
                reasons.items(), key=lambda item: item[1], reverse=True
            )[:5]
        ]

        return {
            "generatedAt": now,
            "days": days,
            "timezone": "local",
            "process": {
                "version": version,
                "bootId": self.boot_id,
                "startedAt": self.started_at,
                "uptimeSec": max(0, now - self.started_at) if self.started_at else 0,
                "starts": totals["starts"],
                "restartsDuringSession": totals["restarts"],
            },
            "connection": {
                "connected": connected,
                "connects": totals["connects"],
                "disconnects": totals["disconnects"],
                "disconnectSec": totals["disconnectSec"],
                "connectFailed": totals["connectFailed"],
            },
            "commands": {
                "total": totals["commands"],
                "errors": totals["errors"],
                "timeouts": totals["timeouts"],
                "unknown": totals["unknown"],
                "slow": totals["slow"],
                "p50Ms": _percentile(all_ms, 50),
                "p95Ms": _percentile(all_ms, 95),
                "maxMs": max(all_ms) if all_ms else 0,
            },
            "reconcile": {
                "runs": totals["reconcileRuns"],
                "notFound": totals["reconcileNotFound"],
                "notApplied": totals["reconcileNotApplied"],
                "skipped": totals["reconcileSkipped"],
            },
            "plans": {
                "stepFailures": totals["planFailures"],
                "intentsRecovered": totals["intentsRecovered"],
                "intentsDropped": totals["intentsDropped"],
            },
            "risk": {
                "unavailable": totals["riskUnavailable"],
                "blocked": totals["riskBlocked"],
                "topReasons": top_reasons,
            },
            "byDay": list(buckets.values()),
            "recent": [
                {
                    "ts": int(item.get("ts") or 0),
                    "kind": str(item.get("kind") or ""),
                    "severity": str(item.get("severity") or "info"),
                    "method": item.get("method"),
                    "durationMs": item.get("duration_ms"),
                    "detail": self._detail(item),
                }
                for item in recent
            ],
        }

    # ---------- helpers ----------

    @staticmethod
    def _empty_day(key: str) -> dict:
        return {
            "day": key,
            "starts": 0,
            "restarts": 0,
            "connects": 0,
            "disconnects": 0,
            "disconnectSec": 0,
            "connectFailed": 0,
            "commands": 0,
            "errors": 0,
            "timeouts": 0,
            "unknown": 0,
            "slow": 0,
            "p50Ms": 0,
            "p95Ms": 0,
            "reconcileRuns": 0,
            "reconcileNotFound": 0,
            "reconcileNotApplied": 0,
            "reconcileSkipped": 0,
            "planFailures": 0,
            "intentsRecovered": 0,
            "intentsDropped": 0,
            "riskUnavailable": 0,
            "riskBlocked": 0,
        }

    @staticmethod
    def _detail(event: dict) -> dict:
        raw = event.get("detail")
        if not raw:
            return {}
        try:
            data = json.loads(raw) if isinstance(raw, str) else raw
        except (TypeError, ValueError):
            return {}
        return data if isinstance(data, dict) else {}

    @staticmethod
    def _add_span(buckets: dict[str, dict], start: int, end: int) -> None:
        """把断线区间按本机日界切开，分别累加到对应日期。"""
        cursor = max(0, int(start))
        end = max(cursor, int(end))
        guard = 0
        while cursor < end and guard < 400:
            guard += 1
            key = _day_key(cursor)
            bucket = buckets.get(key)
            if bucket is None:
                cursor = end
                break
            next_midnight = _midnight(
                datetime.fromtimestamp(cursor) + timedelta(days=1)
            )
            chunk_end = min(end, int(next_midnight.timestamp()))
            if chunk_end <= cursor:
                chunk_end = end
            bucket["disconnectSec"] += chunk_end - cursor
            cursor = chunk_end

    def _get_state(self, key: str) -> Any:
        try:
            return self.store.get_state(key, 0)
        except Exception:  # noqa: BLE001
            return None

    def _set_state(self, key: str, value: Any) -> None:
        try:
            self.store.set_state(key, value, 0)
        except Exception:  # noqa: BLE001
            pass
