"""交易日志手动全量回填。

按 90 天一段从近到远倒序推进，每段只占用工作线程一个 tick；
游标按 login 持久化在 `state` 里，断线或重启后可以继续。
"""

from __future__ import annotations

import time
from datetime import datetime, timedelta
from typing import Any, Callable

CHUNK_DAYS = 90
MFE_DAYS = 180
MAX_DAYS = 3650
STATE_KEY = "journal.backfill"


def _now() -> int:
    return int(time.time())


def _date(ts: int | None) -> str | None:
    if ts is None:
        return None
    return datetime.fromtimestamp(int(ts)).strftime("%Y-%m-%d")


class JournalBackfill:
    def __init__(
        self,
        store: Any,
        journal: Any,
        emit: Callable[[str, Any], None],
        current_login: Callable[[], int],
        server_offset: Callable[[], int | None],
    ) -> None:
        self.store = store
        self.journal = journal
        self._emit = emit
        self._current_login = current_login
        self._server_offset = server_offset
        self.job: dict[str, Any] | None = None

    # ---------- 对外接口 ----------

    def start(self, login: int, days: int = MAX_DAYS) -> dict[str, Any]:
        login = int(login)
        current = int(self._current_login() or 0)
        if login <= 0 or login != current:
            raise ValueError("只能回填当前连接账户的历史；请先切换到该账户")
        days = max(CHUNK_DAYS, min(MAX_DAYS, int(days or MAX_DAYS)))
        job = self._load(login)
        if job and job.get("done"):
            # 已完成后再次点击：从当前时间重新扫一遍，覆盖漏掉的成交
            job = None
        if job and not job.get("cancelled"):
            self.job = job
            return self.status(login)
        now = _now()
        job = {
            "login": login,
            "floor": now - days * 86400,
            "cursor": now,
            "written": 0,
            "done": False,
            "cancelled": False,
            "startedAt": now,
            "updatedAt": now,
        }
        self.job = job
        self._save(job)
        self._publish(job)
        return self.status(login)

    def resume(self, login: int) -> dict[str, Any]:
        """重新连接后恢复未完成的回填。"""
        job = self._load(int(login))
        if job and not job.get("done") and not job.get("cancelled"):
            self.job = job
        return self.status(login)

    def status(self, login: int) -> dict[str, Any]:
        login = int(login)
        job = None
        if self.job is not None and int(self.job.get("login") or 0) == login:
            job = self.job
        else:
            job = self._load(login)
        if job is None:
            return {
                "login": login,
                "running": False,
                "done": True,
                "cancelled": False,
                "written": 0,
                "from": None,
                "to": None,
                "error": None,
            }
        return self._public(job)

    def cancel(self, login: int) -> dict[str, Any]:
        login = int(login)
        job = self.job if self.job is not None else self._load(login)
        if job is not None and int(job.get("login") or 0) == login and not job.get("done"):
            job["cancelled"] = True
            job["updatedAt"] = _now()
            self._save(job)
            self._publish(job)
        return self.status(login)

    def step(self) -> bool:
        """处理一段历史；返回是否产生了推进。由工作线程每个 tick 调用。"""
        job = self.job
        if job is None or job.get("done") or job.get("cancelled"):
            return False
        login = int(job.get("login") or 0)
        if login <= 0 or login != int(self._current_login() or 0):
            return False
        floor = int(job.get("floor") or 0)
        cursor = int(job.get("cursor") or 0)
        if floor <= 0 or cursor <= floor:
            self._finish(job)
            return True
        # 从近到远，每段最多 90 天；到 floor 就停，不越过用户要求的范围
        chunk_start = max(floor, cursor - CHUNK_DAYS * 86400)

        written = 0
        error: str | None = None
        try:
            written = int(
                self.journal.sync_range(
                    login,
                    datetime.fromtimestamp(chunk_start),
                    datetime.fromtimestamp(cursor) + timedelta(days=1),
                    server_offset=self._server_offset(),
                    mfe_days=MFE_DAYS,
                )
                or 0
            )
        except Exception as exc:  # noqa: BLE001 - 错误写进进度，交给界面提示
            error = f"{type(exc).__name__}: {exc}"

        job["written"] = int(job.get("written") or 0) + written
        job["cursor"] = chunk_start
        job["updatedAt"] = _now()
        if error is not None:
            job["error"] = error
            job["done"] = True
        elif chunk_start <= floor:
            job["done"] = True
        try:
            self.store.account_meta_touch_sync(login)
        except Exception:  # noqa: BLE001 - 元信息只是辅助数据
            pass
        self._save(job)
        self._publish(job)
        return True

    # ---------- 内部 ----------

    def _finish(self, job: dict[str, Any]) -> None:
        job["done"] = True
        job["updatedAt"] = _now()
        self._save(job)
        self._publish(job)

    def _load(self, login: int) -> dict[str, Any] | None:
        try:
            raw = self.store.get_state(STATE_KEY, login)
        except Exception:  # noqa: BLE001 - 状态读不到就当没有任务
            return None
        if not isinstance(raw, dict) or int(raw.get("login") or 0) != login:
            return None
        return raw

    def _save(self, job: dict[str, Any]) -> None:
        try:
            self.store.set_state(STATE_KEY, job, int(job["login"]))
        except Exception:  # noqa: BLE001 - 游标写不进去不影响本进程继续
            pass

    def _publish(self, job: dict[str, Any]) -> None:
        try:
            self._emit("journalBackfill", self._public(job))
        except Exception:  # noqa: BLE001 - 推送失败由状态轮询兜底
            pass

    @staticmethod
    def _public(job: dict[str, Any]) -> dict[str, Any]:
        done = bool(job.get("done"))
        cancelled = bool(job.get("cancelled"))
        return {
            "login": int(job.get("login") or 0),
            "from": _date(job.get("floor")),
            "to": _date(job.get("cursor")),
            "written": int(job.get("written") or 0),
            "done": done,
            "cancelled": cancelled,
            "running": not done and not cancelled,
            "startedAt": job.get("startedAt"),
            "updatedAt": job.get("updatedAt"),
            "error": job.get("error"),
        }
