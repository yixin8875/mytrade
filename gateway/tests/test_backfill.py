"""手动全量回填：分段、游标持久化、暂停/继续与账户边界。"""

import time
from datetime import timedelta

from backfill import CHUNK_DAYS, MAX_DAYS, MFE_DAYS, STATE_KEY, JournalBackfill
from store import Store


class FakeJournal:
    def __init__(self) -> None:
        self.calls: list[dict] = []

    def sync_range(self, login, start, end, server_offset=None, mfe_days=180):
        self.calls.append(
            {
                "login": login,
                "start": start,
                "end": end,
                "server_offset": server_offset,
                "mfe_days": mfe_days,
                "span": (end - start).total_seconds(),
            }
        )
        return 1


def _make(store, journal, events, login=111, offset=0):
    return JournalBackfill(
        store,
        journal,
        lambda name, data: events.append((name, data)),
        lambda: login,
        lambda: offset,
    )


def test_steps_backwards_in_chunks_and_persists(tmp_path):
    store = Store(tmp_path)
    journal = FakeJournal()
    events: list[tuple[str, dict]] = []
    job = _make(store, journal, events)

    started = job.start(111, days=180)
    assert started["running"] is True
    assert started["login"] == 111

    assert job.step() is True
    assert job.step() is True
    assert job.step() is False  # 已完成不再推进

    assert len(journal.calls) == 2
    assert all(call["mfe_days"] == MFE_DAYS for call in journal.calls)
    # 从近到远：第一段结束于现在，第二段紧接在第一段之前
    assert journal.calls[0]["end"] > journal.calls[1]["end"]
    assert journal.calls[0]["start"] == journal.calls[1]["end"] - timedelta(days=1)
    assert all(call["span"] <= CHUNK_DAYS * 86400 + 86400 for call in journal.calls)

    status = job.status(111)
    assert status["done"] is True
    assert status["running"] is False
    assert status["written"] == 2
    assert events[-1] == ("journalBackfill", status)
    assert store.get_state(STATE_KEY, 111)["done"] is True


def test_resume_continues_from_persisted_cursor(tmp_path):
    store = Store(tmp_path)
    journal = FakeJournal()
    events: list[tuple[str, dict]] = []
    job = _make(store, journal, events)
    job.start(111, days=365)
    job.step()
    cursor = store.get_state(STATE_KEY, 111)["cursor"]

    # 模拟网关重启：新的对象从 state 恢复
    resumed = _make(store, journal, events)
    restored = resumed.resume(111)
    assert restored["running"] is True
    assert resumed.job is not None
    assert resumed.job["cursor"] == cursor

    while resumed.step():
        pass
    assert resumed.status(111)["done"] is True


def test_cancel_stops_progress_and_restart_can_run_again(tmp_path):
    store = Store(tmp_path)
    journal = FakeJournal()
    events: list[tuple[str, dict]] = []
    job = _make(store, journal, events)
    job.start(111, days=365)
    job.step()
    cancelled = job.cancel(111)
    assert cancelled["cancelled"] is True
    assert job.step() is False

    again = job.start(111, days=90)
    assert again["running"] is True
    assert again["cancelled"] is False


def test_only_current_account_can_backfill(tmp_path):
    store = Store(tmp_path)
    job = _make(store, FakeJournal(), [], login=111)
    try:
        job.start(222)
    except ValueError as exc:
        assert "当前连接账户" in str(exc)
    else:  # pragma: no cover - 明确失败信息
        raise AssertionError("应当拒绝非当前账户")


def test_default_range_is_bounded(tmp_path):
    store = Store(tmp_path)
    job = _make(store, FakeJournal(), [])
    status = job.start(111)
    now = int(time.time())
    start = int(time.mktime(time.strptime(status["from"], "%Y-%m-%d")))
    assert abs(start - (now - MAX_DAYS * 86400)) < 3 * 86400
