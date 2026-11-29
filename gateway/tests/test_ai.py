"""AI 复盘：默认关闭、Key 不外泄、只发聚合数据、缓存不重复计费。"""

import json
from datetime import datetime, time as dt_time, timedelta, timezone

import pytest

import ai_snapshot
from ai import AI, AIError, KEY_ID, PROVIDERS, TALLY_AI_VERSION
from review import Review
from score import Score
from store import Store


class FakeCredentials:
    """内存里的 Key 存储，形状与 CredentialStore 一致（不落盘）。"""

    def __init__(self) -> None:
        self.data: dict[str, str] = {}

    def has(self, key: str) -> bool:
        return bool(self.data.get(key))

    def get(self, key: str) -> str | None:
        return self.data.get(key)

    def set(self, key: str, value: str) -> None:
        self.data[key] = value

    def delete(self, key: str) -> None:
        self.data.pop(key, None)


class FakeHttp:
    def __init__(self, reply=None, error: Exception | None = None) -> None:
        self.reply = reply
        self.error = error
        self.calls: list[dict] = []

    def __call__(self, url, headers, body, timeout):
        self.calls.append({"url": url, "headers": headers, "body": body, "timeout": timeout})
        if self.error is not None:
            raise self.error
        return self.reply


class FakeGet:
    def __init__(self, reply=None, error: Exception | None = None) -> None:
        self.reply = reply
        self.error = error
        self.calls: list[dict] = []

    def __call__(self, url, headers, timeout):
        self.calls.append({"url": url, "headers": headers, "timeout": timeout})
        if self.error is not None:
            raise self.error
        return self.reply


def epoch_noon() -> int:
    noon = datetime.now(timezone.utc).replace(hour=12, minute=0, second=0, microsecond=0)
    return int(noon.timestamp())


def add_trade(
    store: Store, position_id: int, profit: float, symbol: str = "EURUSD", **overrides
) -> None:
    close_time = epoch_noon() - position_id * 60
    record = {
        "login": 1,
        "position_id": position_id,
        "symbol": symbol,
        "side": "buy",
        "volume": 1.0,
        "entry_price": 1.1,
        "exit_price": 1.1,
        "profit": profit,
        "swap": 0,
        "commission": 0,
        "open_time": close_time - 600,
        "close_time": close_time,
        "duration_sec": 600,
        "mfe": max(profit, 0),
        "mae": min(profit, 0),
        "tag": None,
        "closed_by": "manual",
        "risk": 10.0,
        "risk_source": "order",
    }
    record.update(overrides)
    store.upsert_journal(record)


@pytest.fixture()
def store(tmp_path):
    instance = Store(tmp_path)
    instance.review_setting_set("timezone_offset_min", 0)
    return instance


def make_ai(store: Store, http=None, credentials=None, http_get=None) -> AI:
    review = Review(store)
    return AI(
        store,
        review,
        credentials or FakeCredentials(),
        Score(store, review),
        http,
        http_get,
    )


def anthropic_reply(text: str = "第一段。第二段。第三段。"):
    return {"content": [{"type": "text", "text": text}]}


def test_status_defaults_to_off_without_key(store: Store):
    status = make_ai(store).status()
    assert status["enabled"] is False
    assert status["hasKey"] is False
    assert status["version"] == TALLY_AI_VERSION
    assert {item["id"] for item in status["providers"]} == set(PROVIDERS)


def test_enabling_without_key_is_rejected(store: Store):
    ai = make_ai(store)
    with pytest.raises(AIError) as error:
        ai.settings_save({"enabled": True})
    assert error.value.code == "NO_KEY"
    assert ai.status()["enabled"] is False


def test_key_is_saved_but_never_returned(store: Store):
    ai = make_ai(store)
    status = ai.settings_save({"enabled": True, "apiKey": "sk-test-123456"})
    assert status["hasKey"] is True
    assert status["enabled"] is True
    assert "sk-test-123456" not in str(status)

    cleared = ai.settings_save({"enabled": False, "apiKey": ""})
    assert cleared["hasKey"] is False


def test_settings_validate_provider_model_and_base_url(store: Store):
    ai = make_ai(store)
    with pytest.raises(AIError) as provider_error:
        ai.settings_save({"provider": "unknown"})
    assert provider_error.value.code == "BAD_PROVIDER"

    with pytest.raises(AIError) as url_error:
        ai.settings_save({"baseUrl": "ftp://example.test"})
    assert url_error.value.code == "BAD_BASE_URL"

    with pytest.raises(AIError) as plain_http:
        ai.settings_save({"baseUrl": "http://example.test/v1"})
    assert plain_http.value.code == "BAD_BASE_URL"

    local = ai.settings_save(
        {"provider": "compatible", "model": "m", "baseUrl": "http://127.0.0.1:11434/v1"}
    )
    assert local["baseUrl"] == "http://127.0.0.1:11434/v1"

    with pytest.raises(AIError) as compatible_error:
        ai.settings_save({"provider": "compatible", "model": "m"})
    assert compatible_error.value.code == "BAD_BASE_URL"

    saved = ai.settings_save(
        {"provider": "compatible", "model": "m", "baseUrl": "https://example.test/v1/"}
    )
    assert saved["baseUrl"] == "https://example.test/v1"


def test_review_requires_enabled_and_key(store: Store):
    add_trade(store, 1, 10.0)
    ai = make_ai(store)
    with pytest.raises(AIError) as disabled:
        ai.review({"kind": "day"}, 1, 0)
    assert disabled.value.code == "DISABLED"

    ai.settings_save({"enabled": True, "apiKey": "sk-x"})
    ai.credentials.delete(ai._key_id("anthropic"))
    with pytest.raises(AIError) as no_key:
        ai.review({"kind": "day"}, 1, 0)
    assert no_key.value.code == "NO_KEY"


def test_anthropic_request_shape_and_cache(store: Store):
    add_trade(store, 1, 10.0)
    add_trade(store, 2, -4.0)
    http = FakeHttp(anthropic_reply("做对了。问题在仓位。下次分批。"))
    ai = make_ai(store, http)
    ai.settings_save({"enabled": True, "apiKey": "sk-secret", "provider": "anthropic"})

    first = ai.review({"kind": "day"}, 1, 0)
    assert first["text"].startswith("做对了")
    assert first["cached"] is False
    assert len(http.calls) == 1
    call = http.calls[0]
    assert call["url"] == "https://api.anthropic.com/v1/messages"
    assert call["headers"]["x-api-key"] == "sk-secret"
    assert call["headers"]["anthropic-version"] == "2023-06-01"
    assert call["body"]["system"]
    user_content = call["body"]["messages"][0]["content"]
    assert '"trades": 2' in user_content
    assert "sk-secret" not in user_content

    again = ai.review({"kind": "day"}, 1, 0)
    assert again["cached"] is True
    assert len(http.calls) == 1

    refreshed = ai.review({"kind": "day", "refresh": True}, 1, 0)
    assert refreshed["cached"] is False
    assert len(http.calls) == 2


def test_compatible_provider_uses_bearer_and_chat_completions(store: Store):
    add_trade(store, 1, 5.0)
    http = FakeHttp({"choices": [{"message": {"content": "复盘正文"}}]})
    ai = make_ai(store, http)
    ai.settings_save(
        {
            "enabled": True,
            "apiKey": "sk-local",
            "provider": "compatible",
            "model": "qwen-max",
            "baseUrl": "https://example.test/v1",
        }
    )
    result = ai.review({"kind": "day"}, 1, 0)
    assert result["text"] == "复盘正文"
    call = http.calls[0]
    assert call["url"] == "https://example.test/v1/chat/completions"
    assert call["headers"]["authorization"] == "Bearer sk-local"
    assert call["body"]["model"] == "qwen-max"
    assert [item["role"] for item in call["body"]["messages"]] == ["system", "user"]


def test_preview_sends_notes_only_when_asked(store: Store):
    add_trade(store, 1, 10.0)
    ai = make_ai(store)
    review = Review(store)
    review.note_save({"date": review._today(), "note": "今天情绪稳。"}, 1)
    review.trade_note_save({"positionId": 1, "note": "长" * 900}, 1)

    plain = ai.preview({"kind": "day"}, 1, 0)
    assert "notes" not in plain["payload"]
    assert any(item["key"] == "notes" and "未包含" in item["text"] for item in plain["fields"])

    with_notes = ai.preview({"kind": "day", "includeNotes": True}, 1, 0)
    notes = with_notes["payload"]["notes"]
    assert notes[0] == {"scope": "day", "text": "今天情绪稳。"}
    assert len(notes[1]["text"]) == 500
    assert with_notes["bytes"] > plain["bytes"]


def test_payload_has_no_account_or_secret(store: Store):
    add_trade(store, 1, 10.0)
    add_trade(store, 2, -3.0)
    preview = make_ai(store).preview({"kind": "day"}, 1, 0)
    payload = preview["payload"]
    assert payload["summary"]["trades"] == 2
    assert payload["symbols"][0]["symbol"] == "EURUSD"
    dumped = str(preview)
    assert '"login"' not in dumped
    assert "password" not in dumped.lower()
    assert "api_key" not in dumped.lower()


def test_week_preview_has_by_day(store: Store):
    add_trade(store, 1, 10.0)
    add_trade(store, 2, -3.0)
    preview = make_ai(store).preview({"kind": "week"}, 1, 0)
    payload = preview["payload"]
    assert payload["kind"] == "week"
    assert payload["start"] < payload["end"]
    assert len(payload["byDay"]) == 1
    assert payload["byDay"][0]["trades"] == 2


def test_payload_includes_execution_quality_and_baseline(store: Store):
    add_trade(store, 1, 10.0, side="buy", mfe=20.0, mae=-5.0, tag="突破")
    add_trade(store, 2, -4.0, side="sell", mfe=6.0, mae=-12.0, tag="回调")
    # 昨天的交易只用来形成基线
    add_trade(store, 2000, 5.0)

    payload = make_ai(store).preview({"kind": "day"}, 1, 0)["payload"]

    efficiency = payload["efficiency"]
    assert efficiency["mfeCapture"] == pytest.approx((0.5 - 0.6667) / 2, abs=1e-3)
    assert efficiency["maeAvgR"] == pytest.approx(-0.85)
    assert efficiency["maeOver1R"] == 0.5

    assert {item["side"] for item in payload["sides"]} == {"buy", "sell"}
    assert {item["tag"] for item in payload["tags"]} == {"突破", "回调"}
    assert payload["streaks"] == {"maxWinStreak": 1, "maxLossStreak": 1}
    assert payload["concentration"]["top3LossShare"] == 1.0

    baseline = payload["baseline"]
    assert baseline["days"] == 30
    assert baseline["tradingDays"] == 1
    assert baseline["tradesPerDay"] == 1.0
    assert baseline["winRate"] == 1.0


def test_mistakes_carry_outcome(store: Store):
    add_trade(store, 1, -5.0)
    Review(store).trade_note_save(
        {"positionId": 1, "mistakes": ["追单"], "note": ""}, 1
    )

    payload = make_ai(store).preview({"kind": "day"}, 1, 0)["payload"]
    assert payload["mistakes"][0] == {
        "mistake": "追单",
        "count": 1,
        "net": -5.0,
        "avgR": -0.5,
    }


def test_adherence_includes_broken_rules(store: Store):
    add_trade(store, 1, -5.0)
    review = Review(store)
    book = review.strategy_save(
        {"name": "突破", "rules": ["等回调", "止损不超 1R"]}, 1
    )["playbook"]
    review.trade_note_save({"positionId": 1, "playbookId": book["id"]}, 1)
    review.check(
        {"positionId": 1, "playbookId": book["id"], "rule": "等回调", "followed": False},
        1,
    )
    review.check(
        {"positionId": 1, "playbookId": book["id"], "rule": "止损不超 1R", "followed": True},
        1,
    )

    payload = make_ai(store).preview({"kind": "day"}, 1, 0)["payload"]
    broken = payload["adherence"]["brokenRules"]
    assert broken[0]["rule"] == "等回调"
    assert broken[0]["brokenTrades"] == 1
    assert broken[0]["brokenNet"] == -5.0
    assert broken[0]["rate"] == 0.0


def test_adherence_is_anchored_to_review_date(store: Store):
    review = Review(store)
    book = review.strategy_save({"name": "突破", "rules": ["等回调"]}, 1)["playbook"]
    add_trade(store, 2000, 5.0)  # 昨天
    add_trade(store, 1, -5.0)  # 今天
    for position_id, followed in ((2000, True), (1, False)):
        review.trade_note_save({"positionId": position_id, "playbookId": book["id"]}, 1)
        review.check(
            {
                "positionId": position_id,
                "playbookId": book["id"],
                "rule": "等回调",
                "followed": followed,
            },
            1,
        )

    yesterday = (datetime.strptime(review._today(), "%Y-%m-%d") - timedelta(days=1)).strftime(
        "%Y-%m-%d"
    )
    payload = make_ai(store).preview({"kind": "day", "date": yesterday}, 1, 0)["payload"]
    assert payload["summary"]["trades"] == 1
    assert payload["adherence"]["overall"] == 1.0
    assert "brokenRules" not in payload["adherence"]


def test_prompt_is_kind_specific_and_carries_temperature(store: Store):
    add_trade(store, 1, 1.0)
    http = FakeHttp(anthropic_reply())
    ai = make_ai(store, http)
    ai.settings_save({"enabled": True, "apiKey": "sk-x"})

    ai.review({"kind": "day"}, 1, 0)
    ai.review({"kind": "week", "refresh": True}, 1, 0)

    day_system = http.calls[0]["body"]["system"]
    week_system = http.calls[1]["body"]["system"]
    assert "当日" in day_system
    assert "本周" in week_system
    assert day_system != week_system
    assert http.calls[0]["body"]["temperature"] == 0.4


def test_provider_failures_become_ai_errors(store: Store):
    add_trade(store, 1, 1.0)
    ai = make_ai(store, FakeHttp(error=RuntimeError("boom")))
    ai.settings_save({"enabled": True, "apiKey": "sk-x"})
    with pytest.raises(AIError) as failed:
        ai.review({"kind": "day"}, 1, 0)
    assert failed.value.code == "PROVIDER"

    empty = make_ai(store, FakeHttp({"content": []}))
    empty.settings_save({"enabled": True, "apiKey": "sk-y"})
    with pytest.raises(AIError) as no_text:
        empty.review({"kind": "day"}, 1, 0)
    assert no_text.value.code == "PROVIDER"


def test_cache_is_tied_to_payload_content(store: Store):
    add_trade(store, 1, 10.0)
    http = FakeHttp(anthropic_reply())
    ai = make_ai(store, http)
    ai.settings_save({"enabled": True, "apiKey": "sk-x"})

    ai.review({"kind": "day"}, 1, 0)
    assert len(http.calls) == 1

    # 同一区间又平了一笔：发送内容变了，旧文本不能再命中
    add_trade(store, 2, -3.0)
    again = ai.review({"kind": "day"}, 1, 0)
    assert again["cached"] is False
    assert len(http.calls) == 2

    # 勾选笔记同样会改变发送内容
    Review(store).note_save({"date": Review(store)._today(), "note": "今天追单了。"}, 1)
    with_notes = ai.review({"kind": "day", "includeNotes": True}, 1, 0)
    assert with_notes["cached"] is False
    assert len(http.calls) == 3


def test_cached_endpoint_reads_cache_without_key_or_network(store: Store):
    add_trade(store, 1, 10.0)
    http = FakeHttp(anthropic_reply("缓存正文"))
    ai = make_ai(store, http)
    ai.settings_save({"enabled": True, "apiKey": "sk-x"})
    ai.review({"kind": "day"}, 1, 0)

    ai.settings_save({"enabled": False})
    ai.credentials.delete(KEY_ID)

    hit = ai.cached({"kind": "day"}, 1, 0)
    assert hit["text"] == "缓存正文"
    assert hit["cached"] is True
    assert hit["generatedAt"] is not None
    assert len(http.calls) == 1

    miss = ai.cached({"kind": "day", "date": "2000-01-01"}, 1, 0)
    assert miss["text"] is None
    assert miss["generatedAt"] is None
    assert miss["cached"] is False
    assert len(http.calls) == 1


def test_cache_clear_removes_rows(store: Store):
    add_trade(store, 1, 1.0)
    http = FakeHttp(anthropic_reply())
    ai = make_ai(store, http)
    ai.settings_save({"enabled": True, "apiKey": "sk-x"})
    ai.review({"kind": "day"}, 1, 0)
    removed = ai.cache_clear({"kind": "day"}, 1, 0)
    assert removed["removed"] == 1
    ai.review({"kind": "day"}, 1, 0)
    assert len(http.calls) == 2


def test_month_and_quarter_use_period_windows(store: Store):
    add_trade(store, 1, 10.0)
    ai = make_ai(store)

    month = ai.preview({"kind": "month", "date": "2026-11-20"}, 1, 0)
    assert month["payload"]["kind"] == "month"
    assert month["payload"]["start"] == "2026-11-01"
    assert month["payload"]["end"] == "2026-11-20"
    assert "byWeek" in month["payload"]

    quarter = ai.preview({"kind": "quarter", "date": "2026-11-20"}, 1, 0)
    assert quarter["payload"]["kind"] == "quarter"
    assert quarter["payload"]["start"] == "2026-10-01"
    assert quarter["payload"]["end"] == "2026-11-20"


def test_unknown_kind_is_rejected(store: Store):
    ai = make_ai(store)
    with pytest.raises(AIError) as error:
        ai.preview({"kind": "year"}, 1, 0)
    assert error.value.code == "BAD_KIND"


def test_trade_review_sends_only_one_trade(store: Store):
    add_trade(store, 1, 10.0, mfe=20.0, mae=-5.0, tag="突破")
    add_trade(store, 2, -4.0)
    ai = make_ai(store)
    payload = ai.preview({"kind": "trade", "positionId": 1}, 1, 0)["payload"]
    assert payload["kind"] == "trade"
    assert payload["trade"]["symbol"] == "EURUSD"
    assert payload["trade"]["mfe"] == 20.0
    assert payload["trade"]["mae"] == -5.0
    assert payload["trade"]["tag"] == "突破"
    assert payload["trade"]["durationMin"] == 10.0
    assert payload["context"]["otherTrades"] == 1
    assert payload["context"]["otherNet"] == -4.0
    assert '"login"' not in json.dumps(payload)


def _replay_session() -> dict:
    return {
        "id": "replay-ai",
        "name": "EURUSD · 复盘",
        "symbol": "EURUSD",
        "status": "paused",
        "startTs": 1_752_627_600,
        "endTs": 1_752_634_800,
        "createdAt": 1_752_631_140_000,
        "updatedAt": 1_752_631_200_000,
        "settings": {"initialBalance": 10_000},
        "maxDrawdownPct": 2.5,
        "trades": [
            {
                "id": 1,
                "side": "buy",
                "volume": 1.0,
                "profit": 120.0,
                "r": 1.2,
                "mfe": 150.0,
                "mae": -30.0,
                "tag": "突破",
                "openTs": 1_752_627_600,
                "closeTs": 1_752_628_200,
                "closedBy": "tp",
            },
            {
                "id": 2,
                "side": "sell",
                "volume": 0.5,
                "profit": -40.0,
                "r": -0.5,
                "mfe": 10.0,
                "mae": -55.0,
                "tag": None,
                "openTs": 1_752_629_000,
                "closeTs": 1_752_630_000,
                "closedBy": "sl",
            },
        ],
        "notes": [{"tag": "突破", "text": "入场偏晚"}],
    }


def test_replay_review_summarizes_session(store: Store):
    session = _replay_session()
    store.replay_save(1, session, json.dumps(session), chart="{}", drawings="{}")
    ai = make_ai(store)

    payload = ai.preview({"kind": "replay", "sessionId": "replay-ai"}, 1, 0)["payload"]
    assert payload["kind"] == "replay"
    assert payload["symbol"] == "EURUSD"
    assert payload["summary"]["trades"] == 2
    assert payload["summary"]["net"] == 80.0
    assert payload["summary"]["returnPct"] == 0.8
    assert payload["summary"]["profitFactor"] == 3.0
    assert payload["summary"]["maxDrawdownPct"] == 2.5
    assert {item["reason"] for item in payload["closedBy"]} == {"tp", "sl"}
    assert "notes" not in payload

    with_notes = ai.preview(
        {"kind": "replay", "sessionId": "replay-ai", "includeNotes": True}, 1, 0
    )["payload"]
    assert with_notes["notes"] == [{"scope": "replay", "tag": "突破", "text": "入场偏晚"}]


def test_trade_review_requires_existing_position(store: Store):
    ai = make_ai(store)
    with pytest.raises(AIError) as missing:
        ai.preview({"kind": "trade", "positionId": 99}, 1, 0)
    assert missing.value.code == "NOT_FOUND"
    with pytest.raises(AIError) as bad:
        ai.preview({"kind": "trade"}, 1, 0)
    assert bad.value.code == "BAD_ID"


def test_provider_retries_on_429_then_succeeds(store: Store, monkeypatch):
    add_trade(store, 1, 10.0)
    monkeypatch.setattr("ai.time.sleep", lambda _: None)
    replies: list = [AIError("PROVIDER", "限流", status=429), anthropic_reply("重试成功")]
    calls = {"n": 0}

    def http(url, headers, body, timeout):
        reply = replies[calls["n"]]
        calls["n"] += 1
        if isinstance(reply, Exception):
            raise reply
        return reply

    ai = make_ai(store, http)
    ai.settings_save({"enabled": True, "apiKey": "sk-x"})
    result = ai.review({"kind": "day"}, 1, 0)
    assert result["text"] == "重试成功"
    assert calls["n"] == 2


def test_provider_gives_up_after_three_attempts(store: Store, monkeypatch):
    add_trade(store, 1, 10.0)
    monkeypatch.setattr("ai.time.sleep", lambda _: None)
    http = FakeHttp(error=AIError("PROVIDER", "限流", status=429))
    ai = make_ai(store, http)
    ai.settings_save({"enabled": True, "apiKey": "sk-x"})
    with pytest.raises(AIError) as error:
        ai.review({"kind": "day"}, 1, 0)
    assert error.value.code == "PROVIDER"
    assert error.value.status == 429
    assert len(http.calls) == 3


def test_usage_is_parsed_and_replayed_from_cache(store: Store):
    add_trade(store, 1, 10.0)
    http = FakeHttp(
        {
            "content": [{"type": "text", "text": "正文"}],
            "usage": {"input_tokens": 1100, "output_tokens": 220},
        }
    )
    ai = make_ai(store, http)
    ai.settings_save({"enabled": True, "apiKey": "sk-x"})

    first = ai.review({"kind": "day"}, 1, 0)
    assert first["usage"] == {"input": 1100, "output": 220}

    cached = ai.cached({"kind": "day"}, 1, 0)
    assert cached["usage"] == {"input": 1100, "output": 220}


def test_cache_clear_uses_trade_anchor(store: Store):
    add_trade(store, 1, 10.0)
    http = FakeHttp(anthropic_reply("单笔"))
    ai = make_ai(store, http)
    ai.settings_save({"enabled": True, "apiKey": "sk-x"})
    ai.review({"kind": "trade", "positionId": 1}, 1, 0)

    hit = ai.cached({"kind": "trade", "positionId": 1}, 1, 0)
    assert hit["text"] == "单笔"

    removed = ai.cache_clear({"kind": "trade", "positionId": 1}, 1, 0)
    assert removed["removed"] == 1
    assert ai.cached({"kind": "trade", "positionId": 1}, 1, 0)["text"] is None


def _anthropic_settings(**overrides) -> dict:
    base = {
        "enabled": True,
        "provider": "anthropic",
        "model": "claude-sonnet-5-5",
        "baseUrl": "",
        "apiKey": "sk-x",
    }
    base.update(overrides)
    return base


def test_settings_v2_roundtrip_and_per_provider_keys(store: Store):
    ai = make_ai(store)
    saved = ai.settings_save(
        _anthropic_settings(
            generation={
                "temperature": 0.9,
                "maxTokens": 5000,
                "timeoutSeconds": 5,
                "retries": 9,
            },
            profiles={
                "fast": {
                    "provider": "openai",
                    "model": "gpt-4.1-mini",
                    "baseUrl": "",
                }
            },
            routing={"review": "fast", "market": "fast"},
            prompts={"mode": "append", "extra": {"day": "多引用规则名"}},
            defaults={"includeNotes": True},
            budget={"dailyTokens": 5000},
        )
    )
    assert saved["generation"] == {
        "temperature": 0.9,
        "maxTokens": 2000,
        "timeoutSeconds": 15,
        "retries": 3,
    }
    assert saved["profiles"][0]["name"] == "fast"
    assert saved["profiles"][0]["provider"] == "openai"
    assert saved["routing"]["review"] == "fast"
    assert saved["keys"] == {"anthropic": True, "openai": False, "compatible": False}
    assert saved["prompts"]["extra"]["day"] == "多引用规则名"
    assert saved["defaults"]["includeNotes"] is True
    assert saved["budget"]["dailyTokens"] == 5000

    again = ai.settings_save(
        _anthropic_settings(
            model="claude-sonnet-5-5",
            apiKey="sk-openai",
            keyProvider="openai",
        )
    )
    assert again["keys"] == {"anthropic": True, "openai": True, "compatible": False}


def test_legacy_single_key_still_works(store: Store):
    ai = make_ai(store)
    ai.credentials.set(KEY_ID, "legacy-key")
    status = ai.status()
    assert status["hasKey"] is True
    assert status["keys"]["anthropic"] is True


def test_custom_prompt_is_applied_and_invalidates_cache(store: Store):
    add_trade(store, 1, 10.0)
    http = FakeHttp(anthropic_reply("正文"))
    ai = make_ai(store, http)
    ai.settings_save(_anthropic_settings())

    first = ai.review({"kind": "day"}, 1, 0)
    assert first["cached"] is False
    assert "用户补充要求" not in str(http.calls[0]["body"]["system"])

    ai.settings_save(
        _anthropic_settings(
            model="claude-sonnet-5-5",
            prompts={"mode": "append", "extra": {"day": "多引用规则名"}},
        )
    )
    second = ai.review({"kind": "day"}, 1, 0)
    assert second["cached"] is False
    assert "多引用规则名" in str(http.calls[1]["body"]["system"])


def test_routing_uses_profile_provider_and_model(store: Store):
    add_trade(store, 1, 10.0)
    reply = {
        "content": [{"type": "text", "text": "正文"}],
        "choices": [{"message": {"content": "正文"}}],
    }
    http = FakeHttp(reply)
    ai = make_ai(store, http)
    ai.settings_save(
        _anthropic_settings(
            profiles={
                "fast": {
                    "provider": "openai",
                    "model": "gpt-4.1-mini",
                    "baseUrl": "",
                }
            },
            routing={"review": "fast"},
        )
    )
    ai.settings_save(
        _anthropic_settings(apiKey="sk-openai", keyProvider="openai")
    )

    result = ai.review({"kind": "day"}, 1, 0)
    assert result["profile"] == "fast"
    assert result["provider"] == "openai"
    call = http.calls[0]
    assert call["url"] == "https://api.openai.com/v1/chat/completions"
    assert call["body"]["model"] == "gpt-4.1-mini"
    assert call["headers"]["authorization"] == "Bearer sk-openai"


def test_models_loads_caches_and_clears(store: Store):
    get = FakeGet(
        {
            "data": [
                {"id": "claude-sonnet-5-5", "display_name": "Claude Sonnet 5.5"},
                {"id": "claude-haiku-5-5"},
            ]
        }
    )
    ai = make_ai(store, http_get=get)
    ai.settings_save(_anthropic_settings())

    first = ai.models({"provider": "anthropic"})
    assert [item["id"] for item in first["models"]] == [
        "claude-haiku-5-5",
        "claude-sonnet-5-5",
    ]
    assert first["models"][1]["label"] == "Claude Sonnet 5.5"
    assert first["cached"] is False
    call = get.calls[0]
    assert call["url"] == "https://api.anthropic.com/v1/models?limit=1000"
    assert call["headers"]["x-api-key"] == "sk-x"
    assert "sk-x" not in str(first)

    second = ai.models({"provider": "anthropic"})
    assert second["cached"] is True
    assert len(get.calls) == 1

    ai.models({"provider": "anthropic", "refresh": True})
    assert len(get.calls) == 2

    assert ai.models_clear()["cleared"] is True
    ai.models({"provider": "anthropic"})
    assert len(get.calls) == 3


def test_compatible_models_falls_back_to_ollama(store: Store):
    calls: list[str] = []

    def get(url, headers, timeout):
        calls.append(url)
        if url.endswith("/v1/models"):
            raise AIError("PROVIDER", "服务返回 404", status=404)
        return {"models": [{"name": "qwen2.5:7b"}]}

    ai = make_ai(store, http_get=get)
    ai.settings_save(
        {
            "provider": "compatible",
            "model": "qwen2.5:7b",
            "baseUrl": "http://127.0.0.1:11434/v1",
        }
    )
    result = ai.models(
        {"provider": "compatible", "baseUrl": "http://127.0.0.1:11434/v1"}
    )
    assert [item["id"] for item in result["models"]] == ["qwen2.5:7b"]
    assert calls == [
        "http://127.0.0.1:11434/v1/models",
        "http://127.0.0.1:11434/api/tags",
    ]


def test_models_requires_key_for_hosted_providers(store: Store):
    ai = make_ai(store, http_get=FakeGet({"data": []}))
    with pytest.raises(AIError) as error:
        ai.models({"provider": "anthropic"})
    assert error.value.code == "NO_KEY"


def test_test_connection_reports_ok_and_failure(store: Store):
    ok = make_ai(store, http_get=FakeGet({"data": [{"id": "m-1"}]}))
    ok.settings_save(_anthropic_settings())
    assert ok.test_connection({"provider": "anthropic"})["ok"] is True
    assert ok.test_connection({"provider": "anthropic"})["count"] == 1

    failing = make_ai(store, http_get=FakeGet(error=AIError("PROVIDER", "连接失败")))
    failing.settings_save(_anthropic_settings())
    result = failing.test_connection({"provider": "anthropic"})
    assert result["ok"] is False
    assert result["notice"] == "连接失败"


def test_usage_summary_and_daily_budget(store: Store):
    add_trade(store, 1, 10.0)
    http = FakeHttp(
        {
            "content": [{"type": "text", "text": "正文"}],
            "usage": {"input_tokens": 100, "output_tokens": 50},
        }
    )
    ai = make_ai(store, http)
    ai.settings_save(_anthropic_settings(budget={"dailyTokens": 120}))

    ai.review({"kind": "day"}, 1, 0)
    usage = ai.status(1)["usage"]
    assert usage["today"]["tokens"] == 150
    assert usage["month"]["calls"] == 1
    assert usage["tasks"][0]["task"] == "review"
    assert usage["tasks"][0]["input"] == 100

    with pytest.raises(AIError) as error:
        ai.review({"kind": "day", "refresh": True}, 1, 0)
    assert error.value.code == "BUDGET"


def test_default_include_notes_applies_when_param_missing(store: Store):
    add_trade(store, 1, 10.0)
    review = Review(store)
    review.note_save({"date": review._today(), "note": "今天情绪稳。"}, 1)
    ai = make_ai(store)
    ai.settings_save({"defaults": {"includeNotes": True}})

    payload = ai.preview({"kind": "day"}, 1, 0)["payload"]
    assert payload["notes"][0]["text"] == "今天情绪稳。"

    without = ai.preview({"kind": "day", "includeNotes": False}, 1, 0)["payload"]
    assert "notes" not in without


def test_flat_v1_settings_still_load(store: Store):
    store.review_setting_set(
        "ai",
        {
            "enabled": False,
            "provider": "openai",
            "model": "gpt-4.1-mini",
            "baseUrl": "https://example.test/v1",
        },
    )
    status = make_ai(store).status()
    assert status["provider"] == "openai"
    assert status["model"] == "gpt-4.1-mini"
    assert status["generation"] == {
        "temperature": 0.4,
        "maxTokens": 900,
        "timeoutSeconds": 60,
        "retries": 2,
    }
    assert status["routing"]["review"] == "default"


def _now_epoch() -> int:
    return int(datetime.now(timezone.utc).timestamp())


def test_chat_reuses_review_and_caps_history(store: Store):
    add_trade(store, 1, 10.0)
    reply = {
        "content": [{"type": "text", "text": "追问回答"}],
        "usage": {"input_tokens": 80, "output_tokens": 20},
    }
    http = FakeHttp(reply)
    ai = make_ai(store, http)
    ai.settings_save(_anthropic_settings())
    review = ai.review({"kind": "day"}, 1, 0)
    # 生成复盘后再加一笔交易：追问必须用生成时的快照，不能把新数据带进去
    add_trade(store, 2, 5.0)

    chat = ai.chat(
        {
            "kind": "day",
            "date": review["date"],
            "question": "为什么算扛单？",
            "history": [
                {"role": "user", "text": "先问一句"},
                {"role": "assistant", "text": "先答一句"},
            ],
        },
        1,
        0,
    )
    assert chat["text"] == "追问回答"
    assert chat["rounds"] == 2
    assert chat["remaining"] == 4
    body = http.calls[1]["body"]
    assert body["max_tokens"] <= 400
    content = json.loads(body["messages"][0]["content"])
    assert content["review"] == review["text"]
    assert content["question"] == "为什么算扛单？"
    assert content["history"][0]["text"] == "先问一句"
    assert content["payload"]["kind"] == "day"
    assert content["payload"]["summary"]["trades"] == 1
    assert "sk-x" not in body["messages"][0]["content"]
    assert content["payload"].get("account") is None
    usage = ai.status(1)["usage"]
    assert any(item["task"] == "chat" for item in usage["tasks"])

    with pytest.raises(AIError) as no_review:
        ai.chat({"kind": "month", "question": "上月呢？"}, 1, 0)
    assert no_review.value.code == "NO_REVIEW"

    with pytest.raises(AIError) as limit:
        ai.chat(
            {
                "kind": "day",
                "date": review["date"],
                "question": "还能问吗",
                "history": [
                    {"role": "user", "text": f"问题{index}"} for index in range(6)
                ],
            },
            1,
            0,
        )
    assert limit.value.code == "CHAT_LIMIT"


def test_rules_extracts_candidates_without_writing(store: Store):
    analysis = (
        "### 做对了什么\n- 控制了单笔风险\n"
        "### 问题出在哪\n- 浮盈回吐 3 次\n- 追单 2 次\n"
        "### 下次怎么做\n- 浮盈到 1R 时移到保本\n"
    )
    store.ai_review_save(
        1,
        "week",
        "2026-11-20",
        "anthropic",
        "claude-sonnet-5-5",
        analysis,
        _now_epoch(),
        "hash-1",
        100,
        50,
    )
    reply = (
        "```json\n"
        '[{"text": "浮盈到 1R 后止损移到保本", "reason": "3 次盈利单回吐", '
        '"source": ["week:2026-11-20", "trade:999"]}, '
        '{"text": "", "reason": "空文本"}]\n'
        "```"
    )
    http = FakeHttp(anthropic_reply(reply))
    ai = make_ai(store, http)
    ai.settings_save(_anthropic_settings())

    result = ai.rules({"days": 90}, 1, 0)
    assert result["sourceCount"] == 1
    assert len(result["candidates"]) == 1
    candidate = result["candidates"][0]
    assert candidate["text"] == "浮盈到 1R 后止损移到保本"
    assert candidate["reason"] == "3 次盈利单回吐"
    assert candidate["sources"] == ["week:2026-11-20"]
    sent = json.loads(http.calls[0]["body"]["messages"][0]["content"])
    assert sent["reviews"][0]["problems"] == ["浮盈回吐 3 次", "追单 2 次"]
    assert sent["reviews"][0]["next"] == ["浮盈到 1R 时移到保本"]
    assert store.playbooks_list(1) == []


def test_rules_requires_reviews(store: Store):
    ai = make_ai(store, FakeHttp(anthropic_reply("[]")))
    ai.settings_save(_anthropic_settings())
    with pytest.raises(AIError) as error:
        ai.rules({"days": 90}, 1, 0)
    assert error.value.code == "NO_REVIEWS"


def _epoch_on(day) -> int:
    return int(datetime.combine(day, dt_time(12, 0), tzinfo=timezone.utc).timestamp())


def test_due_is_local_and_skips_periods_without_trades(store: Store):
    http = FakeHttp(anthropic_reply("不应调用"))
    ai = make_ai(store, http)
    assert ai.due(1, 0)["items"] == []
    assert http.calls == []


def test_due_reminds_missing_week_after_month_is_done(store: Store):
    today = datetime.strptime(Review(store)._today(), "%Y-%m-%d").date()
    prev_week_end = today - timedelta(days=today.weekday() + 1)
    week_day = prev_week_end - timedelta(days=2)
    timestamp = _epoch_on(week_day)
    add_trade(store, 10, -5.0, close_time=timestamp, open_time=timestamp - 600)

    prev_month_end = today.replace(day=1) - timedelta(days=1)
    store.ai_review_save(
        1,
        "month",
        prev_month_end.strftime("%Y-%m-%d"),
        "anthropic",
        "claude-sonnet-5-5",
        "上月复盘",
        _now_epoch(),
        "hash-month",
    )

    http = FakeHttp(anthropic_reply("不应调用"))
    ai = make_ai(store, http)
    due = ai.due(1, 0)
    assert [item["kind"] for item in due["items"]] == ["week"]
    assert due["items"][0]["date"] == prev_week_end.strftime("%Y-%m-%d")
    assert due["items"][0]["trades"] == 1
    assert http.calls == []

    store.ai_review_save(
        1,
        "week",
        prev_week_end.strftime("%Y-%m-%d"),
        "anthropic",
        "claude-sonnet-5-5",
        "上周复盘",
        _now_epoch(),
        "hash-week",
    )
    assert ai.due(1, 0)["items"] == []


# ---------- M3：盘面快照 / 研判 / 下单前 ----------

AS_OF = 1_796_072_000


def ai_bars(count: int = 80, start: int = 1_796_000_000) -> list[dict]:
    out = []
    price = 1.08
    for index in range(count):
        close = price + 0.00005 * index
        out.append(
            {
                "time": start + index * 900,
                "open": close - 0.0001,
                "high": close + 0.0002,
                "low": close - 0.0002,
                "close": close,
                "volume": 10,
            }
        )
    return out


def market_params(**overrides) -> dict:
    params = {
        "symbol": "EURUSD",
        "timeframe": "15",
        "asOf": AS_OF,
        "digits": 5,
        "point": 0.0001,
        "tick": {"bid": 1.084, "ask": 1.0842},
        "bars": ai_bars(),
        "positions": [
            {
                "ticket": 123,
                "symbol": "EURUSD",
                "side": "buy",
                "volume": 0.5,
                "entry": 1.08,
                "sl": 1.077,
                "tp": 1.086,
                "current": 1.0841,
                "durationMin": 95,
            }
        ],
    }
    params.update(overrides)
    return params


def view_params(**overrides) -> dict:
    bars = {key: ai_bars() for key in ("5", "15", "60", "240")}
    params = {
        "symbol": "EURUSD",
        "timeframe": "15",
        "asOf": AS_OF,
        "digits": 5,
        "point": 0.0001,
        "tick": {"bid": 1.084, "ask": 1.0842},
        "bars": bars,
        "horizonBars": 24,
    }
    params.update(overrides)
    return params


VIEW_REPLY = """### 结论
- 偏向：偏多
- 把握度：高
- 时间尺度：日内
### 依据
- M15 变动 0.42%，位于区间上部
- H1 RSI 61，EMA20 上方
- 趋势一致
### 反方证据
- H4 变动 -0.21%
- 波动分位偏高
### 观察位
- 区间高 1.0890 / 低 1.0820，仅观察，不是买卖指令
### 失效条件
- 跌回区间中部
- 多周期转空
"""


def enabled_ai(store: Store, text: str = "### 当前盘面\n- 区间上部\n\nAI 提示，不构成交易建议"):
    http = FakeHttp(anthropic_reply(text))
    ai = make_ai(store, http)
    ai.settings_save({"enabled": True, "apiKey": "sk-x"})
    return ai, http


def test_snapshot_whitelists_fields_and_stays_small():
    payload, fields = ai_snapshot.build_market(market_params())
    assert payload["kind"] == "market"
    assert payload["structure"]["bars"] == 80
    assert payload["positions"][0]["symbol"] == "EURUSD"
    assert "ticket" not in payload["positions"][0]
    assert payload["_size"] <= ai_snapshot.MAX_MARKET_BYTES
    assert any(field["key"] == "structure" for field in fields)
    assert "open" not in json.dumps(payload)


def test_snapshot_rejects_future_replay_data():
    with pytest.raises(ai_snapshot.SnapshotError):
        ai_snapshot.build_market(market_params(replayAsOf=AS_OF - 1800))


def test_market_preview_works_without_key(store: Store):
    out = make_ai(store).market(market_params(preview=True), 1, 0)
    assert out["preview"] is True
    assert out["bytes"] <= ai_snapshot.MAX_MARKET_BYTES
    assert out["payload"]["price"]["bid"] == 1.084


def test_market_sends_only_aggregates_and_caches(store: Store):
    ai, http = enabled_ai(store)
    first = ai.market(market_params(), 1, 0)
    second = ai.market(
        market_params(asOf=AS_OF + 60, tick={"bid": 1.0845, "ask": 1.0847}), 1, 0
    )
    assert first["kind"] == "market"
    assert first["disclaimer"] in first["text"]
    assert second["cached"] is True
    assert len(http.calls) == 1
    content = http.calls[0]["body"]["messages"][0]["content"]
    assert "ticket" not in content
    assert '"open"' not in content
    assert "EURUSD" in content


def test_precheck_includes_plan_and_rules_without_ticket(store: Store):
    ai, http = enabled_ai(store, "### 计划与历史\n- 风险 1R\n\nAI 提示，不构成交易建议")
    out = ai.precheck(
        market_params(
            plan={
                "symbol": "EURUSD",
                "side": "buy",
                "volume": 0.5,
                "sl": 1.077,
                "ticket": 99,
            },
            rules=["止损已设", "单笔风险不超过 1R"],
        ),
        1,
        0,
    )
    assert out["kind"] == "precheck"
    content = http.calls[0]["body"]["messages"][0]["content"]
    assert "单笔风险不超过 1R" in content
    assert "ticket" not in content
    assert "123" not in content


def test_view_saves_direction_and_reuses_cache(store: Store):
    ai, http = enabled_ai(store, VIEW_REPLY)
    first = ai.view(view_params(), 1, 0)
    assert first["direction"] == "偏多"
    assert first["confidence"] == "高"
    assert first["horizon"] == "日内"
    assert first["viewId"] > 0
    second = ai.view(
        view_params(asOf=AS_OF + 60, tick={"bid": 1.0845, "ask": 1.0847}), 1, 0
    )
    assert second["cached"] is True
    assert second["viewId"] == first["viewId"]
    assert len(http.calls) == 1
    rows = store.ai_views_recent(1)
    assert rows[0]["atr_at_call"] is not None


def test_views_evaluates_hits_and_shows_rate_above_sample(store: Store):
    ai, _http = enabled_ai(store, VIEW_REPLY)
    created = epoch_noon() - 10 * 86400
    ids = [
        store.ai_views_add(
            1,
            "EURUSD",
            "15",
            "2026-11-29T09:12:00+08:00",
            f"hash-{index}",
            "anthropic",
            "claude-sonnet-5-5",
            "偏多",
            "中",
            24,
            1.08,
            0.001,
            "### 结论\n- 偏向：偏多",
            created,
        )
        for index in range(20)
    ]
    out = ai.views({}, 1, 0, quotes=[{"id": item, "close": 1.081} for item in ids])
    assert out["evaluated"] == 20
    assert out["stats"]["sample"] == 20
    assert out["stats"]["shown"] is True
    assert out["stats"]["hitRate"] == 1.0
    assert all(item["outcome"] == "hit" for item in out["history"])


def test_views_hides_rate_below_sample_and_marks_miss(store: Store):
    ai, _http = enabled_ai(store, VIEW_REPLY)
    created = epoch_noon() - 10 * 86400
    first = store.ai_views_add(
        1, "EURUSD", "15", "2026-11-29T09:12:00+08:00", "h1", "anthropic", "m",
        "偏多", "中", 24, 1.08, 0.001, "text", created,
    )
    second = store.ai_views_add(
        1, "EURUSD", "15", "2026-11-29T09:12:00+08:00", "h2", "anthropic", "m",
        "偏空", "低", 24, 1.08, 0.001, "text", created,
    )
    out = ai.views(
        {},
        1,
        0,
        quotes=[{"id": first, "close": 1.079}, {"id": second, "close": 1.079}],
    )
    assert out["stats"]["sample"] == 2
    assert out["stats"]["shown"] is False
    assert out["stats"]["hitRate"] == 0.5
    outcomes = {item["id"]: item["outcome"] for item in out["history"]}
    assert outcomes[first] == "miss"
    assert outcomes[second] == "hit"
