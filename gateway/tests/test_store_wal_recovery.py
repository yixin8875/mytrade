"""启动保护：隔离不属于当前主库的 WAL。"""

import sqlite3
import struct
from pathlib import Path

import pytest

from store import Store, _probe_pair, _quarantine_broken_wal

PAGE_SIZE = 4096
SALT1 = 0x11223344
SALT2 = 0x55667788


def _checksum(data: bytes, s1: int = 0, s2: int = 0) -> tuple[int, int]:
    """SQLite WAL 校验和：按小端 32 位字成对累加（magic 0x377f0682）。"""
    assert len(data) % 8 == 0
    words = [int.from_bytes(data[i : i + 4], "little") for i in range(0, len(data), 4)]
    for i in range(0, len(words), 2):
        s1 = (s1 + words[i] + s2) & 0xFFFFFFFF
        s2 = (s2 + words[i + 1] + s1) & 0xFFFFFFFF
    return s1, s2


def _write_foreign_wal(db_path: Path) -> None:
    """写一个校验和自洽、但第 1 页是垃圾的 WAL。

    这正是升级/异常退出后旧库 WAL 被重放到新库上的形态：SQLite 接受
    校验和，随后在解析 sqlite_master 时报 "database disk image is malformed"。
    """
    header = struct.pack(">IIIIII", 0x377F0682, 3007000, PAGE_SIZE, 0, SALT1, SALT2)
    h1, h2 = _checksum(header)
    wal = header + struct.pack(">II", h1, h2)

    page = b"\xff" * PAGE_SIZE
    frame = struct.pack(">IIII", 1, 2, SALT1, SALT2)
    # 帧校验和只覆盖帧头前 8 字节（pgno + nTruncate），再接着算页数据
    c1, c2 = _checksum(frame[:8], h1, h2)
    c1, c2 = _checksum(page, c1, c2)
    wal += frame + struct.pack(">II", c1, c2) + page

    db_path.with_name(db_path.name + "-wal").write_bytes(wal)
    shm = db_path.with_name(db_path.name + "-shm")
    if shm.exists():
        shm.unlink()


def _make_healthy_db(tmp_path: Path) -> Path:
    db_path = tmp_path / "data" / "mytrade.db"
    db_path.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(db_path)
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER)")
    con.execute("INSERT INTO state VALUES ('probe', '{\"v\": 1}', 123)")
    con.commit()
    con.close()
    return db_path


def test_正常数据库不做隔离(tmp_path):
    db_path = _make_healthy_db(tmp_path)

    store = Store(tmp_path)

    assert store.wal_quarantined is None
    assert store.get_state("probe") == {"v": 1}
    assert not list(db_path.parent.glob("mytrade.db-wal.corrupt-*"))


def test_损坏wal被隔离且主库数据保留(tmp_path):
    db_path = _make_healthy_db(tmp_path)
    _write_foreign_wal(db_path)
    # 确认合成 WAL 真的会让 SQLite 读不了，同时主库单独可读
    assert _probe_pair(db_path, with_wal=True) == "broken"
    assert _probe_pair(db_path, with_wal=False) == "ok"

    store = Store(tmp_path)

    assert store.wal_quarantined is not None
    assert store.wal_quarantined.name.startswith("mytrade.db-wal.corrupt-")
    assert store.get_state("probe") == {"v": 1}
    # 留档不删除，现场还能人工排查；新连接会另建一个干净的 WAL
    assert store.wal_quarantined.exists()

    audit = list((tmp_path / "audit").glob("*.jsonl"))
    assert audit and "database.wal_quarantined" in audit[0].read_text(encoding="utf-8")


def test_主库本身损坏时不隔离wal(tmp_path):
    db_path = tmp_path / "data" / "mytrade.db"
    db_path.parent.mkdir(parents=True, exist_ok=True)
    db_path.write_bytes(b"\x00" * PAGE_SIZE)
    wal = db_path.with_name("mytrade.db-wal")
    wal.write_bytes(b"not a wal")

    assert _quarantine_broken_wal(db_path) is None
    assert wal.exists()
    assert not list(db_path.parent.glob("*.corrupt-*"))

    with pytest.raises(sqlite3.DatabaseError):
        Store(tmp_path)
