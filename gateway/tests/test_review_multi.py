"""复盘/日历/评分的跨账户口径：逐行时区与币种分组。"""

from datetime import datetime, timedelta, timezone

import pytest

from review import Review
from score import Score
from store import Store


def _row(login: int, position_id: int, close_time: int, profit: float, offset):
    return {
        "login": login,
        "position_id": position_id,
        "symbol": "EURUSD",
        "side": "buy",
        "volume": 0.1,
        "entry_price": 1.08,
        "exit_price": 1.085,
        "profit": profit,
        "open_time": close_time - 600,
        "close_time": close_time,
        "duration_sec": 600,
        "risk": 20.0,
        "risk_source": "journal",
        "server_offset": offset,
    }


def _midnight(day) -> int:
    return int(datetime(day.year, day.month, day.day, tzinfo=timezone.utc).timestamp())


def _store(tmp_path):
    store = Store(tmp_path)
    store.review_setting_set("timezone_offset_min", 0)
    today = datetime.now(timezone.utc).date()
    # 同一条服务器时间：UTC 账户归今天，UTC+2 账户归昨天
    close_time = _midnight(today) + 30 * 60
    store.upsert_journal(_row(111, 1, close_time, 10.0, 0))
    store.upsert_journal(_row(222, 1, close_time, 20.0, 7200))
    store.account_meta_upsert(111, label="主账户", currency="USD", last_server_offset=0)
    store.account_meta_upsert(222, label="副账户", currency="EUR", last_server_offset=7200)
    return store, today, close_time


def _scope(logins, current=111):
    return {"mode": "all", "logins": logins, "currentLogin": current}


def test_trades_uses_each_rows_offset(tmp_path):
    store, today, _ = _store(tmp_path)
    review = Review(store)

    out = review.trades(
        {"days": 7},
        111,
        0,
        scope=_scope([111, 222]),
        accounts=store.account_meta_list(),
    )

    assert out["scope"]["logins"] == [111, 222]
    assert len(out["trades"]) == 2
    by_login = {item["login"]: item for item in out["trades"]}
    assert by_login[111]["day"] == today.strftime("%Y-%m-%d")
    assert by_login[222]["day"] == (today - timedelta(days=1)).strftime("%Y-%m-%d")
    assert by_login[111]["accountLabel"] == "主账户"
    assert by_login[222]["accountLabel"] == "副账户"
    assert out["unknownTimezone"] == 0


def test_trades_skips_day_for_unknown_timezone(tmp_path):
    store, today, close_time = _store(tmp_path)
    store.upsert_journal(_row(333, 1, close_time, 5.0, None))
    store.account_meta_upsert(333, label="旧账户", currency="USD")
    review = Review(store)

    out = review.trades(
        {"days": 7},
        111,
        0,
        scope=_scope([111, 333]),
        accounts=store.account_meta_list(),
    )

    row = next(item for item in out["trades"] if item["login"] == 333)
    assert row["day"] is None
    assert out["unknownTimezone"] == 1


def test_calendar_merges_accounts_and_groups_currency(tmp_path):
    store, today, _ = _store(tmp_path)
    review = Review(store)
    month = today.strftime("%Y-%m")

    out = review.calendar(
        {"month": month},
        111,
        0,
        scope=_scope([111, 222]),
        accounts=store.account_meta_list(),
    )

    assert out["scope"]["logins"] == [111, 222]
    assert out["mixedCurrency"] is True
    assert {item["key"] for item in out["currencyGroups"]} == {"USD", "EUR"}
    # 多币种默认只展示其中一组，金额不跨币种相加
    assert out["summary"]["trades"] == 1
    assert out["summary"]["net"] in (10.0, 20.0)
    groups = {item["key"]: item for item in out["currencyGroups"]}
    usd_days = {
        day["date"]: day
        for week in groups["USD"]["weeks"]
        for day in week["days"]
        if day
    }
    eur_days = {
        day["date"]: day
        for week in groups["EUR"]["weeks"]
        for day in week["days"]
        if day
    }
    assert usd_days[today.strftime("%Y-%m-%d")]["net"] == 10.0
    if (today - timedelta(days=1)).month == today.month:
        assert eur_days[(today - timedelta(days=1)).strftime("%Y-%m-%d")]["net"] == 20.0


def test_adherence_aggregates_accounts_read_only(tmp_path):
    store, _, _ = _store(tmp_path)
    review = Review(store)
    book_a = review.strategy_save({"name": "A", "rules": ["规则1"]}, 111)["playbook"]
    book_b = review.strategy_save(
        {"name": "B", "rules": ["规则1", "规则2"]}, 222
    )["playbook"]

    review.trade_note_save({"positionId": 1, "playbookId": book_a["id"]}, 111)
    review.check(
        {"positionId": 1, "playbookId": book_a["id"], "rule": "规则1", "followed": True},
        111,
    )
    review.trade_note_save({"positionId": 1, "playbookId": book_b["id"]}, 222)
    review.check(
        {"positionId": 1, "playbookId": book_b["id"], "rule": "规则1", "followed": True},
        222,
    )
    review.check(
        {"positionId": 1, "playbookId": book_b["id"], "rule": "规则2", "followed": False},
        222,
    )

    out = review.adherence(
        {"days": 7},
        111,
        0,
        scope=_scope([111, 222]),
        accounts=store.account_meta_list(),
    )

    assert out["scope"]["logins"] == [111, 222]
    # 策略明细仍只属于当前账户
    assert [book["id"] for book in out["books"]] == [book_a["id"]]
    by_login = {item["login"]: item for item in out["accounts"]}
    assert by_login[111]["accountLabel"] == "主账户"
    assert by_login[111]["rate"] == 1.0
    assert by_login[111]["total"] == 1
    assert by_login[222]["accountLabel"] == "副账户"
    assert by_login[222]["rate"] == pytest.approx(0.5)
    assert by_login[222]["books"] == 1
    assert by_login[222]["timezoneKnown"] is True


def test_score_reads_all_scope_trades(tmp_path):
    store, _, _ = _store(tmp_path)
    score = Score(store, Review(store))

    out = score.get(
        {"days": 7},
        111,
        0,
        scope=_scope([111, 222]),
        accounts=store.account_meta_list(),
    )

    assert out["sample"]["trades"] == 2
