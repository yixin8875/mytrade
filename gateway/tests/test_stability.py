"""稳定性观测：事件落库、按本机日聚合、断线配对、保留期清理。"""

import json
import time
from datetime import datetime

from stability import Stability
from store import Store


def day_key(ts: int) -> str:
    return datetime.fromtimestamp(ts).strftime("%Y-%m-%d")


def test_写入读取按时间与账户过滤(tmp_path):
    store = Store(tmp_path)
    now = int(time.time())
    store.stability_record(now - 100, 777, "command", "info", "order.place", 120, "{}")
    store.stability_record(now - 50, 888, "command", "info", "order.place", 90, "{}")
    store.stability_record(now + 50, 777, "command", "info", "order.place", 90, "{}")
    store.stability_record(now - 10, 777, "mt5.disconnect", "warn", None, None, "{}")

    rows = store.stability_query(now - 200, now, logins=[777])

    assert [row["kind"] for row in rows] == ["command", "mt5.disconnect"]
    recent = store.stability_recent(now - 200, now, logins=[777])
    assert [row["kind"] for row in recent] == ["mt5.disconnect"]


def test_保留期清理只删旧事件(tmp_path):
    store = Store(tmp_path)
    now = int(time.time())
    store.stability_record(now - 10 * 86400, 1, "command", "info")
    store.stability_record(now - 100 * 86400, 1, "command", "info")

    removed = store.stability_prune(now - 90 * 86400)

    assert removed == 1
    assert len(store.stability_query(0, now)) == 1


def test_汇总按本机日聚合并配对断线(tmp_path):
    store = Store(tmp_path)
    now = int(time.time())
    recorder = Stability(store, 90)
    recorder.record("mt5.disconnect", "warn", login=777, detail={"reason": "掉线"})
    recorder.record("mt5.connect", login=777, duration_ms=40)
    recorder.record("command", login=777, method="order.place", duration_ms=100)
    recorder.record("command", login=777, method="order.place", duration_ms=300)
    recorder.record("command.error", "warn", login=777, method="order.place")
    recorder.record("risk.blocked", login=777, detail={"category": "daily_loss"})
    recorder.record("risk.blocked", login=777, detail={"category": "daily_loss"})
    recorder.record("plan.intent_recovered", login=777, detail={"ticket": 11})

    summary = recorder.summary(days=7, login=777, connected=True, version="0.9.16")

    assert summary["timezone"] == "local"
    assert summary["days"] == 7
    assert summary["process"]["version"] == "0.9.16"
    assert summary["connection"]["connected"] is True
    assert summary["connection"]["connects"] == 1
    assert summary["connection"]["disconnects"] == 1
    assert summary["connection"]["connectFailed"] == 0
    assert summary["connection"]["disconnectSec"] >= 0
    assert summary["commands"] == {
        "total": 2,
        "errors": 1,
        "timeouts": 0,
        "unknown": 0,
        "slow": 0,
        "p50Ms": 100,
        "p95Ms": 300,
        "maxMs": 300,
    }
    assert summary["risk"]["blocked"] == 2
    assert summary["risk"]["topReasons"] == [{"reason": "daily_loss", "count": 2}]
    assert summary["plans"]["intentsRecovered"] == 1
    assert len(summary["byDay"]) == 7
    assert summary["byDay"][-1]["day"] == day_key(now)
    # recent 只收 warn/error：risk.blocked 是 info，不会出现在这里
    assert [item["kind"] for item in summary["recent"]] == [
        "command.error",
        "mt5.disconnect",
    ]


def test_按日聚合把跨日事件放进不同日期(tmp_path):
    store = Store(tmp_path)
    now = int(time.time())
    recorder = Stability(store, 90)
    recorder.record("command", login=1, duration_ms=50)
    yesterday = now - 86400
    store.stability_record(yesterday, 1, "command", "info", None, 10, "{}")

    summary = recorder.summary(days=2, login=1)
    buckets = {item["day"]: item for item in summary["byDay"]}

    assert buckets[day_key(now)]["commands"] == 1
    assert buckets[day_key(yesterday)]["commands"] == 1
    assert buckets[day_key(yesterday)]["p50Ms"] == 10


def test_仍处于断开状态时计入已持续时长(tmp_path):
    store = Store(tmp_path)
    recorder = Stability(store, 90)
    recorder.record("mt5.disconnect", "warn", login=1)

    summary = recorder.summary(days=1, login=1, connected=False)

    assert summary["connection"]["disconnects"] == 1
    assert summary["connection"]["disconnectSec"] >= 0


def test_同一父进程重启会被标记(tmp_path):
    store = Store(tmp_path)
    first = Stability(store, 90)
    first.start_run("0.9.16", parent_pid=4321)

    second = Stability(store, 90)
    second.start_run("0.9.16", parent_pid=4321)
    summary = second.summary(days=1)

    assert summary["process"]["restartsDuringSession"] == 1
    assert any(item["kind"] == "gateway.restart_during_session" for item in summary["recent"])


def test_不同父进程启动不算重启(tmp_path):
    store = Store(tmp_path)
    first = Stability(store, 90)
    first.start_run("0.9.16", parent_pid=1111)

    second = Stability(store, 90)
    second.start_run("0.9.16", parent_pid=2222)
    summary = second.summary(days=1)

    assert summary["process"]["restartsDuringSession"] == 0
    assert summary["process"]["starts"] == 2


def test_detail会限长限深(tmp_path):
    store = Store(tmp_path)
    recorder = Stability(store, 90)
    recorder.record(
        "command.error",
        "warn",
        detail={"message": "x" * 5000, "nested": {"a": {"b": {"c": {"d": 1}}}}},
    )

    rows = store.stability_query(0, int(time.time()) + 1)
    payload = rows[-1]["detail"]
    detail = json.loads(payload)

    assert len(payload) <= 2000
    if "truncated" not in detail:
        assert len(detail["message"]) == 200
        assert detail["nested"]["a"]["b"]["c"] is None


def test_存储异常时汇总降级为空(tmp_path):
    class Broken:
        def stability_query(self, *args, **kwargs):
            raise RuntimeError("db gone")

        def stability_recent(self, *args, **kwargs):
            raise RuntimeError("db gone")

        def stability_prune(self, *args, **kwargs):
            raise RuntimeError("db gone")

        def get_state(self, *args, **kwargs):
            raise RuntimeError("db gone")

        def set_state(self, *args, **kwargs):
            raise RuntimeError("db gone")

    recorder = Stability(Broken(), 90)
    recorder.record("command", login=1)  # 不抛异常

    summary = recorder.summary(days=7, login=1)

    assert summary["commands"]["total"] == 0
    assert summary["recent"] == []
