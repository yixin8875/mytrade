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


def scope_context(
    scope: dict[str, Any] | None,
    current_login: int,
    server_offset: int | None,
    accounts: list[dict[str, Any]] | None,
) -> tuple[int, list[int], dict[int, dict[str, Any]], dict[int, int | None]]:
    """把已解析的 scope 展开成查询参数。

    当前账户优先用实时偏移（未知时传 None），再回退到
    `account_meta.last_server_offset`；其他账户只用元信息。
    两者都没有时返回 None，表示时区未知，调用方不能拿 0 冒充。
    """
    current = int((scope or {}).get("currentLogin") or current_login or 0)
    raw_logins = (scope or {}).get("logins")
    if isinstance(raw_logins, list):
        logins = [int(item) for item in raw_logins]
    else:
        logins = [current] if current else []
    meta = {
        int(item["login"]): item
        for item in (accounts or [])
        if item.get("login") is not None
    }
    offsets: dict[int, int | None] = {}
    for item in logins:
        value = server_offset if item == current else None
        if value is None:
            value = (meta.get(item) or {}).get("last_server_offset")
        offsets[item] = int(value) if value is not None else None
    return current, logins, meta, offsets


def row_offset(row: dict[str, Any], fallback: int | None) -> int | None:
    """单行记录的服务器偏移：优先行上的值，其次账户最近已知偏移。"""
    value = row.get("server_offset")
    if value is not None:
        return int(value)
    return None if fallback is None else int(fallback)
