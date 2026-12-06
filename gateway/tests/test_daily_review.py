"""盘后 3 分钟总结：按日汇总、保存窗口与纪律拦截计数。"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest

from daily_review import DailyReview, DailyReviewError
from routines import Routines
from store import Store


@pytest.fixture()
def store(tmp_path):
    instance = Store(tmp_path)
    # 固定 UTC，日界与 epoch 计算都直观
    instance.review_setting_set("timezone_offset_min", 0)
    return instance


def _today() -> datetime:
    return datetime.now(timezone.utc)


def _journal_record(ticket: int, profit: float, risk: float, mae: float | None) -> dict:
    close = int(_today().replace(hour=12, minute=0, second=0, microsecond=0).timestamp())
    return {
        "login": 1,
        "position_id": ticket,
        "symbol": "EURUSD",
        "side": "buy",
        "volume": 0.1,
        "entry_price": 1.08,
        "exit_price": 1.09,
        "profit": profit,
        "swap": 0,
        "commission": 0,
        "open_time": close - 600,
        "close_time": close,
        "duration_sec": 600,
        "mfe": 120,
        "mae": mae,
        "risk": risk,
        "risk_source": "order",
    }


def _execution(
    store: Store, client_id: str, spread: float | None, slippage=None, state="filled"
):
    store.record_execution(
        {
            "client_id": client_id,
            "login": 1,
            "ticket": 1,
            "symbol": "EURUSD",
            "side": "buy",
            "type": "market",
            "volume": 0.1,
            "requested_price": 1.08,
            "fill_price": 1.0802,
            "spread_points": spread,
            "slippage_points": slippage,
            "latency_ms": 30,
            "retcode": 0,
            "state": state,
            "reason": None,
            "created_at": int(_today().timestamp()),
        }
    )


def test_预览汇总当天交易执行纪律与例行(store: Store):
    store.upsert_journal(_journal_record(1, 150.0, 100.0, -30.0))
    store.upsert_journal(_journal_record(2, -50.0, 100.0, -80.0))
    _execution(store, "e1", 1.0, 0.0)
    _execution(store, "e2", 1.4, 0.4)
    _execution(store, "e3", None, None, state="rejected")

    store.pre_trade_gate_start(1, "c1", None, "block", ["a"])
    store.pre_trade_gate_update(1, "c1", "passed")
    store.pre_trade_gate_start(1, "c2", None, "block", ["a"])
    store.audit("discipline.blocked", {"clientId": "c2", "missing": ["a"]})
    # 别的账户 / 别的 client 不计入
    store.audit("discipline.blocked", {"clientId": "other", "missing": ["a"]})

    routines = Routines(store)
    weekday = routines._today().isoweekday()
    routine = routines.save(
        {"title": "收盘复盘", "phase": "post", "weekdays": [weekday]}, 1
    )["routine"]
    routines.toggle(
        {
            "id": routine["id"],
            "date": routines._today().strftime("%Y-%m-%d"),
            "done": True,
        },
        1,
    )

    daily = DailyReview(store, None, routines)
    payload = daily.preview({}, 1, 0)

    metrics = payload["metrics"]
    assert payload["day"] == payload["today"]
    assert payload["editable"] is True
    assert payload["review"] is None
    assert metrics["trades"] == 2
    assert metrics["wins"] == 1
    assert metrics["losses"] == 1
    assert metrics["winRate"] == 50.0
    assert metrics["netPnl"] == 100.0
    assert metrics["avgR"] == 0.5
    assert metrics["totalR"] == 1.0
    assert metrics["maxDrawdownR"] == 0.5
    assert metrics["maxFloatingLoss"] == -80.0
    assert metrics["orders"] == 3
    assert metrics["rejected"] == 1
    assert metrics["avgSpread"] == 1.2
    assert metrics["avgSlippage"] == 0.2

    discipline = metrics["discipline"]
    assert discipline["attempts"] == 2
    assert discipline["passed"] == 1
    assert discipline["blocked"] == 1
    assert discipline["pending"] == 1
    assert discipline["completionRate"] == 1.0

    assert metrics["routines"]["postTotal"] == 1
    assert metrics["routines"]["postDone"] == 1
    assert metrics["routines"]["postRate"] == 1.0


def test_保存读取与最近列表(store: Store):
    daily = DailyReview(store, None, Routines(store))
    day = daily._today().strftime("%Y-%m-%d")

    saved = daily.save(
        {"date": day, "best": " 按计划入场 ", "worst": "追单", "next": "只做 A 级 setup"},
        1,
    )
    assert saved["day"] == day
    assert saved["review"]["best"] == "按计划入场"
    assert saved["review"]["worst"] == "追单"

    fetched = daily.get({"date": day}, 1)
    assert fetched["review"]["next"] == "只做 A 级 setup"

    listed = daily.list({"days": 7}, 1)
    assert [item["day"] for item in listed["reviews"]] == [day]

    # 再存一次覆盖，不新增行
    daily.save({"date": day, "best": "改一下", "worst": "", "next": ""}, 1)
    listed = daily.list({"days": 30}, 1)
    assert len(listed["reviews"]) == 1
    assert listed["reviews"][0]["best"] == "改一下"


def test_只能写最近七天(store: Store):
    daily = DailyReview(store, None, Routines(store))
    old = (daily._today() - timedelta(days=8)).strftime("%Y-%m-%d")
    future = (daily._today() + timedelta(days=1)).strftime("%Y-%m-%d")

    for day in (old, future):
        with pytest.raises(DailyReviewError) as exc:
            daily.save({"date": day, "best": "x"}, 1)
        assert exc.value.code == "LOCKED"

    payload = daily.preview({"date": old}, 1, 0)
    assert payload["editable"] is False


def test_日期格式错误(store: Store):
    daily = DailyReview(store, None, Routines(store))
    with pytest.raises(DailyReviewError) as exc:
        daily.preview({"date": "2026/11/30"}, 1, 0)
    assert exc.value.code == "BAD_DATE"


def test_列表天数被限制(store: Store):
    daily = DailyReview(store, None, Routines(store))
    assert daily.list({"days": 999}, 1)["days"] == 90
    assert daily.list({"days": 0}, 1)["days"] == 1
    assert daily.list({"days": "bad"}, 1)["days"] == 7


def test_服务器时区未知也能预览(store: Store):
    store.upsert_journal(_journal_record(1, 150.0, 100.0, -30.0))
    daily = DailyReview(store, None, Routines(store))

    payload = daily.preview({}, 1, None)

    assert payload["metrics"]["trades"] == 1
    assert payload["metrics"]["netPnl"] == 150.0


def test_没有数据也返回空结构(store: Store):
    daily = DailyReview(store, None, Routines(store))
    metrics = daily.preview({}, 1, 0)["metrics"]
    assert metrics["trades"] == 0
    assert metrics["netPnl"] == 0.0
    assert metrics["avgR"] is None
    assert metrics["maxFloatingLoss"] is None
    assert metrics["orders"] == 0
    assert metrics["discipline"]["attempts"] == 0
