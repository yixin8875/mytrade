"""统计范围解析：current / all / logins → 实际查询的 login 列表。

纯逻辑，不访问 MT5，也不碰数据库；由 worker 在处理只读统计请求时调用。
"""

from __future__ import annotations

from typing import Any

SCOPE_MODES = ("current", "all", "logins")


class ScopeError(ValueError):
    """统计范围参数不合法。"""


def resolve_scope(
    raw: Any, current_login: int, known_logins: list[int]
) -> dict[str, Any]:
    """把前端传来的 scope 解析成明确的 login 列表。

    - current：当前连接账户；未连接时为空列表。
    - all：account_meta 里的全部已知账户（含已从配置删除的）。
    - logins：用户勾选的账户，必须在已知账户里。
    """
    data = raw if isinstance(raw, dict) else {}
    mode = str(data.get("mode") or "current").strip()
    if mode not in SCOPE_MODES:
        raise ScopeError(f"未知统计范围：{mode}")

    current = int(current_login or 0)
    known = [int(login) for login in known_logins if int(login) > 0]

    if mode == "current":
        logins = [current] if current > 0 else []
    elif mode == "all":
        logins = list(known)
    else:
        requested = data.get("logins")
        if not isinstance(requested, list) or not requested:
            raise ScopeError("自定义统计范围至少需要一个账户")
        logins = []
        for item in requested:
            if isinstance(item, bool):
                raise ScopeError(f"无效的登录号：{item}")
            try:
                login = int(item)
            except (TypeError, ValueError) as exc:
                raise ScopeError(f"无效的登录号：{item}") from exc
            if login not in known:
                raise ScopeError(f"未知账户：{login}")
            if login not in logins:
                logins.append(login)

    return {"mode": mode, "logins": logins, "currentLogin": current}
