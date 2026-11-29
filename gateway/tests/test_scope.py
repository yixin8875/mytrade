"""统计范围解析：current / all / logins。"""

import pytest

from scope import ScopeError, resolve_scope, scope_context


def test_current_scope_uses_current_login():
    assert resolve_scope(None, 111, [111, 222]) == {
        "mode": "current",
        "logins": [111],
        "currentLogin": 111,
    }


def test_current_scope_without_login_is_empty():
    assert resolve_scope({"mode": "current"}, 0, [111])["logins"] == []


def test_all_scope_uses_known_accounts():
    result = resolve_scope({"mode": "all"}, 111, [111, 222])
    assert result["logins"] == [111, 222]


def test_custom_scope_dedupes_and_keeps_order():
    result = resolve_scope(
        {"mode": "logins", "logins": [222, 111, 222]}, 111, [111, 222]
    )
    assert result["logins"] == [222, 111]


def test_custom_scope_rejects_unknown_account():
    with pytest.raises(ScopeError):
        resolve_scope({"mode": "logins", "logins": [333]}, 111, [111])


def test_custom_scope_requires_selection():
    with pytest.raises(ScopeError):
        resolve_scope({"mode": "logins", "logins": []}, 111, [111])


def test_unknown_mode_is_rejected():
    with pytest.raises(ScopeError):
        resolve_scope({"mode": "everyone"}, 111, [111])


def test_boolean_login_is_rejected():
    with pytest.raises(ScopeError):
        resolve_scope({"mode": "logins", "logins": [True]}, 1, [1])


def test_non_numeric_login_is_rejected():
    with pytest.raises(ScopeError):
        resolve_scope({"mode": "logins", "logins": ["abc"]}, 1, [1])


def test_scope_context_current_unknown_falls_back_to_meta():
    meta = [{"login": 111, "last_server_offset": 7200}]
    _, logins, _, offsets = scope_context(None, 111, None, meta)
    assert logins == [111]
    assert offsets[111] == 7200


def test_scope_context_current_unknown_without_meta_is_none():
    _, _, _, offsets = scope_context(None, 111, None, [{"login": 111}])
    assert offsets[111] is None


def test_scope_context_live_offset_wins_over_meta():
    meta = [{"login": 111, "last_server_offset": 7200}]
    _, _, _, offsets = scope_context(None, 111, 3600, meta)
    assert offsets[111] == 3600


def test_scope_context_other_accounts_only_use_meta():
    meta = [
        {"login": 111, "last_server_offset": 3600},
        {"login": 222, "last_server_offset": None},
    ]
    scope = {"mode": "logins", "logins": [111, 222], "currentLogin": 111}
    _, _, _, offsets = scope_context(scope, 111, 3600, meta)
    assert offsets == {111: 3600, 222: None}
