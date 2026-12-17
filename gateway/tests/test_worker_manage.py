"""挂单/持仓管理：改单、撤单、保本、移动止损、平仓与重启对账。"""

import json
import time
import types
from pathlib import Path

import pytest

import mt5_worker
from mt5_worker import GatewayError, Mt5Worker

LIMITS = {
    "max_lot": 1000.0,
    "max_risk_pct": 1.0,
    "max_positions": 3,
    "daily_loss_pct": 2.0,
    "max_trades_per_day": 8,
    "max_consecutive_losses": 3,
    "cooldown_minutes": 30,
    "max_spread_points": 0,
}


def symbol_info(**over):
    base = dict(
        name="EURUSD",
        description="Euro vs US Dollar",
        point=0.01,
        digits=2,
        trade_tick_size=0.01,
        trade_tick_value=1.0,
        trade_contract_size=100000.0,
        volume_min=0.01,
        volume_max=100.0,
        volume_step=0.01,
        trade_stops_level=0,
        trade_freeze_level=0,
        spread=20,
        trade_mode=4,
        filling_mode=0,
        visible=True,
        currency_profit="USD",
    )
    base.update(over)
    return types.SimpleNamespace(**base)


def tick(bid=2000.5, ask=2000.7):
    return types.SimpleNamespace(bid=bid, ask=ask)


def position(**over):
    base = dict(
        ticket=1,
        symbol="EURUSD",
        type=0,
        volume=1.0,
        price_open=2000.0,
        sl=0.0,
        tp=0.0,
        comment="",
    )
    base.update(over)
    return types.SimpleNamespace(**base)


def pending_order(**over):
    base = dict(
        ticket=5,
        symbol="EURUSD",
        type=2,
        price_open=1999.0,
        sl=1998.0,
        tp=2002.0,
        comment="",
    )
    base.update(over)
    return types.SimpleNamespace(**base)


class FakeStore:
    def __init__(self) -> None:
        self.base_dir = Path("C:/data")
        self.audits: list[tuple[str, object]] = []
        self.state: dict[str, object] = {}
        self.intents: dict[str, dict] = {}
        self.updates: list[tuple[str, str, dict]] = []
        self.risks_rows: list[dict] = []

    def audit(self, kind: str, payload: object) -> None:
        self.audits.append((kind, payload))

    def get_state(self, key: str, login: int = 0):
        return self.state.get(key)

    def set_state(self, key: str, value: object, login: int = 0) -> None:
        self.state[key] = value

    def get_intent(self, client_id: str, login: int = 0):
        return self.intents.get(client_id)

    def save_intent(self, intent: dict) -> None:
        self.intents[intent["client_id"]] = dict(intent)

    def update_intent(self, client_id: str, state: str, **fields) -> None:
        self.updates.append((client_id, state, fields))

    def record_position_risk(self, row: dict) -> None:
        self.risks_rows.append(row)

    def recent_intents(self, limit: int, login: int = 0):
        return self.intents.get("_recent", [])

    def kinds(self) -> list[str]:
        return [kind for kind, _ in self.audits]


def install(monkeypatch, *, orders=(), positions=(), quote=None, info=None, deals=()):
    """安装最小 MT5 假实现：全平后持仓消失，部分平仓时保留。"""
    state = {"closed": False, "sent": [], "deals_error": False, "deal_price": None}
    info = symbol_info() if info is None else info
    quote = tick() if quote is None else quote
    orders = tuple(orders)
    positions = tuple(positions)

    def order_send(request: dict):
        state["sent"].append(request)
        if request.get("action") == 1 and request.get("position"):
            target = next(
                (p for p in positions if p.ticket == request["position"]), None
            )
            if target is None or request["volume"] >= float(target.volume) - 1e-9:
                state["closed"] = True
        price = state["deal_price"]
        if price is None:
            price = float(request.get("price") or 0.0)
        return types.SimpleNamespace(
            retcode=10009,
            order=request.get("order") or request.get("position") or 0,
            deal=9,
            volume=float(request.get("volume") or 0.0),
            price=price,
            comment="ok",
        )

    def orders_get(**kwargs):
        ticket = kwargs.get("ticket")
        if not ticket:
            return orders
        return tuple(order for order in orders if order.ticket == ticket)

    def positions_get(**kwargs):
        if state["closed"]:
            return ()
        ticket = kwargs.get("ticket")
        if not ticket:
            return positions
        return tuple(pos for pos in positions if pos.ticket == ticket)

    def history_deals_get(*args, **kwargs):
        if state["deals_error"]:
            raise RuntimeError("history unavailable")
        return deals

    fake = types.SimpleNamespace(
        TRADE_ACTION_DEAL=1,
        TRADE_ACTION_PENDING=5,
        TRADE_ACTION_SLTP=6,
        TRADE_ACTION_MODIFY=7,
        TRADE_ACTION_REMOVE=8,
        ORDER_TYPE_BUY=0,
        ORDER_TYPE_SELL=1,
        ORDER_FILLING_FOK=0,
        ORDER_FILLING_IOC=1,
        ORDER_FILLING_RETURN=2,
        ORDER_TIME_GTC=0,
        order_send=order_send,
        orders_get=orders_get,
        positions_get=positions_get,
        symbol_info=lambda name: info,
        symbol_select=lambda name, enable=True: True,
        symbol_info_tick=lambda name: quote,
        order_calc_profit=lambda *args: -100.0,
        history_deals_get=history_deals_get,
        last_error=lambda: (-1, "boom"),
    )
    monkeypatch.setattr(mt5_worker, "mt5", fake)
    monkeypatch.setattr(mt5_worker.time, "sleep", lambda seconds: None)
    return fake, state


@pytest.fixture()
def make(monkeypatch, tmp_path):
    def build(**over):
        fake, state = install(monkeypatch, **over)
        worker = Mt5Worker.__new__(Mt5Worker)
        worker.cfg = types.SimpleNamespace(
            magic=1, deviation_points=20, trailing_step_points=10
        )
        worker.store = FakeStore()
        worker._publish = lambda *args: None
        worker._emit = lambda *args: None
        worker._loop = None
        worker._account_id = "a"
        worker._connected = True
        worker._account = {
            "login": 111,
            "balance": 10000.0,
            "equity": 10000.0,
            "accountType": "demo",
            "tradeAllowed": True,
        }
        worker._positions = []
        worker._orders = []
        worker._limits = dict(LIMITS)
        worker._trade_mode = "demo"
        worker._risk = None
        worker._risk_tracked = {}
        worker._trailing = {}
        worker._trail_next = {}
        worker._auto_be = {}
        worker._pending_plans = {}
        worker._subs = {}
        worker._bar_subs = {}
        worker._guard_trade = lambda: worker._account
        worker._poll_trade_state = lambda: None
        worker._poll_risk = lambda force=False: None
        worker._save_pending_plans = lambda: None
        worker._save_trailing = lambda: None
        return worker, fake, state

    return build


def code_for(call) -> str:
    with pytest.raises(GatewayError) as exc:
        call()
    return exc.value.code


# ---------- 结果处理 ----------


def test_空结果报发送失败(make):
    worker, _, _ = make()

    with pytest.raises(GatewayError) as exc:
        worker._result_or_raise(None, "order.modify")
    assert exc.value.code == "SEND_FAILED"
    assert "order.modify 失败" in exc.value.message
    assert "boom" in exc.value.message


def test_成功结果写审计并返回载荷(make):
    worker, _, _ = make()
    result = types.SimpleNamespace(
        retcode=10009, order=7, deal=8, volume=0.5, price=2000.0, comment="ok"
    )

    payload = worker._result_or_raise(result, "position.close")

    assert payload == {
        "retcode": 10009,
        "order": 7,
        "deal": 8,
        "volume": 0.5,
        "price": 2000.0,
        "comment": "ok",
    }
    assert worker.store.audits == [("position.close.result", payload)]


def test_被拒绝时抛出retcode错误(make):
    worker, _, _ = make()
    result = types.SimpleNamespace(
        retcode=10016, order=0, deal=0, volume=0.0, price=0.0, comment=""
    )

    with pytest.raises(GatewayError) as exc:
        worker._result_or_raise(result, "order.modify")

    assert exc.value.code == "RET_10016"
    assert "止损/止盈" in exc.value.message
    assert exc.value.detail["retcode"] == 10016
    assert worker.store.kinds() == ["order.modify.result"]


def test_未知retcode用券商注释(make):
    worker, _, _ = make()
    result = types.SimpleNamespace(
        retcode=99999, order=0, deal=0, volume=0.0, price=0.0, comment="custom"
    )

    with pytest.raises(GatewayError) as exc:
        worker._result_or_raise(result, "order.cancel")
    assert exc.value.message == "custom"

    result.comment = ""
    with pytest.raises(GatewayError) as exc:
        worker._result_or_raise(result, "order.cancel")
    assert exc.value.message == "请求被拒绝"


def test_补全回调只在成功时执行且异常被吞掉(make):
    worker, _, _ = make()
    calls = []

    def enrich(payload):
        calls.append(dict(payload))
        payload["price"] = 2001.0
        raise RuntimeError("补充失败")

    ok = types.SimpleNamespace(
        retcode=10009, order=1, deal=1, volume=1.0, price=0.0, comment=""
    )
    payload = worker._result_or_raise(ok, "position.close", enrich)

    assert calls == [
        {
            "retcode": 10009,
            "order": 1,
            "deal": 1,
            "volume": 1.0,
            "price": 0.0,
            "comment": "",
        }
    ]
    assert payload["price"] == 2001.0

    bad = types.SimpleNamespace(
        retcode=10016, order=0, deal=0, volume=0.0, price=0.0, comment=""
    )
    with pytest.raises(GatewayError):
        worker._result_or_raise(bad, "position.close", enrich)
    assert len(calls) == 1


def test_成交价缺失时从历史成交补全(make):
    worker, _, _ = make()
    deal = types.SimpleNamespace(price=2001.25, ticket=77)
    mt5_worker.mt5 = types.SimpleNamespace(
        history_deals_get=lambda *args, **kwargs: [deal]
    )

    payload = {"price": 0.0, "deal": 0}
    worker._fill_deal_price(payload, 1)

    assert payload == {"price": 2001.25, "deal": 77}


def test_已有成交价时不查历史(make):
    worker, _, _ = make()
    calls = []
    mt5_worker.mt5 = types.SimpleNamespace(
        history_deals_get=lambda *args, **kwargs: calls.append(1) or []
    )

    payload = {"price": 1999.0, "deal": 3}
    worker._fill_deal_price(payload, 1)

    assert payload == {"price": 1999.0, "deal": 3}
    assert calls == []


# ---------- 改单 ----------


def test_改单找不到挂单(make):
    worker, _, _ = make()

    assert code_for(lambda: worker._modify_order({"ticket": 5})) == "NO_ORDER"


def test_改单缺省沿用原价与止损(make):
    worker, _, state = make(orders=[pending_order()])

    worker._modify_order({"ticket": 5})

    request = state["sent"][0]
    assert request["action"] == 7
    assert request["order"] == 5
    assert request["symbol"] == "EURUSD"
    assert request["price"] == pytest.approx(1999.0)
    assert request["sl"] == pytest.approx(1998.0)
    assert request["tp"] == pytest.approx(2002.0)
    assert request["magic"] == 1
    assert request["type_time"] == 0
    assert request["expiration"] == 0
    assert worker.store.kinds() == ["order.modify.result"]


def test_改单使用传入价格并校验(make):
    worker, _, state = make(orders=[pending_order()])

    out = worker._modify_order(
        {"ticket": 5, "price": 1998.567, "sl": 1997.111, "tp": 2003.999}
    )

    request = state["sent"][0]
    assert request["price"] == pytest.approx(1998.57)
    assert request["sl"] == pytest.approx(1997.11)
    assert request["tp"] == pytest.approx(2004.0)
    assert out["retcode"] == 10009


def test_改单被拒绝时抛错(make):
    worker, _, state = make(orders=[pending_order()])
    mt5_worker.mt5.order_send = lambda request: types.SimpleNamespace(
        retcode=10013, order=0, deal=0, volume=0.0, price=0.0, comment=""
    )

    assert code_for(lambda: worker._modify_order({"ticket": 5})) == "RET_10013"
    assert state["sent"] == []


def test_改单不允许清除止损(make):
    worker, _, state = make(orders=[pending_order(sl=1998.0)])

    assert code_for(lambda: worker._modify_order({"ticket": 5, "sl": 0})) == "NO_SL"
    assert state["sent"] == []


def test_改单只改止盈保留原止损(make):
    worker, _, state = make(orders=[pending_order(sl=1998.0, tp=2002.0)])

    worker._modify_order({"ticket": 5, "tp": 2005.0})

    request = state["sent"][0]
    assert request["sl"] == pytest.approx(1998.0)
    assert request["tp"] == pytest.approx(2005.0)


# ---------- 撤单 ----------


def test_撤单不存在的挂单也会发请求(make):
    worker, _, state = make()

    worker._cancel_order({"ticket": 5})

    assert state["sent"] == [{"action": 8, "order": 5}]
    assert worker.store.updates == []
    assert worker.store.audits == [
        (
            "order.cancel.result",
            {
                "retcode": 10009,
                "order": 5,
                "deal": 9,
                "volume": 0.0,
                "price": 0.0,
                "comment": "ok",
            },
        )
    ]


def test_撤单更新意图并丢弃模板计划(make):
    worker, _, _ = make(orders=[pending_order(comment="cid-12345678901234567890")])
    worker.store.intents["cid-12345678901234567890"] = {"state": "accepted"}
    worker._pending_plans = {5: {"steps": []}}
    saved = []
    worker._save_pending_plans = lambda: saved.append(1)

    worker._cancel_order({"ticket": 5})

    assert (
        "cid-12345678901234567890",
        "cancelled",
        {"login": 111},
    ) in worker.store.updates
    assert worker._pending_plans == {}
    assert saved == [1]
    assert (
        "order.template_plan.dropped",
        {"ticket": 5, "reason": "cancelled"},
    ) in worker.store.audits


def test_撤单注释无对应意图时只撤单(make):
    worker, _, _ = make(orders=[pending_order(comment="other")])

    worker._cancel_order({"ticket": 5})

    assert worker.store.updates == []


def test_撤单被拒绝时抛错(make):
    worker, _, _ = make(orders=[pending_order()])
    mt5_worker.mt5.order_send = lambda request: types.SimpleNamespace(
        retcode=10013, order=0, deal=0, volume=0.0, price=0.0, comment=""
    )

    assert code_for(lambda: worker._cancel_order({"ticket": 5})) == "RET_10013"
    assert worker.store.updates == []


# ---------- 改持仓 ----------


def test_改持仓找不到持仓(make):
    worker, _, _ = make()

    assert code_for(lambda: worker._modify_position({"ticket": 1})) == "NO_POSITION"


def test_改持仓缺省沿用原止损止盈(make):
    worker, _, state = make(positions=[position(sl=1990.0, tp=2010.0)])

    worker._modify_position({"ticket": 1})

    request = state["sent"][0]
    assert request["action"] == 6
    assert request["position"] == 1
    assert request["sl"] == pytest.approx(1990.0)
    assert request["tp"] == pytest.approx(2010.0)
    assert worker.store.risks_rows == []
    assert worker.store.kinds() == ["position.modify.result"]


def test_补止损时记录初始风险(make):
    worker, _, _ = make(positions=[position(sl=0.0)])

    worker._modify_position({"ticket": 1, "sl": 1990.0, "tp": 2010.0})

    row = worker.store.risks_rows[0]
    assert row == {
        "login": 111,
        "position_id": 1,
        "symbol": "EURUSD",
        "side": "buy",
        "volume": 1.0,
        "entry": 2000.0,
        "sl": 1990.0,
        "risk": 100.0,
        "source": "position",
    }
    assert worker._risk_tracked == {1: 1990.0}


def test_已有止损或已记录风险时不重复记录(make):
    worker, _, _ = make(positions=[position(sl=1995.0)])
    worker._modify_position({"ticket": 1, "sl": 1990.0})
    assert worker.store.risks_rows == []

    worker2, _, _ = make(positions=[position(sl=0.0)])
    worker2._risk_tracked = {1: 1992.0}
    worker2._modify_position({"ticket": 1, "sl": 1990.0})
    assert worker2.store.risks_rows == []


def test_空头补止损记录卖出方向(make):
    worker, _, _ = make(positions=[position(type=1, sl=0.0)])

    worker._modify_position({"ticket": 1, "sl": 2010.0})

    assert worker.store.risks_rows[0]["side"] == "sell"


def test_改持仓不允许清除止损(make):
    worker, _, state = make(positions=[position(sl=1990.0)])

    assert code_for(lambda: worker._modify_position({"ticket": 1, "sl": 0})) == "NO_SL"
    assert state["sent"] == []


def test_改持仓只改止盈保留原止损(make):
    worker, _, state = make(positions=[position(sl=1990.0, tp=2010.0)])

    worker._modify_position({"ticket": 1, "tp": 2015.0})

    request = state["sent"][0]
    assert request["sl"] == pytest.approx(1990.0)
    assert request["tp"] == pytest.approx(2015.0)


# ---------- 保本 ----------


def test_保本找不到持仓(make):
    worker, _, _ = make()

    assert code_for(lambda: worker._breakeven({"ticket": 1})) == "NO_POSITION"


def test_无报价时不能保本(make):
    worker, _, _ = make(positions=[position()])
    mt5_worker.mt5.symbol_info_tick = lambda name: None

    assert code_for(lambda: worker._breakeven({"ticket": 1})) == "NO_QUOTE"


def test_多头保本按开仓价加偏移(make):
    worker, _, state = make(positions=[position(price_open=2000.0)])

    out = worker._breakeven({"ticket": 1, "offsetPoints": 10})

    request = state["sent"][0]
    assert request["action"] == 6
    assert request["sl"] == pytest.approx(2000.1)
    assert request["tp"] == pytest.approx(0.0)
    assert out["changed"] is True
    assert out["sl"] == pytest.approx(2000.1)


def test_盈利太薄时不把止损压到现价附近(make):
    worker, _, state = make(
        positions=[position(price_open=2000.0, sl=1990.0)],
        quote=tick(bid=2000.02, ask=2000.04),
    )

    out = worker._breakeven({"ticket": 1})

    assert out["changed"] is False
    assert out["reason"] == "too_close"
    assert out["sl"] == pytest.approx(1990.0)
    assert state["sent"] == []


def test_亏损多单不移保本(make):
    worker, _, state = make(
        positions=[position(price_open=2000.0, sl=1990.0)],
        quote=tick(bid=1999.0, ask=1999.2),
    )

    out = worker._breakeven({"ticket": 1})

    assert out == {
        "ticket": 1,
        "sl": 1990.0,
        "changed": False,
        "reason": "not_in_profit",
        "price": 1999.0,
    }
    assert state["sent"] == []


def test_亏损空单不移保本(make):
    worker, _, state = make(
        positions=[position(type=1, price_open=2000.0, sl=2010.0)],
        quote=tick(bid=2001.0, ask=2001.2),
    )

    out = worker._breakeven({"ticket": 1})

    assert out["changed"] is False
    assert out["reason"] == "not_in_profit"
    assert state["sent"] == []


def test_空头保本按开仓价减偏移(make):
    worker, _, state = make(
        positions=[position(type=1, price_open=2000.0)],
        quote=tick(bid=1998.8, ask=1999.0),
    )

    worker._breakeven({"ticket": 1, "offsetPoints": 10})

    assert state["sent"][0]["sl"] == pytest.approx(1999.9)


def test_已有更优止损时不改单(make):
    worker, _, state = make(positions=[position(sl=2000.2)])

    out = worker._breakeven({"ticket": 1})

    assert out == {"ticket": 1, "sl": 2000.2, "changed": False}
    assert state["sent"] == []


def test_空头已有更低止损时不改单(make):
    worker, _, state = make(positions=[position(type=1, sl=1999.0)])

    out = worker._breakeven({"ticket": 1})

    assert out["changed"] is False
    assert state["sent"] == []


def test_保本按券商stops_level判断空间(make):
    worker, _, state = make(
        positions=[position()],
        info=symbol_info(trade_stops_level=20),
        quote=tick(bid=2000.2, ask=2000.22),
    )

    out = worker._breakeven({"ticket": 1})

    # (20 + 5) 个点 = 0.25：现价还没离开仓价这么远，保本放不下
    assert out["changed"] is False
    assert out["reason"] == "too_close"
    assert state["sent"] == []


# ---------- 移动止损 ----------


def test_设置移动止损找不到持仓(make):
    worker, _, _ = make()

    assert (
        code_for(lambda: worker._set_trailing({"ticket": 1, "distancePoints": 20}))
        == "NO_POSITION"
    )


def test_移动止损距离必须大于零(make):
    worker, _, _ = make(positions=[position()])

    assert (
        code_for(lambda: worker._set_trailing({"ticket": 1, "distancePoints": 0}))
        == "BAD_TRAILING"
    )


def test_移动止损距离有最小值(make):
    worker, _, _ = make(positions=[position()])
    worker._save_trailing = lambda: worker.store.set_state(
        "trailing",
        {str(k): v for k, v in worker._trailing.items()},
        worker._login(),
    )

    out = worker._set_trailing({"ticket": 1, "distancePoints": 1})

    assert out["distancePoints"] == 3.0
    assert out["stepPoints"] == 10.0
    assert worker._trailing[1]["distancePoints"] == 3.0
    assert worker.store.get_state("trailing", 111) == {
        "1": {
            "distancePoints": 3.0,
            "stepPoints": 10.0,
            "activatedAt": out["activatedAt"],
        }
    }
    assert (
        "position.trailing.set",
        {"ticket": 1, **worker._trailing[1]},
    ) in worker.store.audits


def test_移动止损遵循券商stops_level(make):
    worker, _, _ = make(positions=[position()], info=symbol_info(trade_stops_level=15))

    out = worker._set_trailing({"ticket": 1, "distancePoints": 10})

    assert out["distancePoints"] == 17.0


def test_移动止损步长不能为负(make):
    worker, _, _ = make(positions=[position()])

    out = worker._set_trailing({"ticket": 1, "distancePoints": 20, "stepPoints": -5})

    assert out["stepPoints"] == 0.0


def test_清除移动止损(make):
    worker, _, _ = make()
    worker._trailing = {1: {"distancePoints": 20.0, "stepPoints": 5.0}}
    saved = []
    worker._save_trailing = lambda: saved.append(1)

    out = worker._clear_trailing({"ticket": 1})

    assert out == {"ticket": 1, "cleared": True}
    assert worker._trailing == {}
    assert saved == [1]
    assert ("position.trailing.clear", {"ticket": 1}) in worker.store.audits


def test_清除不存在的移动止损(make):
    worker, _, _ = make()

    out = worker._clear_trailing({"ticket": 1})

    assert out == {"ticket": 1, "cleared": False}
    assert worker.store.audits == []


# ---------- 平仓 ----------


def test_平仓找不到持仓(make):
    worker, _, _ = make()

    assert code_for(lambda: worker._close_position({"ticket": 1})) == "NO_POSITION"


def test_平仓无报价(make):
    worker, _, _ = make(positions=[position()])
    mt5_worker.mt5.symbol_info_tick = lambda name: None

    assert code_for(lambda: worker._close_position({"ticket": 1})) == "NO_QUOTE"


def test_平仓手数无效(make):
    worker, _, _ = make(positions=[position(volume=1.0)])

    assert (
        code_for(lambda: worker._close_position({"ticket": 1, "volume": 0}))
        == "BAD_VOLUME"
    )
    assert (
        code_for(lambda: worker._close_position({"ticket": 1, "volume": 2}))
        == "BAD_VOLUME"
    )


def test_多头按买价平仓(make):
    worker, _, state = make(positions=[position(type=0)])

    out = worker._close_position({"ticket": 1})

    request = state["sent"][0]
    assert request["action"] == 1
    assert request["type"] == 1
    assert request["price"] == pytest.approx(2000.5)
    assert request["position"] == 1
    assert request["volume"] == pytest.approx(1.0)
    assert request["comment"] == "close"
    assert request["type_filling"] == 2
    assert out["retcode"] == 10009


def test_空头按卖价平仓(make):
    worker, _, state = make(positions=[position(type=1)])

    worker._close_position({"ticket": 1})

    request = state["sent"][0]
    assert request["type"] == 0
    assert request["price"] == pytest.approx(2000.7)


def test_部分平仓后把剩余仓位移到保本(make):
    worker, _, state = make(positions=[position(volume=1.0)])
    calls = []
    worker._breakeven = lambda p: calls.append(p) or {"ticket": 1, "sl": 2000.0}

    out = worker._close_position(
        {"ticket": 1, "volume": 0.5, "moveToBe": True, "beOffsetPoints": 2}
    )

    assert calls == [{"ticket": 1, "offsetPoints": 2}]
    assert out["breakeven"] == {"ticket": 1, "sl": 2000.0}
    assert state["closed"] is False


def test_亏损时部分平仓不动止损(make):
    worker, _, state = make(
        positions=[position(volume=1.0, price_open=2000.0, sl=1990.0)],
        quote=tick(bid=1999.0, ask=1999.2),
    )

    out = worker._close_position({"ticket": 1, "volume": 0.5, "moveToBe": True})

    assert out["breakeven"]["changed"] is False
    assert out["breakeven"]["reason"] == "not_in_profit"
    assert [item for item in state["sent"] if item.get("action") == 6] == []


def test_部分平仓保本失败不影响平仓结果(make):
    worker, _, _ = make(positions=[position(volume=1.0)])

    def fail(payload):
        raise GatewayError("NO_QUOTE", "当前无报价，无法设置保本")

    worker._breakeven = fail

    out = worker._close_position({"ticket": 1, "volume": 0.5, "moveToBe": True})

    assert out["breakeven"] == {"error": "当前无报价，无法设置保本"}


def test_平掉全部仓位时更新意图(make):
    worker, _, _ = make(positions=[position(comment="cid-1")])
    worker.store.intents["cid-1"] = {"state": "filled"}

    worker._close_position({"ticket": 1})

    assert ("cid-1", "closed", {"login": 111}) in worker.store.updates


def test_部分平仓后计划基准跟着剩余仓位重算(make):
    worker, _, state = make(positions=[position(volume=1.0)])
    worker._auto_be[1] = {
        "entry": 2000.0,
        "risk": 10.0,
        "side": "buy",
        "initialVolume": 1.0,
        "volumeBase": "initial",
        "steps": [
            {
                "id": "a",
                "price": 2001.0,
                "closePercent": 50.0,
                "done": False,
                "skipped": False,
            }
        ],
        "next": 0.0,
        "source": "manual",
    }
    calls = {"count": 0}

    def positions_get(**kwargs):
        calls["count"] += 1
        volume = 1.0 if calls["count"] == 1 else 0.5
        return (position(volume=volume),)

    mt5_worker.mt5.positions_get = positions_get

    worker._close_position({"ticket": 1, "volume": 0.5})

    plan = worker._auto_be[1]
    assert plan["initialVolume"] == pytest.approx(0.5)
    assert (
        "position.plan.rebase",
        {
            "ticket": 1,
            "previousInitialVolume": 1.0,
            "initialVolume": 0.5,
            "remaining": 0.5,
            "usedPercent": 0.0,
            "reason": "manual-close",
        },
    ) in worker.store.audits

    worker._auto_partial_close(1, 50.0, "plan-a", plan)

    assert state["sent"][-1]["volume"] == pytest.approx(0.25)


def test_重算计划基准时已完成档占预算跳过档不占(make):
    worker, _, state = make(positions=[position(volume=0.8)])
    worker._auto_be[1] = {
        "entry": 2000.0,
        "risk": 10.0,
        "side": "buy",
        "initialVolume": 1.0,
        "volumeBase": "initial",
        "steps": [
            {
                "id": "done",
                "price": 1999.0,
                "closePercent": 20.0,
                "done": True,
                "skipped": False,
            },
            {
                "id": "skip",
                "price": 1999.5,
                "closePercent": 30.0,
                "done": True,
                "skipped": True,
            },
            {
                "id": "live",
                "price": 2001.0,
                "closePercent": 50.0,
                "done": False,
                "skipped": False,
            },
        ],
        "next": 0.0,
        "source": "manual",
    }
    calls = {"count": 0}

    def positions_get(**kwargs):
        calls["count"] += 1
        volume = 0.8 if calls["count"] == 1 else 0.4
        return (position(volume=volume),)

    mt5_worker.mt5.positions_get = positions_get

    worker._close_position({"ticket": 1, "volume": 0.4})

    plan = worker._auto_be[1]
    # 已完成 20% 仍占预算，skipped 的 30% 没有平仓、不占预算
    assert plan["initialVolume"] == pytest.approx(0.5)

    worker._auto_partial_close(1, 50.0, "plan-live", plan)

    assert state["sent"][-1]["volume"] == pytest.approx(0.25)


def test_旧口径计划在部分平仓后保持原样(make):
    worker, _, _ = make(positions=[position(volume=1.0)])
    worker._auto_be[1] = {
        "entry": 2000.0,
        "risk": 10.0,
        "side": "buy",
        "initialVolume": None,
        "volumeBase": "remaining",
        "steps": [
            {
                "id": "a",
                "price": 2001.0,
                "closePercent": 50.0,
                "done": False,
                "skipped": False,
            }
        ],
        "next": 0.0,
        "source": "manual",
    }
    calls = {"count": 0}

    def positions_get(**kwargs):
        calls["count"] += 1
        volume = 1.0 if calls["count"] == 1 else 0.5
        return (position(volume=volume),)

    mt5_worker.mt5.positions_get = positions_get

    worker._close_position({"ticket": 1, "volume": 0.5})

    assert worker._auto_be[1]["initialVolume"] is None
    assert "position.plan.rebase" not in worker.store.kinds()


def test_对账把旧计划基准缩到当前仓位(make):
    worker, _, _ = make()
    worker._positions = [{"ticket": 1, "symbol": "EURUSD", "volume": 0.23}]
    worker._auto_be[1] = {
        "entry": 2000.0,
        "risk": 10.0,
        "side": "buy",
        "initialVolume": 0.45,
        "volumeBase": "initial",
        "steps": [],
        "next": 0.0,
        "source": "manual",
    }

    worker._reconcile_plan_bases()

    assert worker._auto_be[1]["initialVolume"] == pytest.approx(0.23)
    rebase = next(
        payload for kind, payload in worker.store.audits if kind == "position.plan.rebase"
    )
    assert rebase["previousInitialVolume"] == pytest.approx(0.45)
    assert rebase["initialVolume"] == pytest.approx(0.23)
    assert rebase["remaining"] == pytest.approx(0.23)
    assert rebase["usedPercent"] == pytest.approx(0)
    assert rebase["reason"] == "volume-drift"


def test_对账在仓位符合预期时不动计划(make):
    worker, _, _ = make()
    worker._positions = [{"ticket": 1, "symbol": "EURUSD", "volume": 0.5}]
    worker._auto_be[1] = {
        "entry": 2000.0,
        "risk": 10.0,
        "side": "buy",
        "initialVolume": 1.0,
        "volumeBase": "initial",
        "steps": [
            {
                "id": "done",
                "price": 1999.0,
                "closePercent": 50.0,
                "done": True,
                "skipped": False,
            }
        ],
        "next": 0.0,
        "source": "manual",
    }

    worker._reconcile_plan_bases()

    assert worker._auto_be[1]["initialVolume"] == pytest.approx(1.0)
    assert "position.plan.rebase" not in worker.store.kinds()


def test_对账不把跳过档算进已用比例(make):
    worker, _, _ = make()
    worker._positions = [{"ticket": 1, "symbol": "EURUSD", "volume": 0.4}]
    worker._auto_be[1] = {
        "entry": 2000.0,
        "risk": 10.0,
        "side": "buy",
        "initialVolume": 1.0,
        "volumeBase": "initial",
        "steps": [
            {
                "id": "done",
                "price": 1999.0,
                "closePercent": 20.0,
                "done": True,
                "skipped": False,
            },
            {
                "id": "skip",
                "price": 1999.5,
                "closePercent": 30.0,
                "done": True,
                "skipped": True,
            },
            {
                "id": "live",
                "price": 2001.0,
                "closePercent": 50.0,
                "done": False,
                "skipped": False,
            },
        ],
        "next": 0.0,
        "source": "manual",
    }

    worker._reconcile_plan_bases()

    # 已完成 20% 占预算，skipped 的 30% 不占：0.4 × 100 / 80 = 0.5
    assert worker._auto_be[1]["initialVolume"] == pytest.approx(0.5)


def test_对账发现档位已成交时先补标记(make):
    worker, _, _ = make(deals=[types.SimpleNamespace(comment="plan-a")])
    worker._positions = [{"ticket": 1, "symbol": "EURUSD", "volume": 0.5}]
    worker._auto_be[1] = {
        "entry": 2000.0,
        "risk": 10.0,
        "side": "buy",
        "initialVolume": 1.0,
        "volumeBase": "initial",
        "steps": [
            {
                "id": "a",
                "price": 2001.0,
                "closePercent": 50.0,
                "done": False,
                "skipped": False,
            }
        ],
        "next": 0.0,
        "source": "manual",
    }

    worker._reconcile_plan_bases()

    plan = worker._auto_be[1]
    assert plan["initialVolume"] == pytest.approx(1.0)
    assert plan["steps"][0]["done"] is True
    assert "position.plan.step.recovered" in worker.store.kinds()
    assert "position.plan.rebase" not in worker.store.kinds()


def test_只读模式也会对账计划基准(make):
    worker, _, _ = make()
    worker._trade_mode = "readonly"
    worker._halted = None
    worker._auto_be_pause_reason = ""
    worker._positions = [{"ticket": 1, "symbol": "EURUSD", "volume": 0.23}]
    worker._auto_be[1] = {
        "entry": 2000.0,
        "risk": 10.0,
        "side": "buy",
        "initialVolume": 0.45,
        "volumeBase": "initial",
        "steps": [],
        "next": 0.0,
        "source": "manual",
    }

    worker._auto_breakeven()

    assert worker._auto_be[1]["initialVolume"] == pytest.approx(0.23)


def test_平仓结果价格为0时从历史补全(make):
    worker, _, state = make(positions=[position()])
    state["deal_price"] = 0.0
    mt5_worker.mt5.history_deals_get = lambda *args, **kwargs: [
        types.SimpleNamespace(price=2001.25, ticket=77)
    ]

    out = worker._close_position({"ticket": 1})

    assert out["price"] == pytest.approx(2001.25)


def test_全部平仓按品种过滤并收集错误(make):
    worker, _, _ = make()
    worker._positions = [
        {"ticket": 1, "symbol": "EURUSD"},
        {"ticket": 2, "symbol": "GBPUSD"},
        {"ticket": 3, "symbol": "EURUSD"},
    ]
    calls = []

    def close(p):
        calls.append(p["ticket"])
        if p["ticket"] == 3:
            raise GatewayError("NO_QUOTE", "无报价")
        return {"ticket": p["ticket"], "retcode": 10009}

    worker._close_position = close

    out = worker._close_all({"symbol": "EURUSD"})

    assert calls == [1, 3]
    assert out == {
        "results": [
            {"ticket": 1, "retcode": 10009},
            {"ticket": 3, "error": "无报价"},
        ]
    }


def test_全部平仓不传品种时平所有(make):
    worker, _, _ = make()
    worker._positions = [
        {"ticket": 1, "symbol": "EURUSD"},
        {"ticket": 2, "symbol": "GBPUSD"},
    ]
    worker._close_position = lambda p: {"ticket": p["ticket"]}

    out = worker._close_all({})

    assert [item["ticket"] for item in out["results"]] == [1, 2]


# ---------- 对账 ----------


def test_对账纠正发送中与未知意图(make):
    worker, _, _ = make()
    worker.store.intents["_recent"] = [
        {"client_id": "cid-order", "state": "sending"},
        {"client_id": "cid-position", "state": "unknown"},
        {"client_id": "cid-deal", "state": "sending"},
        {"client_id": "cid-missing", "state": "sending"},
        {"client_id": "cid-done", "state": "filled"},
    ]
    worker._orders = [{"ticket": 11, "comment": "cid-order-extra"}]
    worker._positions = [{"ticket": 22, "comment": "cid-position-extra"}]
    deal = types.SimpleNamespace(
        comment="cid-deal", position_id=33, order=0, ticket=0, time=int(time.time())
    )
    mt5_worker.mt5.history_deals_get = lambda *args, **kwargs: [deal]

    stats = worker._reconcile()

    assert stats == {
        "checked": 4,
        "found": 3,
        "notFound": 1,
        "applied": 0,
        "notApplied": 0,
        "skipped": 0,
    }
    assert (
        "cid-order",
        "accepted",
        {"ticket": 11, "error": None, "login": 111},
    ) in worker.store.updates
    assert (
        "cid-position",
        "filled",
        {"ticket": 22, "error": None, "login": 111},
    ) in worker.store.updates
    assert (
        "cid-deal",
        "filled",
        {"ticket": 33, "error": None, "login": 111},
    ) in worker.store.updates
    assert (
        "cid-missing",
        "not_found",
        {"error": "重启后未在挂单/持仓/成交中找到", "login": 111},
    ) in worker.store.updates
    assert (
        "reconcile.found",
        {"clientId": "cid-order", "ticket": 11},
    ) in worker.store.audits
    assert (
        "reconcile.not_found",
        {"clientId": "cid-missing", "method": "order.place"},
    ) in worker.store.audits


def test_对账时历史查询失败仍按挂单持仓判断(make):
    worker, _, state = make()
    state["deals_error"] = True
    worker.store.intents["_recent"] = [{"client_id": "cid", "state": "sending"}]
    worker._orders = [{"ticket": 4, "comment": "cid"}]

    stats = worker._reconcile()
    assert stats["checked"] == 1
    assert stats["found"] == 1
    assert stats["notFound"] == 0


def test_对账忽略已完成意图(make):
    worker, _, _ = make()
    worker.store.intents["_recent"] = [
        {"client_id": "a", "state": "filled"},
        {"client_id": "b", "state": "rejected"},
        {"client_id": "c", "state": "accepted"},
    ]

    stats = worker._reconcile()
    assert stats == {
        "checked": 0,
        "found": 0,
        "notFound": 0,
        "applied": 0,
        "notApplied": 0,
        "skipped": 0,
    }
    assert worker.store.updates == []


def cmd_intent(
    *,
    cid="cmd-1",
    method="order.modify",
    ticket=5,
    params=None,
    before=None,
    symbol="EURUSD",
    side="buy",
    volume=1.0,
    state="sending",
):
    return {
        "client_id": cid,
        "state": state,
        "ticket": ticket,
        "method": method,
        "symbol": symbol,
        "side": side,
        "volume": volume,
        "created_at": int(time.time()) - 60,
        "request": json.dumps(
            {"params": params or {"ticket": ticket}, "before": before or {}},
            ensure_ascii=False,
        ),
    }


def test_对账改单已生效(make):
    worker, _, _ = make()
    worker._orders = [
        {
            "ticket": 5,
            "symbol": "EURUSD",
            "side": "buy",
            "price": 1999.0,
            "sl": 1999.5,
            "tp": 2002.0,
            "comment": "x",
        }
    ]
    worker.store.intents["_recent"] = [
        cmd_intent(params={"ticket": 5, "sl": 1999.5}, before={"sl": 1998.0})
    ]

    stats = worker._reconcile()

    assert stats["applied"] == 1
    assert ("cmd-1", "done", {"error": None, "login": 111}) in worker.store.updates
    assert (
        "reconcile.done",
        {"clientId": "cmd-1", "method": "order.modify"},
    ) in worker.store.audits


def test_对账改单未生效(make):
    worker, _, _ = make()
    worker._orders = [
        {
            "ticket": 5,
            "symbol": "EURUSD",
            "side": "buy",
            "price": 1999.0,
            "sl": 1998.5,
            "tp": 2002.0,
            "comment": "x",
        }
    ]
    worker.store.intents["_recent"] = [
        cmd_intent(params={"ticket": 5, "sl": 1999.5}, before={"sl": 1998.0})
    ]

    stats = worker._reconcile()

    assert stats["notApplied"] == 1
    assert ("cmd-1", "not_applied", {"error": None, "login": 111}) in worker.store.updates


def test_对账撤单已生效(make):
    worker, _, _ = make()
    worker._orders = []
    worker.store.intents["_recent"] = [cmd_intent(method="order.cancel")]

    stats = worker._reconcile()

    assert stats["applied"] == 1


def test_对账撤单未生效(make):
    worker, _, _ = make()
    worker._orders = [
        {"ticket": 5, "symbol": "EURUSD", "side": "buy", "comment": "x"}
    ]
    worker.store.intents["_recent"] = [cmd_intent(method="order.cancel")]

    stats = worker._reconcile()

    assert stats["notApplied"] == 1


def test_对账平仓部分成交也算生效(make):
    worker, _, _ = make()
    worker._positions = [
        {"ticket": 5, "symbol": "EURUSD", "side": "buy", "volume": 0.5}
    ]
    worker.store.intents["_recent"] = [
        cmd_intent(
            method="position.close",
            params={"ticket": 5, "volume": 0.5},
            before={"volume": 1.0},
            volume=0.5,
        )
    ]

    stats = worker._reconcile()

    assert stats["applied"] == 1


def test_对账保本已生效(make):
    worker, _, _ = make()
    worker._positions = [
        {
            "ticket": 5,
            "symbol": "EURUSD",
            "side": "buy",
            "volume": 1.0,
            "openPrice": 2000.0,
            "sl": 2000.0,
        }
    ]
    worker.store.intents["_recent"] = [
        cmd_intent(method="position.breakeven", params={"ticket": 5})
    ]

    stats = worker._reconcile()

    assert stats["applied"] == 1


def test_对账历史不可用时不误判成交(make):
    worker, _, state = make()
    state["deals_error"] = True
    worker.store.intents["_recent"] = [{"client_id": "cid", "state": "sending"}]

    stats = worker._reconcile()

    assert stats["skipped"] == 1
    assert worker.store.updates == []


def test_对账按品种排除同前缀挂单(make):
    worker, _, _ = make()
    worker._orders = [
        {"ticket": 11, "symbol": "XAUUSD", "side": "buy", "comment": "cid-extra"}
    ]
    worker.store.intents["_recent"] = [
        {"client_id": "cid", "state": "sending", "symbol": "EURUSD", "side": "buy"}
    ]

    stats = worker._reconcile()

    assert stats["notFound"] == 1
    assert (
        "cid",
        "not_found",
        {"error": "重启后未在挂单/持仓/成交中找到", "login": 111},
    ) in worker.store.updates


def test_对账部分成交标记working(make):
    worker, _, _ = make()
    worker._positions = [
        {
            "ticket": 22,
            "symbol": "EURUSD",
            "side": "buy",
            "volume": 0.5,
            "comment": "cid-pos",
        }
    ]
    worker.store.intents["_recent"] = [
        {
            "client_id": "cid",
            "state": "sending",
            "symbol": "EURUSD",
            "side": "buy",
            "volume": 1.0,
        }
    ]

    stats = worker._reconcile()

    assert stats["found"] == 1
    assert (
        "cid",
        "working",
        {"ticket": 22, "error": None, "login": 111},
    ) in worker.store.updates


def test_命令意图执行前落库并标记完成(make):
    worker, _, _ = make()
    worker._orders = [
        {"ticket": 5, "symbol": "EURUSD", "side": "buy", "price": 1999.0, "sl": 1998.0}
    ]
    worker._dispatch = lambda method, params: {"ok": True}

    assert worker._execute("order.modify", {"ticket": 5, "sl": 1999.5}) == {"ok": True}

    row = next(iter(worker.store.intents.values()))
    assert row["method"] == "order.modify"
    assert row["ticket"] == 5
    request = json.loads(row["request"])
    assert request["params"]["sl"] == 1999.5
    assert request["before"]["sl"] == 1998.0
    assert (row["client_id"], "done", {"login": 111}) in worker.store.updates


def test_命令意图拒绝时标记rejected(make):
    worker, _, _ = make()

    def boom(method, params):
        raise GatewayError("NO_ORDER", "找不到挂单")

    worker._dispatch = boom

    with pytest.raises(GatewayError):
        worker._execute("order.cancel", {"ticket": 5})

    row = next(iter(worker.store.intents.values()))
    assert (
        row["client_id"],
        "rejected",
        {"error": "找不到挂单", "login": 111},
    ) in worker.store.updates


def test_命令意图异常时标记unknown(make):
    worker, _, _ = make()

    def boom(method, params):
        raise RuntimeError("socket")

    worker._dispatch = boom

    with pytest.raises(RuntimeError):
        worker._execute("position.close", {"ticket": 5})

    row = next(iter(worker.store.intents.values()))
    assert (
        row["client_id"],
        "unknown",
        {"error": "RuntimeError: socket", "login": 111},
    ) in worker.store.updates


def test_手动对账要求已连接(make):
    worker, _, _ = make()
    worker._connected = False

    assert code_for(lambda: worker._reconcile_now({})) == "DISCONNECTED"


def test_手动对账写审计(make):
    worker, _, _ = make()
    worker.store.intents["_recent"] = []
    worker._reconcile = lambda *a, **k: {"checked": 2, "found": 1, "notFound": 1}

    assert worker._reconcile_now({}) == {"checked": 2, "found": 1, "notFound": 1}
    assert (
        "reconcile.manual",
        {"checked": 2, "found": 1, "notFound": 1},
    ) in worker.store.audits


# ---------- 只读模式保护性操作 ----------


def enter_readonly(worker, monkeypatch):
    """模拟只读模式：把开仓守卫设为拒绝，验证保护性动作不经过它。"""
    worker._trade_mode = "readonly"
    monkeypatch.setattr(
        mt5_worker.mt5,
        "terminal_info",
        lambda: types.SimpleNamespace(trade_allowed=True),
        raising=False,
    )

    def blocked():
        raise GatewayError("READ_ONLY", "交易未开启")

    worker._guard_trade = blocked


def test_只读模式允许平仓(make, monkeypatch):
    worker, _, state = make(positions=[position(sl=1990.0)])
    enter_readonly(worker, monkeypatch)

    out = worker._close_position({"ticket": 1})

    assert out["retcode"] == 10009
    assert state["sent"][0]["action"] == 1
    assert state["sent"][0]["position"] == 1


def test_只读模式允许撤单(make, monkeypatch):
    worker, _, state = make(orders=[pending_order()])
    enter_readonly(worker, monkeypatch)

    worker._cancel_order({"ticket": 5})

    assert state["sent"] == [{"action": 8, "order": 5}]


def test_只读模式允许收紧多头止损(make, monkeypatch):
    worker, _, state = make(positions=[position(sl=1990.0, tp=2010.0)])
    enter_readonly(worker, monkeypatch)

    worker._modify_position({"ticket": 1, "sl": 1995.0, "tp": 2010.0})

    request = state["sent"][0]
    assert request["sl"] == pytest.approx(1995.0)
    assert request["tp"] == pytest.approx(2010.0)


def test_只读模式允许收紧空头止损并补止损(make, monkeypatch):
    worker, _, state = make(positions=[position(type=1, sl=2010.0)])
    enter_readonly(worker, monkeypatch)

    worker._modify_position({"ticket": 1, "sl": 2005.0})

    assert state["sent"][0]["sl"] == pytest.approx(2005.0)

    worker2, _, state2 = make(positions=[position(sl=0.0)])
    enter_readonly(worker2, monkeypatch)

    worker2._modify_position({"ticket": 1, "sl": 1990.0})

    assert state2["sent"][0]["sl"] == pytest.approx(1990.0)


def test_只读模式禁止放宽止损或修改止盈(make, monkeypatch):
    worker, _, state = make(positions=[position(sl=1990.0, tp=2010.0)])
    enter_readonly(worker, monkeypatch)

    assert code_for(lambda: worker._modify_position({"ticket": 1, "sl": 1980.0})) == "READ_ONLY"
    assert code_for(lambda: worker._modify_position({"ticket": 1, "tp": 2015.0})) == "READ_ONLY"
    assert state["sent"] == []


def test_只读模式允许保本(make, monkeypatch):
    worker, _, state = make(positions=[position(price_open=2000.0, sl=1990.0)])
    enter_readonly(worker, monkeypatch)

    out = worker._breakeven({"ticket": 1})

    assert out["changed"] is True
    assert state["sent"][0]["sl"] == pytest.approx(2000.0)
