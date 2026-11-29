"""账户元信息与跨账户查询。"""

import time

from store import Store


def _journal(login: int, position_id: int, close_time: int, profit: float = 10.0) -> dict:
    return {
        "login": login,
        "position_id": position_id,
        "symbol": "EURUSD",
        "side": "buy",
        "volume": 0.1,
        "entry_price": 1.08,
        "exit_price": 1.085,
        "profit": profit,
        "open_time": close_time - 60,
        "close_time": close_time,
        "duration_sec": 60,
    }


def test_upsert_keeps_existing_fields_and_clears_removed(tmp_path):
    store = Store(tmp_path)
    store.account_meta_upsert(11, label="主账户", server="Broker-Demo", currency="USD")
    store.account_meta_mark_removed(11)
    assert store.account_meta_list()[0]["removed_at"] is not None

    store.account_meta_upsert(11, last_server_offset=3600)
    row = store.account_meta_list()[0]
    assert row["label"] == "主账户"
    assert row["currency"] == "USD"
    assert row["last_server_offset"] == 3600
    assert row["removed_at"] is None


def test_upsert_ignores_blank_strings(tmp_path):
    store = Store(tmp_path)
    store.account_meta_upsert(11, label="主账户", server="Broker")
    store.account_meta_upsert(11, label="  ", server="")
    row = store.account_meta_list()[0]
    assert row["label"] == "主账户"
    assert row["server"] == "Broker"


def test_sync_touch_updates_trade_range(tmp_path):
    store = Store(tmp_path)
    store.account_meta_touch_sync(11, 100, 200)
    store.account_meta_touch_sync(11, 50, 150)
    row = store.account_meta_list()[0]
    assert row["first_trade_at"] == 50
    assert row["last_trade_at"] == 200
    assert row["last_sync_at"] is not None


def test_migration_backfills_known_logins(tmp_path):
    store = Store(tmp_path)
    store.upsert_journal(_journal(11, 1, 100))
    store.upsert_journal(_journal(11, 2, 200))
    store.upsert_journal(_journal(22, 3, 300))

    reopened = Store(tmp_path)
    rows = {row["login"]: row for row in reopened.account_meta_list()}
    assert set(rows) == {11, 22}
    assert rows[11]["label"] == "登录号 11"
    assert rows[11]["trades"] == 2
    assert rows[11]["first_close_time"] == 100
    assert rows[11]["last_close_time"] == 200


def test_journal_queries_accept_login_lists(tmp_path):
    store = Store(tmp_path)
    store.upsert_journal(_journal(11, 1, 100))
    store.upsert_journal(_journal(22, 2, 200))
    store.upsert_journal(_journal(33, 3, 300))

    rows = store.journal_list(limit=10, since=0, logins=[11, 22])
    assert [row["login"] for row in rows] == [22, 11]

    between = store.journal_between(0, 1000, logins=[11, 33])
    assert [row["position_id"] for row in between] == [1, 3]

    exported = store.journal_export(logins=[33])
    assert [row["position_id"] for row in exported] == [3]

    assert store.journal_list(limit=10, logins=[]) == []


def test_execution_list_accepts_login_lists(tmp_path):
    store = Store(tmp_path)
    now = int(time.time())
    for login, client_id in ((11, "a"), (22, "b")):
        store.record_execution(
            {
                "client_id": client_id,
                "login": login,
                "symbol": "EURUSD",
                "side": "buy",
                "type": "market",
                "volume": 0.1,
                "state": "filled",
                "created_at": now,
            }
        )

    rows = store.execution_list(days=1, logins=[11])
    assert [row["client_id"] for row in rows] == ["a"]
