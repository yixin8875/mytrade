"""覆盖测试共用的 worker 假依赖。

只在测试里使用，不参与产品运行。现有测试各自定义 FakeStore/FakeConfig；
新增的覆盖测试统一从这里取，避免每个文件重复几百行脚手架。
"""

from __future__ import annotations

import threading
import types
from pathlib import Path
from typing import Any

import mt5_worker
from mt5_worker import Mt5Worker

LIMITS = {
    "max_lot": 1.0,
    "max_risk_pct": 1.0,
    "size_cut_factor": 0.5,
    "size_cut_days": 3,
    "max_positions": 3,
    "daily_loss_mode": "percent",
    "daily_loss_pct": 2.0,
    "daily_loss_amount": 0.0,
    "daily_flatten_pct": 95.0,
    "max_trades_per_day": 8,
    "max_consecutive_losses": 3,
    "cooldown_minutes": 30,
    "max_spread_points": 0,
}


class FakeConfig:
    def __init__(self) -> None:
        self.profiles = [
            {
                "id": "a",
                "label": "主账户",
                "login": 111,
                "server": "S1",
                "terminal_path": "C:/a.exe",
                "risk": {"max_lot": 2.0},
            },
            {
                "id": "b",
                "label": "副账户",
                "login": 222,
                "server": "S2",
                "terminal_path": "C:/b.exe",
                "risk": {},
            },
        ]
        self.active = "a"
        self.allow_live = False
        self.magic = 260511
        self.deviation_points = 20
        self.trailing_step_points = 10
        self.trade_mode = "demo"
        self.alert_channels: list[dict] = []
        self.public_channels: list[dict] = []
        self.saved_channels: list[dict] = []
        self.deleted_channels: list[str] = []
        self.update_error: Exception | None = None
        self.save_error: Exception | None = None

    def active_profile(self) -> dict:
        return next(
            (p for p in self.profiles if p["id"] == self.active), self.profiles[0]
        )

    def account_profiles(self) -> list[dict]:
        return [dict(p) for p in self.profiles]

    def configured_accounts(self) -> list[dict]:
        return self.account_profiles()

    def _profile(self, account_id: str) -> dict | None:
        return next((p for p in self.profiles if p["id"] == account_id), None)

    def risk_limits(self, account_id: str | None = None) -> dict:
        profile = self._profile(account_id or self.active)
        limits = dict(LIMITS)
        if profile:
            limits.update(profile.get("risk") or {})
        return limits

    def account_risk(self, account_id: str) -> dict:
        profile = self._profile(account_id)
        return dict(profile.get("risk") or {}) if profile else {}

    def public(self) -> dict:
        return {
            "tradeMode": self.trade_mode,
            "allowLive": self.allow_live,
            "accounts": self.account_profiles(),
        }

    def update(self, patch: dict) -> dict:
        if self.update_error:
            raise self.update_error
        return {"config": self.public(), "limits": self.risk_limits()}

    def set_active_account(self, account_id: str) -> dict:
        if self._profile(account_id) is None:
            raise ValueError(f"未知账户: {account_id}")
        self.active = account_id
        return self.active_profile()

    def set_account_risk(self, account_id: str, patch: dict) -> dict:
        if self._profile(account_id) is None:
            raise ValueError(f"未知账户: {account_id}")
        return {"accounts": self.account_profiles(), **self.public()}

    def preview_update_limits(self, account_id: str | None, patch: dict) -> dict:
        profile = self._profile(account_id or self.active)
        overrides = dict(profile.get("risk") or {}) if profile else {}
        limits = dict(LIMITS)
        for key in LIMITS:
            if key in overrides:
                limits[key] = overrides[key]
            elif key in patch:
                limits[key] = patch[key]
        return limits

    def preview_account_risk(self, account_id: str, patch: dict) -> dict:
        profile = self._profile(account_id)
        if profile is None:
            raise ValueError(f"未知账户: {account_id}")
        overrides = dict(profile.get("risk") or {})
        for key, value in patch.items():
            if value is None:
                overrides.pop(key, None)
            else:
                overrides[key] = value
        limits = dict(LIMITS)
        limits.update(overrides)
        return limits

    def set_allow_live(self, allow: bool) -> dict:
        self.allow_live = allow
        return self.public()

    def channels_public(self) -> list[dict]:
        return [dict(item) for item in self.public_channels]

    def ensure_channel_ids(self) -> list[dict]:
        return self.alert_channels

    def save_channel(self, incoming: dict) -> dict:
        if self.save_error:
            raise self.save_error
        self.saved_channels.append(dict(incoming))
        channel = {
            "id": "ch1",
            "type": str(incoming.get("type") or ""),
            "typeLabel": "Telegram",
            "name": str(incoming.get("name") or "Telegram"),
            "fields": {},
            "secretKeys": [],
        }
        self.public_channels = [channel]
        return {"channel": channel, "channels": self.public_channels}

    def delete_channel(self, channel_id: str) -> dict:
        if self.save_error:
            raise self.save_error
        self.deleted_channels.append(channel_id)
        deleted = next(
            (item for item in self.public_channels if item.get("id") == channel_id),
            {"id": channel_id},
        )
        self.public_channels = [
            item for item in self.public_channels if item.get("id") != channel_id
        ]
        return {"deleted": deleted, "channels": self.public_channels}


class RecordingStore:
    """记录调用；未显式实现的方法按 ``returns`` 返回（默认 None）。

    需要真实行为的少数方法（审计、状态、账户元信息）单独实现。
    """

    def __init__(self, base_dir: Path | str | None = None) -> None:
        self.base_dir = Path(base_dir or "C:/data")
        self.audits: list[tuple[str, Any]] = []
        self.calls: list[tuple[str, tuple, dict]] = []
        self.state: dict[Any, Any] = {}
        self.returns: dict[str, Any] = {}
        self.integrity: Any = {"ok": True, "messages": []}

    # ---- 显式行为 ----
    def audit(self, kind: str, payload: Any) -> None:
        self.audits.append((kind, payload))

    def get_state(self, key: str, login: int = 0) -> Any:
        if (key, login) in self.state:
            return self.state[(key, login)]
        return self.state.get(key)

    def set_state(self, key: str, value: Any, login: int = 0) -> None:
        self.state[(key, login)] = value

    def integrity_check(self, repair: bool = False) -> dict:
        if isinstance(self.integrity, Exception):
            raise self.integrity
        return dict(self.integrity or {"ok": True, "messages": []})

    def account_meta_list(self) -> list[dict]:
        self.calls.append(("account_meta_list", (), {}))
        return list(self.returns.get("account_meta_list") or [])

    def account_meta_get(self, login: int) -> dict | None:
        self.calls.append(("account_meta_get", (login,), {}))
        return self.returns.get("account_meta_get")

    def account_meta_logins(self) -> list[int]:
        self.calls.append(("account_meta_logins", (), {}))
        return list(self.returns.get("account_meta_logins") or [])

    # ---- 其它方法一律记录 ----
    def __getattr__(self, name: str):
        if name.startswith("_"):
            raise AttributeError(name)

        def call(*args, **kwargs):
            self.calls.append((name, args, kwargs))
            value = self.returns.get(name)
            if callable(value):
                return value(*args, **kwargs)
            return value

        return call

    def called(self, name: str) -> list[tuple]:
        return [item for item in self.calls if item[0] == name]


class FakeAccountMgr:
    def __init__(self) -> None:
        self.passwords = {"a": "pw-a", "b": "pw-b"}
        self.password_error: Exception | None = None
        self.create_result = {"id": "new", "seeded": False}
        self.update_result = {
            "id": "a",
            "connectionChanged": False,
            "passwordChanged": False,
        }
        self.delete_result = {"id": "b"}

    def has_password(self, account_id: str) -> bool:
        return account_id in self.passwords

    def password(self, account_id: str) -> str | None:
        if self.password_error:
            raise self.password_error
        return self.passwords.get(account_id)

    def create(self, payload: dict, current: dict | None = None) -> dict:
        return dict(self.create_result)

    def update(self, payload: dict) -> dict:
        return dict(self.update_result)

    def delete(self, account_id: str) -> dict:
        return dict(self.delete_result)


class FakeNotifier:
    def __init__(self) -> None:
        self.started = 0
        self.stopped = 0
        self.sent: list[dict] = []

    def start(self) -> None:
        self.started += 1

    def stop(self) -> None:
        self.stopped += 1

    def send(self, payload: dict) -> None:
        self.sent.append(payload)

    def info(self) -> dict:
        return {"channels": len(self.sent)}


class FakeJournal:
    def __init__(self) -> None:
        self.syncs: list[tuple] = []
        self.shots: list[tuple] = []
        self.offset: int | None = 7200
        self.account_offsets_result: dict | None = None

    def sync(self, login: int, **kwargs) -> int:
        self.syncs.append((login, kwargs))
        return 3

    def save_shot(self, login: int, position_id: int, data: str, meta=None) -> dict:
        if not data:
            raise ValueError("empty")
        self.shots.append((login, position_id, data, meta))
        return {"bytes": len(data), "path": "shot.png"}

    def _review_timezone(self) -> int:
        return 480

    def account_offsets(self, scope, live, accounts) -> dict:
        if self.account_offsets_result is not None:
            return dict(self.account_offsets_result)
        return {login: self.offset for login in scope["logins"]}


class FakeBackfill:
    def __init__(self) -> None:
        self.calls: list[tuple] = []

    def resume(self, login: int) -> None:
        self.calls.append(("resume", login))

    def step(self) -> None:
        self.calls.append(("step",))

    def start(self, login: int, days: int) -> dict:
        self.calls.append(("start", login, days))
        return {"login": login, "running": True}

    def status(self, login: int) -> dict:
        self.calls.append(("status", login))
        return {"login": login, "running": False}

    def cancel(self, login: int) -> dict:
        self.calls.append(("cancel", login))
        return {"login": login, "cancelled": True}


class FakeTime:
    """可控制的 mt5_worker.time 替身。"""

    def __init__(self, now: float = 1_700_000_000.0) -> None:
        self.now = now
        self.mono = 1000.0
        self.sleeps: list[float] = []

    def time(self) -> float:
        return self.now

    def monotonic(self) -> float:
        return self.mono

    def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)
        self.mono += seconds


def make_mt5(**overrides) -> types.SimpleNamespace:
    """默认全部返回 None 的 MT5 替身；测试按需覆盖。"""
    base = dict(
        initialize=lambda **kwargs: True,
        shutdown=lambda: None,
        last_error=lambda: (-1, "boom"),
        login=lambda *args, **kwargs: True,
        account_info=lambda: None,
        terminal_info=lambda: None,
        symbol_info=lambda symbol: None,
        symbol_info_tick=lambda symbol: None,
        symbols_get=lambda: (),
        symbol_select=lambda *args, **kwargs: True,
        copy_rates_from_pos=lambda *args, **kwargs: None,
        copy_rates_range=lambda *args, **kwargs: None,
        positions_get=lambda **kwargs: (),
        orders_get=lambda **kwargs: (),
        history_deals_get=lambda *args, **kwargs: (),
        TIMEFRAME_M1=1,
        TIMEFRAME_M5=5,
        TIMEFRAME_M15=15,
        TIMEFRAME_M30=30,
        TIMEFRAME_H1=60,
        TIMEFRAME_H4=240,
        TIMEFRAME_D1=16408,
        TIMEFRAME_W1=32769,
        TIMEFRAME_MN1=49153,
        ACCOUNT_MARGIN_MODE_RETAIL_HEDGING=2,
    )
    base.update(overrides)
    return types.SimpleNamespace(**base)


def make_worker(monkeypatch, fake_mt5=None, *, connected: bool = False) -> Mt5Worker:
    """构造带齐默认假依赖的 worker；需要的行为可在测试里继续覆盖。"""
    fake_mt5 = fake_mt5 or make_mt5()
    monkeypatch.setattr(mt5_worker, "mt5", fake_mt5)
    w = Mt5Worker.__new__(Mt5Worker)
    w.cfg = FakeConfig()
    w.store = RecordingStore()
    w._publish = lambda *args: None
    w.emitted: list[tuple] = []
    w._emit = lambda event, data: w.emitted.append((event, data))
    w._loop = None
    w._connected = connected
    w._connect_blocked = False
    w._auth_failures = 0
    w._account_id = "a"
    w._account = None
    w._positions = []
    w._positions_primed = False
    w._orders = []
    w._subs = {}
    w._bar_subs = {}
    w._limits = w.cfg.risk_limits("a")
    w._trade_mode = "demo"
    w._halted = None
    w._risk = None
    w._last_error = None
    w._server_offset = 0
    w._server_offset_known = False
    w._offset_checked_at = 0.0
    w._account_mgr = FakeAccountMgr()
    w._journal = FakeJournal()
    w._backfill = FakeBackfill()
    w._notifier = FakeNotifier()
    w._notifier_lock = threading.Lock()
    w._stop = threading.Event()
    w._ready = threading.Event()
    w._alerts = []
    w._alert_last = {}
    w._watch_day = {}
    w._trailing = {}
    w._trail_next = {}
    w._auto_be = {}
    w._pending_plans = {}
    w._auto_be_pause_reason = ""
    w._risk_tracked = {}
    w._state_loaded = False
    w._queue = None
    w._started_at = 0.0
    w._db_integrity = None
    w._backup_lock = None
    w._command_count = 0
    w._slowest_command_ms = 0
    w._last_command = None
    w._last_iteration_ms = 0
    w._busy_since = None
    w._busy_method = None
    w._needs_reconcile = False
    w._reconcile_reason = None
    # 连接后会自动跑的一串轮询：默认置空，个别测试再断言调用
    w._sync_server_time = lambda: None
    w._poll_trade_state = lambda *a, **k: None
    w._poll_account = lambda *a, **k: None
    w._reconcile = lambda *a, **k: {"found": 0, "notFound": 0}
    w._poll_risk = lambda *a, **k: None
    w._journal_sync_on_connect = lambda login: None
    w.health = lambda: {"connected": w._connected}
    return w
