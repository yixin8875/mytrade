"""跨账户统计与导出：scope 合并、币种分组、账户信息回显。"""

import csv
import time

from exporter import export_journal
from journal import TradeJournal
from store import Store


def _row(login: int, position_id: int, close_time: int, profit: float) -> dict:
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
        "server_offset": 0,
    }


def _store(tmp_path) -> Store:
    store = Store(tmp_path)
    now = int(time.time())
    store.upsert_journal(_row(111, 1, now - 300, 40.0))
    store.upsert_journal(_row(111, 2, now - 200, -10.0))
    store.upsert_journal(_row(222, 1, now - 100, 25.0))
    store.account_meta_upsert(111, label="主账户", currency="USD")
    store.account_meta_upsert(222, label="副账户", currency="EUR")
    return store


def _scope(logins: list[int]) -> dict:
    return {
        "mode": "all" if len(logins) > 1 else "current",
        "logins": logins,
        "currentLogin": 111,
    }


def test_stats_all_scope_merges_accounts_per_currency(tmp_path):
    store = _store(tmp_path)
    stats = TradeJournal(store).stats(
        days=0,
        login=111,
        server_offset=0,
        timezone_offset_min=0,
        scope=_scope([111, 222]),
        accounts=store.account_meta_list(),
    )

    assert stats["scope"]["logins"] == [111, 222]
    assert stats["summary"]["trades"] == 3
    accounts = {item["login"]: item for item in stats["accounts"]}
    assert accounts[111]["label"] == "主账户"
    assert accounts[111]["currency"] == "USD"
    assert accounts[111]["trades"] == 2
    assert accounts[111]["netPnl"] == 30.0
    assert accounts[222]["label"] == "副账户"
    assert accounts[222]["currency"] == "EUR"
    assert accounts[222]["trades"] == 1
    assert accounts[222]["netPnl"] == 25.0
    # 多币种时金额不跨币种相加，曲线也分币种给出
    assert stats["mixedCurrency"] is True
    assert stats["summary"]["netPnl"] is None
    assert stats["curve"] == []
    groups = {item["key"]: item for item in stats["currencyGroups"]}
    assert set(groups) == {"USD", "EUR"}
    assert groups["USD"]["summary"]["netPnl"] == 30.0
    assert groups["EUR"]["summary"]["netPnl"] == 25.0
    assert groups["USD"]["curve"][-1]["cum"] == 30.0


def test_stats_same_currency_keeps_merged_amounts(tmp_path):
    store = _store(tmp_path)
    store.account_meta_upsert(222, currency="USD")
    stats = TradeJournal(store).stats(
        days=0,
        login=111,
        server_offset=0,
        timezone_offset_min=0,
        scope=_scope([111, 222]),
        accounts=store.account_meta_list(),
    )

    assert stats["mixedCurrency"] is False
    assert stats["summary"]["netPnl"] == 55.0
    assert stats["curve"][-1]["cum"] == 55.0
    assert len(stats["currencyGroups"]) == 1


def test_stats_current_scope_stays_single_account(tmp_path):
    store = _store(tmp_path)
    stats = TradeJournal(store).stats(
        days=0,
        login=111,
        server_offset=0,
        timezone_offset_min=0,
        scope={"mode": "current", "logins": [111], "currentLogin": 111},
        accounts=store.account_meta_list(),
    )

    assert stats["summary"]["trades"] == 2
    assert stats["summary"]["netPnl"] == 30.0
    assert stats["mixedCurrency"] is False
    assert [item["login"] for item in stats["accounts"]] == [111]


def test_removed_account_keeps_history_and_is_marked(tmp_path):
    store = _store(tmp_path)
    store.account_meta_mark_removed(222)
    stats = TradeJournal(store).stats(
        days=0,
        login=111,
        server_offset=0,
        timezone_offset_min=0,
        scope=_scope([111, 222]),
        accounts=store.account_meta_list(),
    )

    removed = next(item for item in stats["accounts"] if item["login"] == 222)
    assert removed["removed"] is True
    assert removed["trades"] == 1


def test_export_journal_includes_account_and_currency(tmp_path):
    store = _store(tmp_path)
    out = export_journal(
        store,
        login=111,
        days=0,
        scope={"mode": "all", "logins": [111, 222], "currentLogin": 111},
        accounts=store.account_meta_list(),
    )

    text = (tmp_path / "exports" / out["name"]).read_text(encoding="utf-8-sig")
    rows = list(csv.reader(text.splitlines()))
    assert rows[0][:4] == ["登录", "账户名称", "币种", "持仓号"]
    assert out["rows"] == 3
    labels = {(row[0], row[1], row[2]) for row in rows[1:]}
    assert labels == {("111", "主账户", "USD"), ("222", "副账户", "EUR")}
