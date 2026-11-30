"""数据面覆盖：日志筛选/列表、导出备份、告警 CRUD 与触发、通道测试、成交列表。"""

from __future__ import annotations

import types

import pytest

import mt5_worker
import worker_data
from mt5_worker import GatewayError
from worker_fakes import make_mt5, make_worker


def info(**over):
    base = dict(
        name="EURUSD",
        description="Euro",
        digits=5,
        point=0.00001,
        trade_tick_size=0.00001,
        visible=True,
    )
    base.update(over)
    return types.SimpleNamespace(**base)


def tick(bid=1.1, ask=1.2):
    return types.SimpleNamespace(bid=bid, ask=ask, time=1_700_000_000)


def alert_row(**over):
    base = dict(
        id=1,
        symbol="EURUSD",
        kind="above",
        price=1.2,
        enabled=1,
        repeat=0,
        note="",
        triggered_at=0,
        cooldown_sec=60,
    )
    base.update(over)
    return base


def code(call) -> str:
    with pytest.raises(GatewayError) as exc:
        call()
    return exc.value.code


# ---------- 日志 ----------


def test_日志过滤器只保留有效字段(monkeypatch):
    w = make_worker(monkeypatch)
    assert w._journal_filters({"filters": "x"}) == {}
    out = w._journal_filters(
        {
            "filters": {
                "symbol": "EURUSD",
                "tag": "A",
                "result": "",
                "reviewed": 0,
                "account": "111",
                "ignored": 1,
            }
        }
    )
    assert out == {"symbol": "EURUSD", "tag": "A", "reviewed": 0, "account": 111}
    # 非法账户号直接丢弃
    assert "account" not in w._journal_filters({"filters": {"account": "abc"}})
    assert "account" not in w._journal_filters({"filters": {"account": "-1"}})


def test_日志列表默认当前账户(monkeypatch):
    w = make_worker(monkeypatch)
    w._account = {"login": 111}
    w.store.returns["account_meta_list"] = [
        {"login": 111, "label": "主账户", "currency": "USD"}
    ]
    w.store.returns["journal_list"] = [
        {"login": 111, "close_time": 10},
        {"login": 111, "close_time": 20},
    ]
    rows = w._journal_list({"days": 7, "limit": 10})
    assert [row["close_time"] for row in rows] == [20, 10]
    assert rows[0]["account_label"] == "主账户"
    assert rows[0]["account_currency"] == "USD"
    assert rows[0]["account_removed"] is False
    assert w._journal.syncs  # 连接账户先同步


def test_日志列表跨账户与已删除账户(monkeypatch):
    w = make_worker(monkeypatch)
    w._account = {"login": 111}
    w.store.returns["account_meta_logins"] = [111, 222]
    w.store.returns["account_meta_list"] = [
        {"login": 111, "label": "主账户"},
        {"login": 222, "removed_at": 1},
    ]

    def journal_list(limit, since, login, filters):
        return [{"login": login, "close_time": login}]

    w.store.returns["journal_list"] = journal_list
    rows = w._journal_list({"scope": {"mode": "logins", "logins": [111, 222]}})
    assert [row["login"] for row in rows] == [222, 111]
    assert rows[0]["account_label"] == "登录号 222"
    assert rows[0]["account_removed"] is True


def test_日志列表无当前账户时为空(monkeypatch):
    w = make_worker(monkeypatch)
    assert w._journal_list({}) == []


def test_日志列表遇到错误范围(monkeypatch):
    w = make_worker(monkeypatch)
    w._account = {"login": 111}
    assert code(lambda: w._journal_list({"scope": {"mode": "logins", "logins": []}})) == "BAD_SCOPE"
    assert code(lambda: w._journal_list({"scope": {"mode": "nope"}})) == "BAD_SCOPE"


def test_日志详情与标签(monkeypatch):
    w = make_worker(monkeypatch)
    assert code(lambda: w._journal_get({"positionId": 1})) == "NOT_FOUND"
    assert code(lambda: w._journal_tag({"positionId": 1})) == "NO_TRADE"

    w.store.returns["journal_get"] = {"positionId": 1, "tag": None}
    w.store.returns["journal_set_tag"] = lambda *a: None
    out = w._journal_tag({"positionId": 1, "tag": "  plan-A  "})
    assert out["positionId"] == 1
    assert w.store.called("journal_set_tag")[0][1][:2] == (1, "plan-A")
    assert any(kind == "journal.tag" for kind, _ in w.store.audits)


def test_日志截图校验与成功(monkeypatch):
    w = make_worker(monkeypatch)
    assert code(lambda: w._journal_shot({"positionId": 0, "data": "x"})) == "BAD_SHOT"
    assert code(lambda: w._journal_shot({"positionId": 1, "data": ""})) == "BAD_SHOT"

    class BadJournal:
        def save_shot(self, *args):
            raise ValueError("not png")

    w._journal = BadJournal()
    assert code(lambda: w._journal_shot({"positionId": 1, "data": "xx"})) == "BAD_SHOT"

    w = make_worker(monkeypatch)
    out = w._journal_shot({"positionId": 1, "data": "abcd"})
    assert out["bytes"] == 4
    assert any(kind == "journal.screenshot" for kind, _ in w.store.audits)


def test_回填接口(monkeypatch):
    w = make_worker(monkeypatch)
    assert w._backfill_start({})["running"] is True
    assert w._backfill.calls[-1] == ("start", 0, 3650)
    assert w._backfill_status({"login": 111})["login"] == 111
    assert w._backfill_cancel({"login": 111})["cancelled"] is True

    class BadBackfill:
        def start(self, login, days):
            raise ValueError("no account")

    w._backfill = BadBackfill()
    assert code(lambda: w._backfill_start({})) == "BAD_BACKFILL"


# ---------- 导出 / 备份 ----------


def test_导出按类型分派(monkeypatch):
    calls = []

    def record(name):
        def fn(*args, **kwargs):
            calls.append((name, args, kwargs))
            return {"kind": name}

        return fn

    fake = types.SimpleNamespace(
        export_journal=record("journal"),
        export_executions=record("executions"),
        export_audit=record("audit"),
        export_replay=record("replay"),
        export_settings=record("settings"),
    )
    monkeypatch.setattr(worker_data, "exporter", fake)
    w = make_worker(monkeypatch)
    w._account = {"login": 111}

    assert w._data_export({"kind": "journal", "days": 7})["kind"] == "journal"
    assert w._data_export({"kind": "executions"})["kind"] == "executions"
    assert w._data_export({"kind": "audit"})["kind"] == "audit"
    assert w._data_export({"kind": "replay"})["kind"] == "replay"
    assert w._data_export({"kind": "settings", "settings": {"a": 1}})["kind"] == "settings"
    assert [name for name, _, _ in calls] == [
        "journal",
        "executions",
        "audit",
        "replay",
        "settings",
    ]


def test_导出失败与未知类型(monkeypatch):
    def boom(*args, **kwargs):
        raise OSError("disk full")

    monkeypatch.setattr(worker_data, "exporter", types.SimpleNamespace(export_journal=boom))
    w = make_worker(monkeypatch)
    w._account = {"login": 111}
    assert code(lambda: w._data_export({"kind": "journal"})) == "EXPORT_FAILED"
    assert code(lambda: w._data_export({"kind": "nope"})) == "BAD_EXPORT"


def test_备份成功与失败(monkeypatch):
    w = make_worker(monkeypatch)
    w._create_backup = lambda settings=None: {"name": "b.zip", "bytes": 10}
    out = w._data_backup({"settings": {"x": 1}})
    assert out["name"] == "b.zip"
    assert any(kind == "data.backup" for kind, _ in w.store.audits)

    def boom(settings=None):
        raise OSError("disk full")

    w._create_backup = boom
    assert code(lambda: w._data_backup({})) == "BACKUP_FAILED"


# ---------- 告警 ----------


def test_创建告警校验(monkeypatch):
    w = make_worker(monkeypatch)
    assert code(lambda: w._alert_create({"symbol": "EURUSD", "kind": "up", "price": 1})) == "BAD_ALERT"
    assert code(lambda: w._alert_create({"symbol": "", "kind": "above", "price": 1})) == "BAD_ALERT"
    assert code(lambda: w._alert_create({"symbol": "EURUSD", "kind": "above", "price": 0})) == "BAD_ALERT"
    assert code(lambda: w._alert_create({"symbol": "EURUSD", "kind": "above", "price": 1})) == "NO_SYMBOL"


def test_创建告警成功(monkeypatch):
    w = make_worker(monkeypatch, make_mt5(symbol_info=lambda s: info()))
    w.store.returns["alert_create"] = {"id": 7}
    out = w._alert_create(
        {"symbol": "eurusd", "kind": "above", "price": 1.123456, "repeat": True, "cooldownSec": -5}
    )
    assert out == {"id": 7}
    args = w.store.called("alert_create")[0][1]
    assert args[0] == "EURUSD"
    assert args[1] == "above"
    assert args[2] == 1.12346
    assert args[4] is True
    assert args[5] == 0  # 冷却时间不为负
    assert any(kind == "alert.create" for kind, _ in w.store.audits)


def test_更新告警字段映射(monkeypatch):
    w = make_worker(monkeypatch)
    assert code(lambda: w._alert_update({"id": 1})) == "NO_ALERT"

    w.store.returns["alert_get"] = {"id": 1}
    w.store.returns["alert_update"] = {"id": 1, "kind": "below"}
    out = w._alert_update(
        {
            "id": 1,
            "kind": "below",
            "note": "n",
            "price": "1.5",
            "enabled": 0,
            "repeat": 1,
            "cooldownSec": -1,
        }
    )
    assert out["kind"] == "below"
    fields = w.store.called("alert_update")[0][1][1]
    assert fields == {
        "kind": "below",
        "note": "n",
        "price": 1.5,
        "enabled": 0,
        "repeat": 1,
        "cooldown_sec": 0,
    }
    assert any(kind == "alert.update" for kind, _ in w.store.audits)


def test_删除告警(monkeypatch):
    w = make_worker(monkeypatch)
    assert w._alert_delete({"id": 3}) == {"deleted": 3}
    assert any(kind == "alert.delete" for kind, _ in w.store.audits)


def test_测试告警负载(monkeypatch):
    w = make_worker(monkeypatch, make_mt5(
        symbol_info=lambda s: info(),
        symbol_info_tick=lambda s: tick(),
    ))
    payload = w._test_alert_payload({"symbol": "eurusd"})
    assert payload["symbol"] == "EURUSD"
    assert payload["marketPrice"] == 1.1
    assert payload["test"] is True

    # 没传品种时取第一个持仓
    w._positions = [{"symbol": "GBPUSD"}]
    assert w._test_alert_payload({})["symbol"] == "GBPUSD"

    # 终端里找不到品种时不报错，价格留空
    w2 = make_worker(monkeypatch)
    payload = w2._test_alert_payload({"symbol": "NOPE"})
    assert payload["symbol"] == "NOPE"
    assert payload["price"] == 0.0
    assert payload["marketPrice"] is None


def test_测试告警会发送并审计(monkeypatch):
    w = make_worker(monkeypatch)
    out = w._alert_test({})
    assert out["sent"] is True
    assert w._notifier.sent
    assert any(kind == "alert.test" for kind, _ in w.store.audits)


def test_告警触发与去重(monkeypatch):
    prices = {"EURUSD": 1.25}
    w = make_worker(monkeypatch, make_mt5(symbol_info_tick=lambda s: tick(prices[s])))
    w._alerts = [
        alert_row(id=1, price=1.2, kind="above"),
        alert_row(id=2, price=1.2, kind="above", enabled=0),
        alert_row(id=3, price=1.5, kind="above"),  # 还没到
        alert_row(id=4, price=1.2, kind="above", triggered_at=123),  # 非重复且已触发
        alert_row(id=5, price=1.2, kind="above", repeat=1, triggered_at=mt5_worker.time.time()),
    ]
    w._check_alerts()
    marked = [args[0] for name, args, _ in w.store.calls if name == "alert_mark_triggered"]
    assert marked == [1]
    triggered = [data["id"] for event, data in w.emitted if event == "alert"]
    assert triggered == [1]
    assert len(w._notifier.sent) == 1

    # 重复告警过了冷却期后再次触发
    w._alert_last = {}
    w._alerts = [alert_row(id=5, price=1.2, repeat=1, triggered_at=1)]
    w._check_alerts()
    assert any(name == "alert_mark_triggered" and args[0] == 5 for name, args, _ in w.store.calls)


def test_跌破告警首次命中(monkeypatch):
    prices = {"EURUSD": 1.2}
    w = make_worker(monkeypatch, make_mt5(symbol_info_tick=lambda s: tick(prices[s])))
    w._alerts = [alert_row(id=9, price=1.3, kind="below")]
    w._check_alerts()
    marked = [args[0] for name, args, _ in w.store.calls if name == "alert_mark_triggered"]
    assert marked == [9]


def test_告警没有报价时跳过(monkeypatch):
    w = make_worker(monkeypatch)
    w._alerts = [alert_row()]
    w._check_alerts()
    assert not w._notifier.sent


# ---------- 通道 ----------


def test_通道列表与保存删除(monkeypatch):
    w = make_worker(monkeypatch)
    assert w._alerts_channels_list({})["channels"] == []
    assert "schema" in w._alerts_channels_list({})

    assert code(lambda: w._alerts_channel_save({"channel": "x"})) == "BAD_CHANNEL"
    out = w._alerts_channel_save({"channel": {"type": "webhook", "name": "Hook"}})
    assert out["saved"]["id"] == "ch1"
    assert any(kind == "alert.channel.save" for kind, _ in w.store.audits)

    w.cfg.save_error = ValueError("bad")
    assert code(lambda: w._alerts_channel_save({"channel": {}})) == "BAD_CHANNEL"
    w.cfg.save_error = OSError("disk")
    assert code(lambda: w._alerts_channel_save({"channel": {}})) == "CONFIG_SAVE"

    assert code(lambda: w._alerts_channel_delete({"id": ""})) == "BAD_CHANNEL"
    w.cfg.save_error = None
    assert w._alerts_channel_delete({"id": "ch1"})["deleted"]["id"] == "ch1"
    w.cfg.save_error = OSError("disk")
    assert code(lambda: w._alerts_channel_delete({"id": "ch1"})) == "CONFIG_SAVE"


def test_通道测试的校验(monkeypatch):
    w = make_worker(monkeypatch)
    assert code(lambda: w._alerts_channel_test({"id": ""})) == "BAD_CHANNEL"
    assert code(lambda: w._alerts_channel_test({"id": "nope"})) == "NO_CHANNEL"

    w.cfg.alert_channels = [{"id": "ch1", "type": "nope"}]
    assert code(lambda: w._alerts_channel_test({"id": "ch1"})) == "BAD_CHANNEL"


def test_通道测试异步执行成功与失败(monkeypatch):
    w = make_worker(monkeypatch)

    class Target:
        label = "Hook"

        def __init__(self, fail=False):
            self.fail = fail

        def send(self, payload):
            if self.fail:
                raise RuntimeError("502")

    w._run_channel_test({"id": "ch1", "type": "webhook"}, Target(), {}, "req-1")
    assert w.emitted[-1][1]["ok"] is True
    assert w.emitted[-1][1]["requestId"] == "req-1"

    w._run_channel_test({"id": "ch1", "type": "webhook"}, Target(fail=True), {}, "req-2")
    assert w.emitted[-1][1]["ok"] is False
    assert "RuntimeError" in w.emitted[-1][1]["error"]


def test_通道测试排队会立即返回(monkeypatch):
    class FakeThread:
        def __init__(self, target=None, args=(), **kwargs):
            self.target = target
            self.args = args

        def start(self):
            self.target(*self.args)

    class Target:
        label = "Hook"

        def send(self, payload):
            return None

    monkeypatch.setattr(worker_data.threading, "Thread", FakeThread)
    monkeypatch.setattr(worker_data, "CHANNELS", {"webhook": lambda entry, store: Target()})
    w = make_worker(monkeypatch)
    w.cfg.alert_channels = [{"id": "ch1", "type": "webhook"}]
    out = w._alerts_channel_test({"id": "ch1", "requestId": "r"})
    assert out == {"queued": True, "id": "ch1"}
    assert w.emitted[-1][0] == "alertChannelTest"


# ---------- 成交 ----------


def test_成交列表过滤与映射(monkeypatch):
    deals = [
        types.SimpleNamespace(ticket=1, order=10, position_id=100, symbol="EURUSD", type=0,
                              volume=1.0, price=1.1, profit=5.0, commission=-0.5, swap=0.0,
                              time=100, comment="", magic=7, entry=0),
        types.SimpleNamespace(ticket=2, order=11, position_id=101, symbol="GBPUSD", type=1,
                              volume=2.0, price=1.2, profit=-3.0, commission=-1.0, swap=0.1,
                              time=200, comment="x", magic=7, entry=1),
    ]
    w = make_worker(monkeypatch, make_mt5(history_deals_get=lambda *a, **k: deals))
    rows = w._executions({"symbol": "EURUSD"})
    assert len(rows) == 1
    assert rows[0]["ticket"] == 1
    assert rows[0]["side"] == "buy"

    w2 = make_worker(monkeypatch, make_mt5(history_deals_get=lambda *a, **k: None))
    assert w2._executions({}) == []
