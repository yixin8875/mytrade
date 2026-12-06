"""挑战进度与风险预算：规则校验、目标/回撤/交易日计算与状态判定。"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest

from challenge import Challenge, ChallengeError
from store import Store


@pytest.fixture()
def store(tmp_path):
    instance = Store(tmp_path)
    instance.review_setting_set("timezone_offset_min", 0)
    return instance


def _today():
    return datetime.now(timezone.utc).date()


def _account(balance: float = 10320.0) -> dict:
    return {
        "login": 1,
        "currency": "USD",
        "balance": balance,
        "equity": balance,
    }


def _config(**overrides) -> dict:
    payload = {
        "name": "10% 挑战",
        "startDay": _today().strftime("%Y-%m-%d"),
        "startBalance": 10000.0,
        "profitTargetPct": 8.0,
        "maxDailyLossPct": 4.0,
        "maxTotalLossPct": 8.0,
        "minTradingDays": 2,
        "durationDays": 30,
        "riskPerTradePct": 0.5,
    }
    payload.update(overrides)
    return payload


def _risk(daily_loss: float = 120.0) -> dict:
    return {"dailyLoss": daily_loss}


def _journal(store: Store, ticket: int, day_offset: int, profit: float = 0.0):
    close = datetime.now(timezone.utc).replace(
        hour=12, minute=0, second=0, microsecond=0
    ) - timedelta(days=day_offset)
    store.upsert_journal(
        {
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
            "open_time": int(close.timestamp()) - 600,
            "close_time": int(close.timestamp()),
            "duration_sec": 600,
        }
    )


def _get(challenge: Challenge, **params):
    return challenge.get(params, 1, _account(), _risk(), 0)


def test_保存并读取规则(store: Store):
    challenge = Challenge(store, None)
    saved = challenge.save({"config": _config()}, 1, _account())
    assert saved["config"]["name"] == "10% 挑战"
    assert saved["config"]["startBalance"] == 10000.0
    assert store.challenge_get(1) == saved["config"]

    # 不传起始余额时回退到账户当前余额
    saved = challenge.save(
        {"startBalance": 0, "name": "回退"}, 1, _account(12000.0)
    )
    assert saved["config"]["startBalance"] == 12000.0


def test_规则校验(store: Store):
    challenge = Challenge(store, None)
    with pytest.raises(ChallengeError) as exc:
        challenge.save({"startBalance": 10000, "startDay": "2026/12/01"}, 1, None)
    assert exc.value.code == "BAD_DATE"

    with pytest.raises(ChallengeError) as exc:
        challenge.save({"startBalance": 0}, 1, {"balance": 0})
    assert exc.value.code == "BAD_BALANCE"

    with pytest.raises(ChallengeError) as exc:
        challenge.save(
            {"startBalance": 10000, "maxDailyLossPct": 0, "maxTotalLossPct": 0},
            1,
            None,
        )
    assert exc.value.code == "BAD_LOSS"


def test_进度与风险预算(store: Store):
    challenge = Challenge(store, None)
    start = _today() - timedelta(days=2)
    challenge.save({"config": _config(startDay=start.strftime("%Y-%m-%d"))}, 1, None)
    _journal(store, 1, 1, 200)
    _journal(store, 2, 0, 120)

    payload = _get(challenge)
    progress = payload["progress"]
    assert payload["config"]["startDay"] == start.strftime("%Y-%m-%d")
    assert progress["status"] == "active"
    assert progress["profit"] == 320.0
    assert progress["profitPct"] == 3.2
    assert progress["targetAmount"] == 800.0
    assert progress["targetRemaining"] == 480.0
    assert progress["targetProgress"] == 0.4
    # 第 3/30 天，按比例应完成 80，实际 320 → 领先 240
    assert progress["daysElapsed"] == 3
    assert progress["daysLeft"] == 28
    assert progress["paceDelta"] == 240.0
    assert progress["onPace"] is True
    assert progress["dailyLimit"] == 400.0
    assert progress["dailyLoss"] == 120.0
    assert progress["dailyRemaining"] == 280.0
    assert progress["dailyUsed"] == 0.3
    assert progress["totalDrawdown"] == 0.0
    assert progress["totalRemaining"] == 800.0
    assert progress["tradingDays"] == 2
    assert progress["riskAmount"] == 51.6
    assert progress["riskBudgetTrades"] == 5


def test_服务器时区未知也能读取进度(store: Store):
    challenge = Challenge(store, None)
    start = _today() - timedelta(days=2)
    challenge.save({"config": _config(startDay=start.strftime("%Y-%m-%d"))}, 1, None)
    _journal(store, 1, 1, 200)
    _journal(store, 2, 0, 120)

    payload = challenge.get({}, 1, _account(), _risk(), None)

    assert payload["progress"]["tradingDays"] == 2
    assert payload["progress"]["status"] == "active"


def test_达标状态(store: Store):
    challenge = Challenge(store, None)
    start = _today() - timedelta(days=1)
    challenge.save(
        {"config": _config(startDay=start.strftime("%Y-%m-%d"))}, 1, None
    )
    _journal(store, 1, 1, 500)
    _journal(store, 2, 0, 400)
    payload = challenge.get({}, 1, _account(10900.0), _risk(0), 0)
    assert payload["progress"]["status"] == "passed"


def test_触发单日上限(store: Store):
    challenge = Challenge(store, None)
    challenge.save({"config": _config()}, 1, None)
    payload = challenge.get({}, 1, _account(9900.0), _risk(400.0), 0)
    assert payload["progress"]["status"] == "daily_loss"


def test_触发总回撤上限(store: Store):
    challenge = Challenge(store, None)
    challenge.save({"config": _config()}, 1, None)
    payload = challenge.get({}, 1, _account(9100.0), _risk(0), 0)
    assert payload["progress"]["status"] == "total_loss"
    assert payload["progress"]["totalDrawdown"] == 900.0
    assert payload["progress"]["totalRemaining"] == 0.0


def test_到期状态(store: Store):
    challenge = Challenge(store, None)
    start = _today() - timedelta(days=40)
    challenge.save(
        {"config": _config(startDay=start.strftime("%Y-%m-%d"), durationDays=30)},
        1,
        None,
    )
    progress = _get(challenge)["progress"]
    assert progress["expired"] is True
    assert progress["daysLeft"] == 0
    assert progress["status"] == "expired"


def test_未连接账户时进度降级(store: Store):
    challenge = Challenge(store, None)
    challenge.save({"config": _config()}, 1, None)
    payload = challenge.get({}, 1, None, None, 0)
    progress = payload["progress"]
    assert progress["profit"] is None
    assert progress["profitPct"] is None
    assert progress["dailyRemaining"] is None
    assert progress["totalRemaining"] is None
    assert progress["riskAmount"] is None
    assert payload["account"]["balance"] == 0.0


def test_删除规则(store: Store):
    challenge = Challenge(store, None)
    challenge.save({"config": _config()}, 1, None)
    assert challenge.reset({}, 1) == {"config": None}
    assert store.challenge_get(1) is None
