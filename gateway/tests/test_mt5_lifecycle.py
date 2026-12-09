"""worker 生命周期：命令队列、数据库自检、自动备份、慢命令、事件发送与主循环。"""

from __future__ import annotations

import concurrent.futures
import queue
import threading
import types

import pytest

import mt5_worker
from ai import AIError
from missed import MissedError
from mt5_worker import GatewayError, Mt5Worker
from review import ReviewError
from routines import RoutineError
from worker_fakes import FakeConfig, RecordingStore, make_worker


def code(call) -> str:
    with pytest.raises(GatewayError) as exc:
        call()
    return exc.value.code


def test_提交命令与队列满(monkeypatch):
    w = make_worker(monkeypatch)
    w._queue = queue.Queue(maxsize=1)
    fut = w.submit("ping", {"n": 1})
    assert isinstance(fut, concurrent.futures.Future)
    with pytest.raises(GatewayError) as exc:
        w.submit("ping", {"n": 2})
    assert exc.value.code == "BUSY"


def test_请求补对账(monkeypatch):
    w = make_worker(monkeypatch)
    w.request_reconcile("order.place")
    assert w._needs_reconcile is True
    assert w._reconcile_reason == "order.place"


def test_数据库状态与自检(monkeypatch):
    w = make_worker(monkeypatch)
    assert w.database_status() == {"ok": None, "messages": [], "checkedAt": 0}

    w._check_database()
    assert w.database_status()["ok"] is True
    assert w.database_status()["checkedAt"] > 0

    w.store.integrity = {"ok": False, "messages": ["corrupt"]}
    w._check_database()
    assert w.database_status()["ok"] is False
    assert any(kind == "database.integrity_failed" for kind, _ in w.store.audits)

    w.store.integrity = RuntimeError("io error")
    w._check_database()
    assert w.database_status()["ok"] is False
    assert "io error" in w.database_status()["messages"][0]

    # 审计本身失败也不能让自检线程崩掉
    w.store.integrity = {"ok": False, "messages": ["x"]}

    def bad_audit(*args):
        raise OSError("disk")

    w.store.audit = bad_audit
    w._check_database()
    assert w.database_status()["ok"] is False


def test_创建备份共用锁(monkeypatch):
    calls = []

    def create_backup(store, cfg, settings, auto=False):
        calls.append((settings, auto))
        return {"name": "b.zip"}

    monkeypatch.setattr(
        mt5_worker, "exporter", types.SimpleNamespace(create_backup=create_backup)
    )
    w = make_worker(monkeypatch)
    w._create_backup({"x": 1})
    w._backup_lock = threading.Lock()
    w._create_backup(auto=True)
    assert calls == [({"x": 1}, False), (None, True)]


def test_自动备份跳过与执行(monkeypatch):
    backups = []
    pruned = []

    monkeypatch.setattr(
        mt5_worker,
        "exporter",
        types.SimpleNamespace(
            list_backups=lambda base: list(backups),
            prune_auto_backups=lambda base, keep: pruned.append(keep) or ["old.zip"],
        ),
    )
    w = make_worker(monkeypatch)
    w._create_backup = lambda settings=None, auto=False: {"name": "a.zip", "bytes": 5}

    # 24 小时内已有自动备份：跳过
    backups[:] = [{"createdAt": mt5_worker.time.time(), "auto": True}]
    w._auto_backup_once()
    assert not pruned

    # 没有自动备份：创建、清理、写审计
    backups[:] = [{"createdAt": 0, "auto": True}]
    w._auto_backup_once()
    assert pruned == [7]
    audit = [payload for kind, payload in w.store.audits if kind == "data.backup.auto"]
    assert audit and audit[0]["name"] == "a.zip"


def test_自动备份循环异常后继续(monkeypatch):
    w = make_worker(monkeypatch)

    class StopAfterOne:
        def __init__(self):
            self.calls = 0

        def is_set(self):
            self.calls += 1
            return self.calls > 1

        def wait(self, seconds):
            return False

    def boom():
        raise OSError("disk full")

    w._stop = StopAfterOne()
    w._auto_backup_once = boom
    w._auto_backup_loop()
    assert w._stop.calls == 2


def test_慢命令写审计(monkeypatch):
    w = make_worker(monkeypatch)
    w._note_command("history.get", 0.01)
    assert w._command_count == 1
    assert w._last_command["method"] == "history.get"
    assert w._slowest_command_ms == 10
    assert not any(kind == "command.slow" for kind, _ in w.store.audits)

    w._note_command("order.place", 60)
    slow = [payload for kind, payload in w.store.audits if kind == "command.slow"]
    assert slow and slow[0]["method"] == "order.place"

    def bad_audit(*args):
        raise OSError("disk")

    w.store.audit = bad_audit
    w._note_command("order.place", 60)
    assert w._command_count == 3


def _stability_events(w):
    events: list[tuple] = []
    w._stability = types.SimpleNamespace(
        record=lambda kind, severity="info", **kw: events.append((kind, severity, kw))
    )
    return events


def test_轮询命令成功时不写稳定性事件(monkeypatch):
    w = make_worker(monkeypatch)
    events = _stability_events(w)

    w._note_command("ping", 0.001)
    w._note_command("watchlist.get", 0.002)

    assert events == []
    assert w._command_count == 2
    assert w._last_command["method"] == "watchlist.get"


def test_轮询命令出错或慢仍写事件(monkeypatch):
    w = make_worker(monkeypatch)
    events = _stability_events(w)

    w._note_command("ping", 0.001, error=("TIMEOUT", "x"))
    assert [item[0] for item in events] == ["command", "command.error"]

    events.clear()
    w._note_command("trade.preview", 60)
    assert [item[0] for item in events] == ["command", "command.slow"]


def test_交易命令始终记录耗时(monkeypatch):
    w = make_worker(monkeypatch)
    events = _stability_events(w)

    w._note_command("order.place", 0.02)

    assert [item[0] for item in events] == ["command"]
    assert events[0][2]["method"] == "order.place"


def test_事件发送(monkeypatch):
    w = make_worker(monkeypatch)
    published = []

    def publish(event, data):
        published.append((event, data))

    w._publish = publish
    Mt5Worker._emit(w, "gateway", {"a": 1})
    assert published == []  # 没有事件循环

    w._loop = types.SimpleNamespace(is_closed=lambda: True)
    Mt5Worker._emit(w, "gateway", {"a": 2})
    assert published == []

    scheduled = []
    monkeypatch.setattr(
        mt5_worker.asyncio,
        "run_coroutine_threadsafe",
        lambda coro, loop: scheduled.append(coro) or types.SimpleNamespace(),
    )
    w._loop = types.SimpleNamespace(is_closed=lambda: False)
    Mt5Worker._emit(w, "gateway", {"a": 3})
    assert len(scheduled) == 1

    def boom(coro, loop):
        raise RuntimeError("loop closed")

    monkeypatch.setattr(mt5_worker.asyncio, "run_coroutine_threadsafe", boom)
    Mt5Worker._emit(w, "gateway", {"a": 4})  # 不抛异常


def test_手动对账(monkeypatch):
    w = make_worker(monkeypatch)
    assert code(lambda: w._reconcile_now({})) == "DISCONNECTED"

    w._connected = True
    w._reconcile = lambda *a, **k: {"found": 1}
    assert w._reconcile_now({}) == {"found": 1}
    assert any(kind == "reconcile.manual" for kind, _ in w.store.audits)


@pytest.mark.parametrize(
    "method,error,code_value",
    [
        ("_review_call", ReviewError("X1", "m"), "X1"),
        ("_routine_call", RoutineError("X2", "m"), "X2"),
        ("_missed_call", MissedError("X3", "m"), "X3"),
        ("_ai_call", AIError("X4", "m"), "X4"),
    ],
)
def test_领域错误转换为网关错误(monkeypatch, method, error, code_value):
    w = make_worker(monkeypatch)

    def boom():
        raise error

    assert code(lambda: getattr(w, method)(boom)) == code_value
    assert getattr(w, method)(lambda: 42) == 42


def test_主循环执行命令并补对账(monkeypatch):
    w = make_worker(monkeypatch, connected=True)
    w._queue = queue.Queue()
    w._trail_positions = lambda: None
    w._auto_breakeven = lambda: None
    w._reconcile = lambda *a, **k: {"found": 1}
    w._needs_reconcile = True
    w._reconcile_reason = "order.place"

    def dispatch(method, params):
        if method == "ok":
            return {"value": params["n"]}
        if method == "bad":
            raise GatewayError("BAD", "bad")
        raise RuntimeError("boom")

    w._dispatch = dispatch
    cancelled = concurrent.futures.Future()
    cancelled.cancel()
    ok_future = concurrent.futures.Future()
    gateway_future = concurrent.futures.Future()
    internal_future = concurrent.futures.Future()
    w._queue.put((cancelled, "skip", {}))
    w._queue.put((ok_future, "ok", {"n": 1}))
    w._queue.put((gateway_future, "bad", {}))
    w._queue.put((internal_future, "boom", {}))

    thread = threading.Thread(target=w._run, daemon=True)
    thread.start()
    w._ready.wait(2)
    assert ok_future.result(timeout=2) == {"value": 1}
    with pytest.raises(GatewayError) as exc:
        gateway_future.result(timeout=2)
    assert exc.value.code == "BAD"
    with pytest.raises(GatewayError) as exc:
        internal_future.result(timeout=2)
    assert exc.value.code == "INTERNAL"
    w._stop.set()
    thread.join(2)

    assert cancelled.cancelled()
    assert w._command_count == 3
    assert w._last_iteration_ms >= 0
    assert any(kind == "trade.reconcile_after_timeout" for kind, _ in w.store.audits)


def test_构造worker(monkeypatch, tmp_path):
    monkeypatch.setattr(mt5_worker, "mt5", types.SimpleNamespace(shutdown=lambda: None))
    cfg = FakeConfig()
    store = RecordingStore(tmp_path)
    w = Mt5Worker(cfg, store, lambda event, data: None)

    assert w._queue.maxsize == 256
    assert w._account_id == "a"
    assert w._limits["max_lot"] == 2.0
    assert w._trade_mode == "demo"
    assert w._connected is False
    assert w._state_loaded is False
    assert w._positions_primed is False
    assert w._journal.store is store
    assert w._backfill.job is None
    assert w._notifier is not None
    assert w._started_at > 0
    assert w._db_integrity is None
    assert isinstance(w._backup_lock, type(threading.Lock()))
    assert w._queue.qsize() == 0


def test_启动与停止(monkeypatch, tmp_path):
    shutdowns = []
    monkeypatch.setattr(
        mt5_worker,
        "mt5",
        types.SimpleNamespace(shutdown=lambda: shutdowns.append(1)),
    )

    def fake_run(self):
        self._ready.set()

    monkeypatch.setattr(Mt5Worker, "_run", fake_run)
    monkeypatch.setattr(Mt5Worker, "_check_database", lambda self: None)
    monkeypatch.setattr(Mt5Worker, "_auto_backup_loop", lambda self: None)

    w = Mt5Worker(FakeConfig(), RecordingStore(tmp_path), lambda event, data: None)
    w._notifier = types.SimpleNamespace(stop=lambda: None)
    w.start(object())
    assert w._ready.is_set()
    w._thread.join(2)
    assert w._thread.is_alive() is False  # fake_run 立刻返回

    w.stop()
    assert w._stop.is_set()
    assert shutdowns == [1]


def test_停止时关机异常被忽略(monkeypatch, tmp_path):
    def boom():
        raise RuntimeError("mt5 gone")

    monkeypatch.setattr(mt5_worker, "mt5", types.SimpleNamespace(shutdown=boom))
    w = Mt5Worker(FakeConfig(), RecordingStore(tmp_path), lambda event, data: None)
    w._notifier = types.SimpleNamespace(stop=lambda: None)
    w._thread = types.SimpleNamespace(join=lambda timeout: None)
    w._stop.set()
    w.stop()  # 不抛异常


def test_主循环记录轮询异常(monkeypatch):
    w = make_worker(monkeypatch, connected=True)
    w._queue = queue.Queue()
    w._trail_positions = lambda: None
    w._auto_breakeven = lambda: None

    def boom():
        raise RuntimeError("poll failed")

    w._poll_ticks = boom
    thread = threading.Thread(target=w._run, daemon=True)
    thread.start()
    w._ready.wait(2)
    for _ in range(100):
        if w._last_error:
            break
        threading.Event().wait(0.01)
    w._stop.set()
    thread.join(2)
    assert w._last_error["code"] == -1
    assert "poll failed" in w._last_error["message"]
