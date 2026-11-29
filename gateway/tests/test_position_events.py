"""持仓快照差异 → 成交/平仓事件（前端提示音的数据源）。"""

import types

import pytest

import mt5_worker
from mt5_worker import Mt5Worker


def position(
    ticket: int = 101,
    symbol: str = "XAUUSD",
    side: str = "buy",
    volume: float = 0.1,
    price: float = 3980.5,
) -> dict:
    return {
        "ticket": ticket,
        "symbol": symbol,
        "side": side,
        "volume": volume,
        "openPrice": price,
    }


def deal(
    ticket: int = 9001,
    *,
    entry: int = 1,
    reason: int = 5,
    price: float = 3995.0,
    profit: float = 12.3,
) -> types.SimpleNamespace:
    return types.SimpleNamespace(
        ticket=ticket,
        entry=entry,
        type=0,
        reason=reason,
        price=price,
        profit=profit,
        swap=-0.2,
        commission=-0.7,
        fee=0.0,
        time=1_700_000_000 + ticket,
    )


def make_worker(monkeypatch, *, positions=(), deals=None):
    snapshot = {"positions": list(positions)}
    history = deals or {}

    def history_deals_get(position=None, **kwargs):
        return tuple(history.get(position, ()))

    fake = types.SimpleNamespace(
        DEAL_REASON_CLIENT=0,
        DEAL_REASON_SL=4,
        DEAL_REASON_TP=5,
        DEAL_REASON_SO=6,
        positions_get=lambda ticket=None, **kwargs: tuple(snapshot["positions"]),
        orders_get=lambda ticket=None, **kwargs: (),
        history_deals_get=history_deals_get,
    )
    monkeypatch.setattr(mt5_worker, "mt5", fake)

    events: list[tuple[str, dict]] = []
    worker = Mt5Worker.__new__(Mt5Worker)
    worker._positions = []
    worker._positions_primed = False
    worker._orders = []
    worker._position_payload = lambda item: dict(item)
    worker._order_payload = lambda item: dict(item)
    worker._capture_position_risks = lambda positions: None
    worker._emit = lambda event, data: events.append((event, data))
    return worker, snapshot, events


def position_events(events):
    return [data for event, data in events if event == "positionEvent"]


def test_首次轮询只对齐基线不补播已有持仓(monkeypatch):
    worker, _, events = make_worker(monkeypatch, positions=[position()])

    worker._poll_trade_state()
    worker._poll_trade_state()

    assert position_events(events) == []


def test_新持仓发布成交事件(monkeypatch):
    worker, snapshot, events = make_worker(monkeypatch)
    worker._poll_trade_state()  # 基线：空仓

    snapshot["positions"] = [position()]
    worker._poll_trade_state()

    [event] = position_events(events)
    assert event["type"] == "opened"
    assert event["ticket"] == 101
    assert event["symbol"] == "XAUUSD"
    assert event["side"] == "buy"
    assert event["volume"] == 0.1
    assert event["price"] == 3980.5
    assert event["partial"] is False


def test_止盈平仓从成交历史识别(monkeypatch):
    worker, snapshot, events = make_worker(
        monkeypatch,
        positions=[position()],
        deals={101: [deal(reason=5, price=3995.0, profit=12.3)]},
    )
    worker._poll_trade_state()

    snapshot["positions"] = []
    worker._poll_trade_state()

    [event] = position_events(events)
    assert event["type"] == "closed"
    assert event["reason"] == "tp"
    assert event["price"] == 3995.0
    # 盈亏计入 swap 与手续费
    assert event["profit"] == pytest.approx(11.4)


def test_止损平仓识别(monkeypatch):
    worker, snapshot, events = make_worker(
        monkeypatch,
        positions=[position()],
        deals={101: [deal(reason=4, price=3960.0, profit=-5.2)]},
    )
    worker._poll_trade_state()

    snapshot["positions"] = []
    worker._poll_trade_state()

    [event] = position_events(events)
    assert event["reason"] == "sl"


def test_手动平仓识别(monkeypatch):
    worker, snapshot, events = make_worker(
        monkeypatch,
        positions=[position()],
        deals={101: [deal(reason=0)]},
    )
    worker._poll_trade_state()

    snapshot["positions"] = []
    worker._poll_trade_state()

    [event] = position_events(events)
    assert event["reason"] == "manual"


def test_历史读不到仍发布平仓事件(monkeypatch):
    worker, snapshot, events = make_worker(monkeypatch, positions=[position()])
    worker._poll_trade_state()

    snapshot["positions"] = []
    worker._poll_trade_state()

    [event] = position_events(events)
    assert event["type"] == "closed"
    assert event["reason"] == "other"
    assert event["price"] is None
    assert event["profit"] is None


def test_部分平仓按差额发布(monkeypatch):
    worker, snapshot, events = make_worker(
        monkeypatch,
        positions=[position(volume=0.3)],
        deals={101: [deal(reason=5)]},
    )
    worker._poll_trade_state()

    snapshot["positions"] = [position(volume=0.1)]
    worker._poll_trade_state()

    [event] = position_events(events)
    assert event["type"] == "closed"
    assert event["partial"] is True
    assert event["volume"] == pytest.approx(0.2)


def test_持仓加仓按差额发布成交事件(monkeypatch):
    worker, snapshot, events = make_worker(monkeypatch, positions=[position(volume=0.1)])
    worker._poll_trade_state()

    snapshot["positions"] = [position(volume=0.3)]
    worker._poll_trade_state()

    [event] = position_events(events)
    assert event["type"] == "opened"
    assert event["partial"] is True
    assert event["volume"] == pytest.approx(0.2)


def test_重连后不补播已有持仓(monkeypatch):
    worker, _, events = make_worker(monkeypatch, positions=[position()])
    worker._poll_trade_state()

    # _try_connect / _reset_for_switch 会把基线标志清掉
    worker._positions_primed = False
    worker._poll_trade_state()

    assert position_events(events) == []


def test_快照不变不重复发布(monkeypatch):
    worker, snapshot, events = make_worker(monkeypatch)
    worker._poll_trade_state()
    snapshot["positions"] = [position()]
    worker._poll_trade_state()
    events.clear()

    worker._poll_trade_state()

    assert position_events(events) == []
