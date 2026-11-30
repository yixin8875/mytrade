"""连接/登录链路：初始化失败、凭据错误、认证重试、账户不匹配与成功路径。"""

from __future__ import annotations

import types

import mt5_worker
from accounts import AccountError
from worker_account import WorkerAccount
from worker_fakes import make_mt5, make_worker


def account(**over):
    base = dict(
        login=111,
        server="S1",
        company="Broker",
        name="Main",
        currency="USD",
        leverage=100,
        balance=10000.0,
        equity=10050.0,
        margin=100.0,
        margin_free=9950.0,
        margin_level=10050.0,
        margin_so_call=0.0,
        margin_so_so=0.0,
        margin_mode=2,
        trade_allowed=True,
        trade_mode=0,
    )
    base.update(over)
    return types.SimpleNamespace(**base)


def terminal(**over):
    base = dict(
        trade_allowed=True,
        company="Broker",
        name="MT5",
        build=4000,
        path="C:/MT5/terminal64.exe",
        connected=True,
        dlls_allowed=True,
    )
    base.update(over)
    return types.SimpleNamespace(**base)


def test_阻塞后不会重复尝试(monkeypatch):
    calls = []
    fake = make_mt5(initialize=lambda **kw: calls.append(kw) or True)
    w = make_worker(monkeypatch, fake)
    w._connect_blocked = True
    w._try_connect()
    assert calls == []


def test_强制登录会解除阻塞并清空失败计数(monkeypatch):
    calls = []
    fake = make_mt5(initialize=lambda **kw: calls.append(kw) or False)
    w = make_worker(monkeypatch, fake)
    w._connect_blocked = True
    w._auth_failures = 1
    w._try_connect(force_login=True)
    assert len(calls) == 1
    assert w._connect_blocked is False
    assert w._auth_failures == 0


def test_初始化失败记录终端错误(monkeypatch):
    fake = make_mt5(
        initialize=lambda **kw: False, last_error=lambda: (-2, "terminal down")
    )
    w = make_worker(monkeypatch, fake)
    w._try_connect()
    assert w._connected is False
    assert w._last_error["code"] == -2
    assert "连接失败" in w._last_error["message"]


def test_凭据存储异常会停止重试(monkeypatch):
    w = make_worker(monkeypatch)
    w._account_mgr.password_error = AccountError("凭据文件损坏")
    shutdowns = []
    mt5_worker.mt5.shutdown = lambda: shutdowns.append(1)
    w._try_connect()
    assert w._connect_blocked is True
    assert w._last_error["code"] == "CREDENTIAL_STORE"
    # 进入连接前先 shutdown 一次，凭据失败后再 shutdown 一次
    assert len(shutdowns) == 2
    assert w.emitted[-1][0] == "gateway"


def test_需要登录但没有登录号(monkeypatch):
    w = make_worker(monkeypatch)
    w.cfg.profiles[0]["login"] = 0
    w._try_connect()
    assert w._last_error["code"] == "AUTH_CONFIG"
    assert w._connect_blocked is True


def test_自动登录失败累计三次后阻塞(monkeypatch):
    fake = make_mt5(
        login=lambda *a, **kw: False,
        account_info=lambda: None,
        last_error=lambda: (10013, "invalid"),
    )
    w = make_worker(monkeypatch, fake)
    for _ in range(3):
        w._try_connect()
    assert w._auth_failures == 3
    assert w._connect_blocked is True
    assert w._last_error["code"] == "AUTH_FAILED"
    failed = [kind for kind, _ in w.store.audits if kind == "account.login_failed"]
    assert len(failed) == 3


def test_登录抛异常按认证失败处理(monkeypatch):
    def boom(*args, **kwargs):
        raise RuntimeError("socket closed")

    w = make_worker(monkeypatch, make_mt5(login=boom))
    w._try_connect()
    assert w._last_error["code"] == "AUTH_FAILED"
    assert "RuntimeError" in w._last_error["message"]


def test_登录成功但终端没有账户信息(monkeypatch):
    fake = make_mt5(
        login=lambda *a, **kw: True,
        account_info=lambda: None,
        terminal_info=lambda: None,
    )
    w = make_worker(monkeypatch, fake)
    w._try_connect()
    assert w._last_error["code"] == "NOT_LOGGED_IN"
    assert w._connected is False


def test_实际登录号与配置不一致(monkeypatch):
    fake = make_mt5(
        login=lambda *a, **kw: True,
        account_info=lambda: account(login=999),
        terminal_info=lambda: terminal(),
    )
    w = make_worker(monkeypatch, fake)
    w._try_connect()
    assert w._last_error["code"] == "ACCOUNT_MISMATCH"
    assert "999" in w._last_error["message"]


def test_连接成功后的状态(monkeypatch):
    w = make_worker(
        monkeypatch,
        make_mt5(
            login=lambda *a, **kw: True,
            account_info=lambda: account(),
            terminal_info=lambda: terminal(),
        ),
    )
    w._try_connect()
    assert w._connected is True
    assert w._connect_blocked is False
    assert w._auth_failures == 0
    assert w._last_error is None
    assert w._positions_primed is False
    assert w._account["login"] == 111
    assert w._account["marginMode"] == "hedging"
    assert w._account["accountType"] == "demo"
    assert ("gateway.connected", {"login": 111, "accountId": "a"}) in w.store.audits
    assert w.store.called("migrate_legacy") == [("migrate_legacy", (111,), {})]
    assert w._notifier.started == 1
    assert w.emitted[-1][0] == "gateway"


def test_首次连接恢复持久化状态(monkeypatch):
    w = make_worker(
        monkeypatch,
        make_mt5(
            login=lambda *a, **kw: True,
            account_info=lambda: account(),
            terminal_info=lambda: terminal(),
        ),
    )
    w.store.state[("halted", 111)] = {"at": 1}
    w.store.state[("trailing", 111)] = {"1": {"distancePoints": 10}}
    w.store.state[("autoBreakeven", 111)] = {"2": {"entry": 1.0}}
    w.store.state[("pendingTemplatePlans", 111)] = {
        "3": {"symbol": "EURUSD", "placedAt": mt5_worker.time.time()}
    }
    w._try_connect()
    assert w._state_loaded is True
    assert w._halted == {"at": 1}
    assert w._trailing == {1: {"distancePoints": 10}}
    assert w._auto_be[2]["entry"] == 1.0
    assert w._auto_be[2]["source"] == "template"
    assert w._pending_plans[3]["symbol"] == "EURUSD"


def test_连接过程中的异常被兜底(monkeypatch):
    w = make_worker(
        monkeypatch,
        make_mt5(
            login=lambda *a, **kw: True,
            account_info=lambda: account(),
            terminal_info=lambda: terminal(),
        ),
    )

    def boom():
        raise RuntimeError("sync failed")

    w._sync_server_time = boom
    w._try_connect()
    assert w._connected is False
    assert w._last_error["code"] == -1
    assert "RuntimeError" in w._last_error["message"]


def test_连接后日志同步按陈旧程度取窗口(monkeypatch):
    w = make_worker(monkeypatch)
    w.store.returns["account_meta_get"] = {"last_sync_at": 0}
    WorkerAccount._journal_sync_on_connect(w, 111)
    assert w._journal.syncs[-1][1]["days"] == 90
    assert any(kind == "journal.backfill.auto" for kind, _ in w.store.audits)

    w.store.audits.clear()
    w.store.returns["account_meta_get"] = {"last_sync_at": int(mt5_worker.time.time())}
    WorkerAccount._journal_sync_on_connect(w, 111)
    assert w._journal.syncs[-1][1]["days"] == 30
    assert not any(kind == "journal.backfill.auto" for kind, _ in w.store.audits)


def test_账户元信息写入节流(monkeypatch):
    w = make_worker(monkeypatch)
    payload = {"login": 111, "server": "S1", "company": "Broker", "currency": "USD"}
    WorkerAccount._remember_account(w, payload, w.cfg.active_profile(), force=True)
    assert len(w.store.called("account_meta_upsert")) == 1
    # 同一身份字段、60 秒内重复轮询不再写库
    WorkerAccount._remember_account(w, payload, w.cfg.active_profile())
    assert len(w.store.called("account_meta_upsert")) == 1
    # login 无效直接返回
    WorkerAccount._remember_account(w, {"login": 0}, None, force=True)
    assert len(w.store.called("account_meta_upsert")) == 1


def test_账户显示名优先用配置(monkeypatch):
    w = make_worker(monkeypatch)
    assert WorkerAccount._account_meta_label(w, w.cfg.active_profile(), 111) == "主账户"
    assert WorkerAccount._account_meta_label(w, None, 111) == "登录号 111"
    assert WorkerAccount._account_meta_label(w, {"label": ""}, 111) == "登录号 111"


def test_服务器时间偏移只接受合理范围(monkeypatch):
    now = mt5_worker.time.time()
    w = make_worker(monkeypatch)
    w._account = {"login": 111}

    w._note_server_time(types.SimpleNamespace(time=0))
    assert w._server_offset_known is False

    # 偏差超过 14 小时视为异常 tick，不更新
    w._note_server_time(types.SimpleNamespace(time=now + 15 * 3600))
    assert w._server_offset_known is False

    w._note_server_time(types.SimpleNamespace(time=now + 7200))
    assert w._server_offset == 7200
    assert w._server_offset_value() == 7200
    assert w.store.called("account_meta_upsert")

    # 第二次相同偏移不重复写元信息
    before = len(w.store.called("account_meta_upsert"))
    w._note_server_time(types.SimpleNamespace(time=now + 7200))
    assert len(w.store.called("account_meta_upsert")) == before


def test_服务器日历按偏移切分(monkeypatch):
    now = mt5_worker.time.time()
    w = make_worker(monkeypatch)
    w._server_offset = 7200
    assert WorkerAccount._server_now(w) == int(now) + 7200
    assert WorkerAccount._day_start(w) % 86400 == 0


def test_health_轮询时校准偏移(monkeypatch):
    now = int(mt5_worker.time.time())
    ticks = {"EURUSD": types.SimpleNamespace(time=now + 7200, bid=1.0, ask=1.1)}
    w = make_worker(
        monkeypatch,
        make_mt5(
            symbol_info_tick=lambda s: ticks.get(s),
            symbols_get=lambda: (types.SimpleNamespace(name="EURUSD", visible=True),),
        ),
    )
    w._connected = True
    w._subs = {"EURUSD": 1}
    WorkerAccount._refresh_server_offset(w)
    assert w._server_offset_known is True
    # 30 秒内不重复校准
    w._offset_checked_at = mt5_worker.time.monotonic()
    w._server_offset_known = False
    WorkerAccount._refresh_server_offset(w)
    assert w._server_offset_known is False
