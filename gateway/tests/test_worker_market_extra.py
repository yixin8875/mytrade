"""行情侧覆盖：K 线查询分支、品种信息、自选表、订阅与 tick/bar 推送。"""

from __future__ import annotations

import types

import pytest

import mt5_worker
from mt5_worker import GatewayError
from worker_fakes import make_mt5, make_worker


def rate(t: int, o: float = 1.0, h: float = 1.2, low: float = 0.9, c: float = 1.1, v: float = 5.0):
    return {"time": t, "open": o, "high": h, "low": low, "close": c, "tick_volume": v}


def info(name: str = "EURUSD", **over):
    base = dict(
        name=name,
        description="Euro vs US Dollar",
        digits=5,
        point=0.00001,
        trade_tick_size=0.00001,
        trade_tick_value=1.0,
        trade_contract_size=100000.0,
        volume_min=0.01,
        volume_max=100.0,
        volume_step=0.01,
        trade_stops_level=0,
        trade_freeze_level=0,
        spread=12,
        trade_mode=4,
        filling_mode=0,
        visible=True,
        currency_profit="USD",
    )
    base.update(over)
    return types.SimpleNamespace(**base)


def tick(bid: float = 1.1, ask: float = 1.2, time: int = 1_700_000_000):
    return types.SimpleNamespace(bid=bid, ask=ask, time=time, time_msc=time * 1000)


def code(call) -> str:
    with pytest.raises(GatewayError) as exc:
        call()
    return exc.value.code


# ---------- history ----------


def test_历史周期不支持(monkeypatch):
    w = make_worker(monkeypatch)
    assert code(lambda: w._history({"symbol": "EURUSD", "resolution": "7"})) == "BAD_RESOLUTION"


def test_历史无数据(monkeypatch):
    w = make_worker(monkeypatch, make_mt5(
        symbol_info=lambda s: info(),
        copy_rates_from_pos=lambda *a, **k: None,
        last_error=lambda: (1, "no history"),
    ))
    assert code(lambda: w._history({"symbol": "EURUSD", "resolution": "15"})) == "NO_DATA"


def test_历史取最近K线(monkeypatch):
    rows = [rate(100), rate(200)]
    seen = {}

    def from_pos(symbol, tf, start, count):
        seen["args"] = (symbol, tf, start, count)
        return rows

    w = make_worker(monkeypatch, make_mt5(
        symbol_info=lambda s: info(),
        copy_rates_from_pos=from_pos,
    ))
    out = w._history({"symbol": "EURUSD", "resolution": "15", "count": 5})
    assert out["digits"] == 5
    assert [bar["time"] for bar in out["bars"]] == [100, 200]
    # count 下限 10
    assert seen["args"][3] == 10


def test_历史区间查询会截断到请求根数(monkeypatch):
    rows = [rate(i) for i in range(15)]
    w = make_worker(monkeypatch, make_mt5(
        symbol_info=lambda s: info(),
        copy_rates_range=lambda *a, **k: rows,
    ))
    out = w._history(
        {"symbol": "EURUSD", "resolution": "15", "count": 10, "from": 1000, "to": 2000}
    )
    assert len(out["bars"]) == 10
    assert out["bars"][0]["time"] == 5


def test_历史窗口落在休市时向前探测(monkeypatch):
    calls = {"n": 0}
    rows = [rate(900)]

    def range_get(*args, **kwargs):
        calls["n"] += 1
        if calls["n"] == 1:
            return ()
        return rows

    w = make_worker(monkeypatch, make_mt5(
        symbol_info=lambda s: info(),
        copy_rates_range=range_get,
    ))
    out = w._history(
        {"symbol": "EURUSD", "resolution": "15", "count": 10, "from": 5000, "to": 6000}
    )
    assert [bar["time"] for bar in out["bars"]] == [900]
    assert calls["n"] >= 2


def test_历史探测耗尽后返回空(monkeypatch):
    w = make_worker(monkeypatch, make_mt5(
        symbol_info=lambda s: info(),
        copy_rates_range=lambda *a, **k: (),
    ))
    out = w._history(
        {"symbol": "EURUSD", "resolution": "15", "count": 10, "from": 5000, "to": 6000}
    )
    assert out["bars"] == []


def test_历史月线倍数会聚合(monkeypatch):
    # 2024-01、2024-02、2024-03 三个月线 -> 一根 3M
    rows = [
        rate(1704067200, 1.0, 1.5, 0.8, 1.2),
        rate(1706745600, 1.2, 1.6, 1.0, 1.4),
        rate(1709251200, 1.4, 1.9, 1.3, 1.8),
    ]
    w = make_worker(monkeypatch, make_mt5(
        symbol_info=lambda s: info(),
        copy_rates_from_pos=lambda *a, **k: rows,
    ))
    out = w._history({"symbol": "EURUSD", "resolution": "3M", "count": 20})
    assert len(out["bars"]) == 1
    bar = out["bars"][0]
    assert bar["open"] == 1.0
    assert bar["close"] == 1.8
    assert bar["high"] == 1.9
    assert bar["volume"] == 15.0


def test_历史区间异常按无数据处理(monkeypatch):
    def boom(*args, **kwargs):
        raise OSError("range failed")

    w = make_worker(monkeypatch, make_mt5(
        symbol_info=lambda s: info(),
        copy_rates_range=boom,
    ))
    out = w._history({"symbol": "EURUSD", "resolution": "15", "count": 10, "to": 6000})
    assert out["bars"] == []


# ---------- 品种 ----------


def test_确保品种会尝试加入报价(monkeypatch):
    hidden = info(visible=False)
    visible = info(visible=True)
    state = {"selected": 0}

    def symbol_info(name):
        return visible if state["selected"] else hidden

    def select(name, flag):
        state["selected"] = 1
        return True

    w = make_worker(monkeypatch, make_mt5(symbol_info=symbol_info, symbol_select=select))
    assert w._ensure_symbol("EURUSD") is visible


def test_加入报价失败报错(monkeypatch):
    w = make_worker(monkeypatch, make_mt5(
        symbol_info=lambda s: info(visible=False),
        symbol_select=lambda *a: False,
    ))
    assert code(lambda: w._ensure_symbol("EURUSD")) == "SYMBOL_SELECT"


def test_品种不存在(monkeypatch):
    w = make_worker(monkeypatch)
    assert code(lambda: w._ensure_symbol("NOPE")) == "BAD_SYMBOL"
    assert code(lambda: w._symbol_info({"symbol": "NOPE"})) == "BAD_SYMBOL"


def test_未连接时不能列品种(monkeypatch):
    w = make_worker(monkeypatch)
    assert code(lambda: w._symbols_list({})) == "DISCONNECTED"


def test_品种列表的过滤与排序(monkeypatch):
    rows = [
        info("ZZZ", visible=False, description="Other"),
        info("EURUSD", visible=True),
        info("GBPUSD", visible=True, description="Pound"),
    ]
    w = make_worker(monkeypatch, make_mt5(symbols_get=lambda: rows))
    w._connected = True
    out = w._symbols_list({"query": "usd", "limit": 1})
    assert [item["name"] for item in out] == ["EURUSD"]
    assert [item["name"] for item in w._symbols_list({})][0] == "EURUSD"


def test_品种列表读取失败(monkeypatch):
    w = make_worker(monkeypatch, make_mt5(symbols_get=lambda: None))
    w._connected = True
    assert code(lambda: w._symbols_list({})) == "MT5_ERROR"


def test_品种负载的默认字段(monkeypatch):
    w = make_worker(monkeypatch)
    w._account = {"marginMode": "hedging"}
    payload = w._symbol_payload(info(spread=12.4))
    assert payload["tickSize"] == 0.00001
    assert payload["contractSize"] == 100000.0
    assert payload["spreadPoints"] == 12
    assert payload["marginMode"] == "hedging"
    assert payload["currency"] == "USD"


def test_品种负载容忍缺失可选字段(monkeypatch):
    w = make_worker(monkeypatch)
    bare = types.SimpleNamespace(
        name="XAUUSD",
        description="",
        digits=2,
        point=0.01,
        volume_min=0.01,
        volume_max=10.0,
        volume_step=0.01,
        spread=0,
        trade_mode=4,
        filling_mode=0,
        visible=True,
        currency_profit=None,
    )
    payload = w._symbol_payload(bare)
    assert payload["description"] == "XAUUSD"
    assert payload["tickValue"] == 0.0
    assert payload["tickSize"] == 0.0
    assert payload["currency"] == "USD"
    assert payload["marginMode"] == "netting"


# ---------- 自选表 ----------


def test_自选表按参数取价(monkeypatch):
    w = make_worker(monkeypatch, make_mt5(
        symbol_info=lambda s: info(s),
        symbol_info_tick=lambda s: tick(1.1, 1.2),
        copy_rates_from_pos=lambda *a, **k: [rate(1), rate(2, o=1.0)],
    ))
    w._positions = [{"symbol": "EURUSD"}]
    out = w._watchlist({"symbols": ["eurusd"]})
    assert out[0]["symbol"] == "EURUSD"
    assert out[0]["hasPosition"] is True
    assert out[0]["changePct"] == 10.0


def test_自选表回退到持久化列表(monkeypatch):
    w = make_worker(monkeypatch, make_mt5(
        symbol_info=lambda s: info(s),
        symbol_info_tick=lambda s: tick(),
        copy_rates_from_pos=lambda *a, **k: None,
    ))
    w.store.state[("watchlist", 0)] = ["GBPUSD"]
    out = w._watchlist({})
    assert out[0]["symbol"] == "GBPUSD"
    assert out[0]["changePct"] is None


def test_自选表回退到可见品种(monkeypatch):
    rows = [info("AAA", visible=False), info("BBB"), info("CCC")]
    w = make_worker(monkeypatch, make_mt5(
        symbols_get=lambda: rows,
        symbol_info=lambda s: info(s),
        symbol_info_tick=lambda s: tick() if s != "CCC" else None,
        copy_rates_from_pos=lambda *a, **k: None,
    ))
    out = w._watchlist({})
    assert [item["symbol"] for item in out] == ["BBB"]


def test_自选表写入会规范化(monkeypatch):
    w = make_worker(monkeypatch)
    out = w._watchlist_set({"symbols": [" eurusd ", "", "gbpusd"]})
    assert out == {"symbols": ["EURUSD", "GBPUSD"]}
    assert w.store.state[("watchlist", 0)] == ["EURUSD", "GBPUSD"]


def test_日开盘价缓存与异常(monkeypatch):
    calls = {"n": 0}

    def from_pos(*args, **kwargs):
        calls["n"] += 1
        return [rate(1), rate(2, o=1.5)]

    w = make_worker(monkeypatch, make_mt5(copy_rates_from_pos=from_pos))
    assert w._day_open("EURUSD") == 1.5
    assert w._day_open("EURUSD") == 1.5
    assert calls["n"] == 1

    w2 = make_worker(monkeypatch, make_mt5(copy_rates_from_pos=lambda *a, **k: None))
    assert w2._day_open("EURUSD") == 0.0


# ---------- 订阅与推送 ----------


def test_报价订阅按引用计数(monkeypatch):
    emitted = []
    w = make_worker(monkeypatch, make_mt5(symbol_info_tick=lambda s: tick()))
    w._emit = lambda event, data: emitted.append((event, data))
    assert w._quotes_subscribe({"symbols": ["EURUSD"]}) == {"subscribed": ["EURUSD"]}
    w._quotes_subscribe({"symbols": ["EURUSD"]})
    assert w._subs["EURUSD"] == 2
    assert w._quotes_unsubscribe({"symbols": ["EURUSD"]}) == {"subscribed": ["EURUSD"]}
    assert w._quotes_unsubscribe({"symbols": ["EURUSD"]}) == {"subscribed": []}
    assert len(emitted) == 2


def test_K线订阅校验与成功(monkeypatch):
    w = make_worker(monkeypatch, make_mt5(
        symbol_info=lambda s: info(),
        copy_rates_from_pos=lambda *a, **k: [rate(60), rate(120)],
    ))
    assert code(lambda: w._bars_subscribe({"symbol": "EURUSD", "resolution": "3M"})) == "BAD_RESOLUTION"
    assert code(lambda: w._bars_subscribe({"symbol": "EURUSD", "resolution": "7"})) == "BAD_RESOLUTION"
    assert w._bars_subscribe({"symbol": "EURUSD", "resolution": "1"}) == {
        "symbol": "EURUSD",
        "resolution": "1",
    }
    # 已订阅直接返回，不再取数据
    assert w._bars_subscribe({"symbol": "EURUSD", "resolution": "1"})["symbol"] == "EURUSD"
    assert w._bars_unsubscribe({"symbol": "EURUSD", "resolution": "1"}) == {"ok": True}
    assert w._bar_subs == {}


def test_K线订阅按订阅者计数(monkeypatch):
    w = make_worker(monkeypatch, make_mt5(
        symbol_info=lambda s: info(),
        copy_rates_from_pos=lambda *a, **k: [rate(60), rate(120)],
    ))
    chart_a = {"symbol": "EURUSD", "resolution": "1", "subscriber": "chart-a"}
    chart_b = {"symbol": "EURUSD", "resolution": "1", "subscriber": "chart-b"}
    assert w._bars_subscribe(chart_a)["symbol"] == "EURUSD"
    w._bars_subscribe(chart_b)
    # 同一订阅者重连后重发订阅：幂等，不重复计数
    w._bars_subscribe(chart_a)
    assert w._bar_subs[("EURUSD", "1")]["subscribers"] == {"chart-a", "chart-b"}

    # 一张图切周期只影响它自己，另一张图继续收推送
    w._bars_unsubscribe({"symbol": "EURUSD", "resolution": "1", "subscriber": "chart-a"})
    assert ("EURUSD", "1") in w._bar_subs
    assert w._bar_subs[("EURUSD", "1")]["subscribers"] == {"chart-b"}

    w._bars_unsubscribe(chart_b)
    assert w._bar_subs == {}


def test_K线退订兼容没有订阅者集合的旧状态(monkeypatch):
    w = make_worker(monkeypatch)
    w._bar_subs[("EURUSD", "1")] = {
        "bar": {"time": 60, "open": 1.0, "high": 1.0, "low": 1.0, "close": 1.0, "volume": 1.0},
        "last_push": 0.0,
    }
    assert w._bars_unsubscribe({"symbol": "EURUSD", "resolution": "1"}) == {"ok": True}
    assert w._bar_subs == {}


def test_K线订阅无数据(monkeypatch):
    w = make_worker(monkeypatch, make_mt5(
        symbol_info=lambda s: info(),
        copy_rates_from_pos=lambda *a, **k: None,
    ))
    assert code(lambda: w._bars_subscribe({"symbol": "EURUSD", "resolution": "1"})) == "NO_DATA"


def test_轮询tick会推送报价并按MT5更新K线(monkeypatch):
    emitted = []
    w = make_worker(monkeypatch, make_mt5(
        symbol_info_tick=lambda s: tick(1.1, 1.2, 120),
        copy_rates_from_pos=lambda *a, **k: [rate(120, o=1.1, h=1.2, low=1.1, c=1.1, v=7)],
    ))
    w._emit = lambda event, data: emitted.append((event, data))
    w._poll_ticks()
    assert emitted == []

    w._subs = {"EURUSD": 1}
    w._bar_subs = {
        ("EURUSD", "1"): {
            "bar": {"time": 60, "open": 1.0, "high": 1.0, "low": 1.0, "close": 1.0, "volume": 1.0},
            "last_push": 0.0,
        }
    }
    w._poll_ticks()
    kinds = [event for event, _ in emitted]
    assert "tick" in kinds
    assert "bar" in kinds
    bar = next(data["bar"] for event, data in emitted if event == "bar")
    assert bar == {"time": 120, "open": 1.1, "high": 1.2, "low": 1.1, "close": 1.1, "volume": 7.0}


def test_实时K线成交量取MT5而非轮询次数(monkeypatch):
    emitted = []
    w = make_worker(monkeypatch, make_mt5(
        copy_rates_from_pos=lambda *a, **k: [rate(60, o=1.0, h=1.5, low=0.9, c=1.4, v=37)],
    ))
    w._emit = lambda event, data: emitted.append((event, data))
    state = {
        "bar": {"time": 60, "open": 1.0, "high": 1.2, "low": 0.9, "close": 1.0, "volume": 3.0},
        "last_push": 0.0,
    }
    w._update_bar("EURUSD", "1", state)
    assert state["bar"] == {
        "time": 60,
        "open": 1.0,
        "high": 1.5,
        "low": 0.9,
        "close": 1.4,
        "volume": 37.0,
    }
    assert len(emitted) == 1

    # 同一根 K 线再轮询一次：成交量仍是 MT5 的值，不会 +1
    state["last_push"] = 0.0
    w._update_bar("EURUSD", "1", state)
    assert state["bar"]["volume"] == 37.0
    assert len(emitted) == 2


def test_实时K线休市不增长(monkeypatch):
    w = make_worker(monkeypatch, make_mt5(
        copy_rates_from_pos=lambda *a, **k: [rate(60, v=5)],
    ))
    w._emit = lambda *a: None
    state = {
        "bar": {"time": 60, "open": 1.0, "high": 1.0, "low": 1.0, "close": 1.0, "volume": 5.0},
        "last_push": 0.0,
    }
    for _ in range(5):
        state["last_push"] = 0.0
        w._update_bar("EURUSD", "1", state)
    assert state["bar"]["volume"] == 5.0


def test_实时K线节流与时间倒退(monkeypatch):
    calls: list[int] = []

    def fetch(*_a, **_k):
        calls.append(1)
        # 第三次读到更早的 K 线，模拟 MT5 短暂返回旧数据
        return [rate(59, v=3)] if len(calls) == 3 else [rate(60, v=4)]

    w = make_worker(monkeypatch, make_mt5(copy_rates_from_pos=fetch))
    w._emit = lambda *a: None
    state = {
        "bar": {"time": 60, "open": 1.0, "high": 1.0, "low": 1.0, "close": 1.0, "volume": 1.0},
        "last_push": 0.0,
    }
    w._update_bar("EURUSD", "1", state)
    assert state["bar"]["time"] == 60
    assert state["bar"]["volume"] == 4.0

    # 0.25s 窗口内不重复读取 MT5
    w._update_bar("EURUSD", "1", state)
    assert len(calls) == 1

    # 窗口到期后可再读；MT5 返回更早的 K 线时忽略，保持当前值
    state["last_push"] = 0.0
    w._update_bar("EURUSD", "1", state)
    assert len(calls) == 2
    state["last_push"] = 0.0
    w._update_bar("EURUSD", "1", state)
    assert len(calls) == 3
    assert state["bar"]["time"] == 60
    assert state["bar"]["volume"] == 4.0


def test_实时K线无数据保持原值(monkeypatch):
    emitted: list[str] = []
    w = make_worker(monkeypatch)  # copy_rates_from_pos 默认返回 None
    w._emit = lambda event, data: emitted.append(event)
    state = {
        "bar": {"time": 60, "open": 1.0, "high": 1.0, "low": 1.0, "close": 1.0, "volume": 3.0},
        "last_push": 0.0,
    }
    w._update_bar("EURUSD", "1", state)
    assert state["bar"]["volume"] == 3.0
    assert emitted == []


def test_错过机会K线的异常处理(monkeypatch):
    w = make_worker(monkeypatch, make_mt5(
        symbol_info=lambda s: info(),
        copy_rates_range=lambda *a, **k: [rate(1)],
    ))
    assert w._missed_bars("EURUSD", 1, 2)[0]["time"] == 1

    def boom(*args, **kwargs):
        raise OSError("no data")

    w2 = make_worker(monkeypatch, make_mt5(
        symbol_info=lambda s: info(),
        copy_rates_range=boom,
    ))
    assert w2._missed_bars("EURUSD", 1, 2) == []


def test_界面模板副本读写(monkeypatch):
    w = make_worker(monkeypatch)
    assert w._dispatch("ui.templates.get", {}) == {"activeId": "", "list": []}

    saved = w._dispatch(
        "ui.templates.set",
        {"activeId": "t1", "list": [{"id": "t1", "name": "1%1R"}, "junk"]},
    )
    assert saved == {"activeId": "t1", "count": 1}
    assert w._dispatch("ui.templates.get", {}) == {
        "activeId": "t1",
        "list": [{"id": "t1", "name": "1%1R"}],
    }


def test_界面快照只收mytrade字符串键(monkeypatch):
    w = make_worker(monkeypatch)
    out = w._dispatch(
        "ui.snapshot.set",
        {"snapshot": {"mytrade.templates": "{}", "other": "x", "mytrade.theme": 3}},
    )

    assert out == {"keys": 1}
    assert w._dispatch("ui.snapshot.get", {}) == {"mytrade.templates": "{}"}


def test_空界面快照不覆盖网关副本(monkeypatch):
    w = make_worker(monkeypatch)
    w._dispatch("ui.snapshot.set", {"snapshot": {"mytrade.templates": "{}"}})

    out = w._dispatch("ui.snapshot.set", {"snapshot": {"mytrade.theme": '"dark"'}})

    assert out == {"keys": 0, "skipped": True}
    assert w._dispatch("ui.snapshot.get", {}) == {"mytrade.templates": "{}"}


def test_界面快照格式错误(monkeypatch):
    w = make_worker(monkeypatch)
    with pytest.raises(GatewayError):
        w._dispatch("ui.snapshot.set", {"snapshot": []})


def test_自动备份带上界面快照(monkeypatch):
    seen = []
    w = make_worker(monkeypatch)
    w.store.set_state("ui.snapshot", {"mytrade.templates": "{}"})
    monkeypatch.setattr(mt5_worker.exporter, "list_backups", lambda base: [])
    monkeypatch.setattr(mt5_worker.exporter, "prune_auto_backups", lambda base, keep: [])
    w._create_backup = lambda settings=None, auto=False: seen.append((settings, auto)) or {
        "name": "a.zip",
        "bytes": 5,
    }

    w._auto_backup_once()

    assert seen == [({"mytrade.templates": "{}"}, True)]
