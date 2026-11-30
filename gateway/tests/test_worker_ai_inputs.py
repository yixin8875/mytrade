"""worker 侧 AI 入参聚合：持仓快照、近期统计、行情/多周期上下文与到期回看。"""

from __future__ import annotations

import types

import pytest

import mt5_worker
from mt5_worker import GatewayError, Mt5Worker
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


def tick(bid=1.2, ask=1.3):
    return types.SimpleNamespace(bid=bid, ask=ask, time=1_700_000_000)


def bar(t=60, close=1.1):
    return {"time": t, "open": 1.0, "high": 1.2, "low": 0.9, "close": close, "tick_volume": 3.0}


def position(**over):
    base = dict(
        ticket=1,
        symbol="EURUSD",
        side="buy",
        volume=1.0,
        openPrice=1.0,
        sl=0.9,
        tp=1.5,
        openTime=1_700_000_000,
    )
    base.update(over)
    return base


def code(call) -> str:
    try:
        call()
    except GatewayError as exc:
        return exc.code
    raise AssertionError("expected GatewayError")


# ---------- 品种解析 ----------


def test_品种可以从多个入口推断():
    assert Mt5Worker._ai_symbol({"symbol": " eurusd "}) == "eurusd"
    assert Mt5Worker._ai_symbol({"plan": {"symbol": "GBPUSD"}}) == "GBPUSD"
    assert Mt5Worker._ai_symbol({"position": {"symbol": "USDJPY"}}) == "USDJPY"
    assert Mt5Worker._ai_symbol({"alert": {"symbol": "XAUUSD"}}) == "XAUUSD"
    assert Mt5Worker._ai_symbol({}) == ""


# ---------- 持仓快照 ----------


def test_持仓快照计算R与时长(monkeypatch):
    w = make_worker(monkeypatch, make_mt5(symbol_info_tick=lambda s: tick(1.2, 0.9)))
    now = int(mt5_worker.time.time())
    w._positions = [
        position(openTime=now - 600),
        position(ticket=2, side="sell", openPrice=1.0, sl=1.1),
        position(ticket=3, side=""),  # 无效方向跳过
        position(ticket=4, sl=0),
    ]
    rows, total = w._ai_positions_snapshot()
    assert len(rows) == 3
    assert rows[0]["r"] == pytest.approx(2.0)
    assert rows[1]["r"] == pytest.approx(1.0)
    assert rows[2]["r"] is None
    assert total == pytest.approx(3.0)
    assert rows[0]["durationMin"] == 10


def test_持仓快照没有报价时用开仓价(monkeypatch):
    w = make_worker(monkeypatch)
    w._positions = [position()]
    rows, total = w._ai_positions_snapshot()
    assert rows[0]["current"] == 1.0
    assert rows[0]["r"] == 0.0
    assert total == 0.0


# ---------- 近期统计 ----------


def test_近期统计(monkeypatch):
    w = make_worker(monkeypatch)
    w._account = {"login": 111}
    w.store.returns["journal_list"] = [
        {"symbol": "EURUSD", "profit": 10.0, "risk": 5.0, "tag": "A"},
        {"symbol": "EURUSD", "profit": -5.0, "risk": 5.0, "tag": "A"},
        {"symbol": "EURUSD", "profit": 4.0, "risk": 0, "tag": ""},
        {"symbol": "GBPUSD", "profit": 99.0, "risk": 1.0, "tag": "B"},
    ]
    out = w._ai_recent("EURUSD")
    assert out["symbolTrades"] == 3
    assert out["symbolWinRate"] == 0.67
    assert out["symbolNetR"] == 1.0
    assert out["topTags"][0] == {"tag": "A", "netR": 1.0}


def test_近期统计无记录(monkeypatch):
    w = make_worker(monkeypatch)
    w.store.returns["journal_list"] = []
    assert w._ai_recent("EURUSD") is None


# ---------- 行情上下文 ----------


def test_行情上下文缺少品种(monkeypatch):
    w = make_worker(monkeypatch)
    assert code(lambda: w._ai_market_input({})) == "BAD_SYMBOL"


def test_行情上下文回放时间无效(monkeypatch):
    w = make_worker(monkeypatch)
    w._ensure_symbol = lambda symbol: info()
    assert code(lambda: w._ai_market_input({"symbol": "EURUSD", "replayAsOf": "x"})) == "BAD_REPLAY"


def test_行情上下文没有K线(monkeypatch):
    w = make_worker(monkeypatch, make_mt5(
        symbol_info=lambda s: info(),
        copy_rates_from_pos=lambda *a, **k: (),
    ))
    assert code(lambda: w._ai_market_input({"symbol": "EURUSD"})) == "NO_DATA"


def test_行情上下文走回放(monkeypatch):
    w = make_worker(monkeypatch, make_mt5(
        symbol_info=lambda s: info(),
        copy_rates_from_pos=lambda *a, **k: [bar(60, 1.1)],
        copy_rates_range=lambda *a, **k: [bar(60, 1.1)],
        symbol_info_tick=lambda s: tick(),
    ))
    out = w._ai_market_input(
        {"symbol": "EURUSD", "timeframe": "15", "replayAsOf": 1_700_000_000}
    )
    assert out["replayAsOf"] == 1_700_000_000
    assert out["tick"] == {"bid": 1.1, "ask": 1.1}
    assert out["recent"] is None
    assert out["positions"] == []


def test_行情上下文实时带报价与近期统计(monkeypatch):
    w = make_worker(monkeypatch, make_mt5(
        symbol_info=lambda s: info(),
        copy_rates_from_pos=lambda *a, **k: [bar(60, 1.1)],
        symbol_info_tick=lambda s: tick(),
    ))
    w._account = {"login": 111}
    w.store.returns["journal_list"] = [
        {"symbol": "EURUSD", "profit": 1.0, "risk": 1.0, "tag": ""}
    ]
    w._positions = [position()]
    out = w._ai_market_input({"symbol": "EURUSD"})
    assert out["tick"] == {"bid": 1.2, "ask": 1.3}
    assert out["recent"]["symbolTrades"] == 1
    assert len(out["positions"]) == 1
    assert out["asOf"] > 0


def test_多周期上下文(monkeypatch):
    w = make_worker(monkeypatch, make_mt5(
        symbol_info=lambda s: info(),
        copy_rates_from_pos=lambda *a, **k: [bar(60, 1.1)],
        copy_rates_range=lambda *a, **k: [bar(60, 1.1)],
        symbol_info_tick=lambda s: None,
    ))
    out = w._ai_view_input({"symbol": "EURUSD", "timeframe": "15"})
    assert set(out["bars"]) == {"5", "15", "60", "240"}
    assert "tick" not in out  # 没有报价时不伪造

    replay = w._ai_view_input({"symbol": "EURUSD", "replayAsOf": 1_700_000_000})
    assert replay["tick"] == {"bid": 1.1, "ask": 1.1}
    assert replay["asOf"] == 1_700_000_000


def test_多周期上下文缺少品种或无数据(monkeypatch):
    w = make_worker(monkeypatch)
    assert code(lambda: w._ai_view_input({})) == "BAD_SYMBOL"

    w._ai_symbol = lambda p: "EURUSD"
    w._ensure_symbol = lambda symbol: info()
    assert code(lambda: w._ai_view_input({"symbol": "EURUSD", "replayAsOf": "x"})) == "BAD_REPLAY"

    w2 = make_worker(monkeypatch, make_mt5(
        symbol_info=lambda s: info(),
        copy_rates_from_pos=lambda *a, **k: (),
    ))
    assert code(lambda: w2._ai_view_input({"symbol": "EURUSD"})) == "NO_DATA"


# ---------- 到期回看 ----------


def test_到期回看只取到期的并跳过失败品种(monkeypatch):
    now = int(mt5_worker.time.time())
    w = make_worker(monkeypatch)
    w._account = {"login": 111}
    w._server_offset = 7200
    w.store.returns["ai_views_pending"] = [
        {"id": 1, "symbol": "EURUSD", "timeframe": "15", "created_at": now - 10_000, "horizon_bars": 1},
        {"id": 2, "symbol": "GBPUSD", "timeframe": "15", "created_at": now, "horizon_bars": 100},
        {"id": 3, "symbol": "USDJPY", "timeframe": "15", "created_at": now - 10_000, "horizon_bars": 1},
    ]

    def history(params):
        if params["symbol"] == "USDJPY":
            raise RuntimeError("no data")
        return {"bars": [{"close": 1.25}]}

    w._history = history
    seen = {}

    class FakeAI:
        def views(self, p, login, offset, quotes=None):
            seen.update({"login": login, "offset": offset, "quotes": quotes})
            return {"ok": True}

    w._ai = FakeAI()
    assert w._ai_views({}) == {"ok": True}
    assert seen["login"] == 111
    assert seen["offset"] == 7200
    assert seen["quotes"] == [{"id": 1, "close": 1.25}]
