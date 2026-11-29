"""AI 行情快照：只用本地 K 线聚合出白名单字段，绝不外发原始 K 线或账户信息。

调用方是 gateway/ai.py；这里只做纯计算，不读凭据、不出网。
"""

from __future__ import annotations

import json
from datetime import datetime, timezone
from typing import Any

MAX_MARKET_BYTES = 4096
MAX_VIEW_BYTES = 8192

TF_LABELS = {
    "1": "M1",
    "5": "M5",
    "15": "M15",
    "30": "M30",
    "60": "H1",
    "240": "H4",
    "D1": "D1",
}


class SnapshotError(Exception):
    """快照不合格：数据不足、字段越界或体积超限。"""


def _round(value: float | None, digits: int = 2) -> float | None:
    if value is None:
        return None
    return round(float(value), digits)


def _bars(params: dict[str, Any]) -> list[dict[str, Any]]:
    raw = params.get("bars")
    if not isinstance(raw, list) or not raw:
        raise SnapshotError("没有可用的 K 线")
    out: list[dict[str, Any]] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        try:
            bar = {
                "time": int(item["time"]),
                "open": float(item["open"]),
                "high": float(item["high"]),
                "low": float(item["low"]),
                "close": float(item["close"]),
            }
        except (KeyError, TypeError, ValueError):
            continue
        if bar["high"] < bar["low"]:
            continue
        out.append(bar)
    if len(out) < 5:
        raise SnapshotError("K 线数量不足")
    out.sort(key=lambda bar: bar["time"])
    return out


def ema(values: list[float], period: int) -> float | None:
    if len(values) < period or period <= 0:
        return None
    seed = sum(values[:period]) / period
    multiplier = 2 / (period + 1)
    value = seed
    for item in values[period:]:
        value = item * multiplier + value * (1 - multiplier)
    return value


def rsi(closes: list[float], period: int = 14) -> float | None:
    if len(closes) < period + 1:
        return None
    gains = 0.0
    losses = 0.0
    for index in range(1, period + 1):
        diff = closes[index] - closes[index - 1]
        gains += max(diff, 0.0)
        losses += max(-diff, 0.0)
    avg_gain = gains / period
    avg_loss = losses / period
    for index in range(period + 1, len(closes)):
        diff = closes[index] - closes[index - 1]
        avg_gain = (avg_gain * (period - 1) + max(diff, 0.0)) / period
        avg_loss = (avg_loss * (period - 1) + max(-diff, 0.0)) / period
    if avg_loss == 0:
        return 100.0
    relative = avg_gain / avg_loss
    return 100 - 100 / (1 + relative)


def atr_series(bars: list[dict[str, Any]], period: int = 14) -> list[float]:
    if len(bars) < 2:
        return []
    ranges: list[float] = []
    for index in range(1, len(bars)):
        bar = bars[index]
        previous = bars[index - 1]["close"]
        ranges.append(
            max(
                bar["high"] - bar["low"],
                abs(bar["high"] - previous),
                abs(bar["low"] - previous),
            )
        )
    if len(ranges) < period:
        return []
    value = sum(ranges[:period]) / period
    out = [value]
    for item in ranges[period:]:
        value = (value * (period - 1) + item) / period
        out.append(value)
    return out


def _percentile(values: list[float], target: float) -> float | None:
    if not values:
        return None
    hits = sum(1 for item in values if item <= target)
    return round(hits / len(values), 2)


def summarize_bars(bars: list[dict[str, Any]]) -> dict[str, Any]:
    closes = [bar["close"] for bar in bars]
    highs = [bar["high"] for bar in bars]
    lows = [bar["low"] for bar in bars]
    first_open = bars[0]["open"]
    last_close = closes[-1]
    high = max(highs)
    low = min(lows)
    span = high - low
    atr_values = atr_series(bars)
    current_atr = atr_values[-1] if atr_values else None
    ema20 = ema(closes, 20)
    ema50 = ema(closes, 50)
    return {
        "bars": len(bars),
        "changePct": _round((last_close - first_open) / first_open * 100 if first_open else 0),
        "rangeHigh": _round(high, 6),
        "rangeLow": _round(low, 6),
        "rangePos": _round((last_close - low) / span if span else 0.5),
        "atr": _round(current_atr, 6),
        "atrPercentile": _percentile(atr_values, current_atr) if current_atr else None,
        "ema20DistPct": _round((last_close - ema20) / last_close * 100 if ema20 else None),
        "ema50DistPct": _round((last_close - ema50) / last_close * 100 if ema50 else None),
        "rsi14": _round(rsi(closes)),
    }


def _session(bars: list[dict[str, Any]], as_of: int) -> dict[str, Any]:
    recent = [bar for bar in bars if bar["time"] >= as_of - 86400]
    if not recent:
        recent = bars
    high = max(bar["high"] for bar in recent)
    low = min(bar["low"] for bar in recent)
    close = recent[-1]["close"]
    span = high - low
    position = "mid"
    if span:
        ratio = (close - low) / span
        position = "upper-half" if ratio >= 0.6 else "lower-half" if ratio <= 0.4 else "mid"
    hours = max(0.0, min(24.0, (as_of - recent[0]["time"]) / 3600))
    return {
        "hoursOpen": round(hours, 1),
        "high": _round(high, 6),
        "low": _round(low, 6),
        "position": position,
    }


def _as_of_text(params: dict[str, Any], as_of: int) -> str:
    text = params.get("asOfText")
    if isinstance(text, str) and text.strip():
        return text.strip()[:40]
    offset = int(params.get("timezoneOffsetMin") or 0)
    moment = datetime.fromtimestamp(as_of + offset * 60, timezone.utc)
    sign = "+" if offset >= 0 else "-"
    hours, minutes = divmod(abs(offset), 60)
    return moment.strftime("%Y-%m-%dT%H:%M:%S") + f"{sign}{hours:02d}:{minutes:02d}"


def _replay_guard(params: dict[str, Any], as_of: int) -> None:
    replay_as_of = params.get("replayAsOf")
    if replay_as_of is None:
        return
    try:
        limit = int(replay_as_of)
    except (TypeError, ValueError) as exc:
        raise SnapshotError("回放时间戳无效") from exc
    if as_of > limit + 1:
        raise SnapshotError("快照时间晚于回放游标，已拒绝未来数据")


def _price(params: dict[str, Any], bars: list[dict[str, Any]], digits: int) -> dict[str, Any]:
    tick = params.get("tick") if isinstance(params.get("tick"), dict) else {}
    close = bars[-1]["close"]
    bid = float(tick.get("bid") or close)
    ask = float(tick.get("ask") or close)
    point = float(params.get("point") or 0) or 10 ** (-digits)
    return {
        "bid": round(bid, digits),
        "ask": round(ask, digits),
        "spreadPoints": round((ask - bid) / point, 1) if point else 0.0,
    }


def _positions(params: dict[str, Any], price: dict[str, Any], digits: int) -> list[dict[str, Any]]:
    raw = params.get("positions")
    if not isinstance(raw, list):
        return []
    mid = (float(price["bid"]) + float(price["ask"])) / 2
    out: list[dict[str, Any]] = []
    for item in raw[:20]:
        if not isinstance(item, dict):
            continue
        side = str(item.get("side") or "")
        if side not in ("buy", "sell"):
            continue
        try:
            entry = float(item.get("entry") or 0)
            volume = float(item.get("volume") or 0)
            current = float(item.get("current") or mid)
            sl = item.get("sl")
            sl_value = float(sl) if sl is not None else None
            tp = item.get("tp")
            tp_value = float(tp) if tp is not None else None
            r_value = item.get("r")
            if r_value is None and sl_value is not None and entry != sl_value:
                risk = entry - sl_value if side == "buy" else sl_value - entry
                if risk:
                    r_value = (current - entry) / risk if side == "buy" else (entry - current) / risk
            duration = item.get("durationMin")
            out.append(
                {
                    "symbol": str(item.get("symbol") or params.get("symbol") or "")[:20],
                    "side": side,
                    "volume": round(volume, 2),
                    "entry": round(entry, digits),
                    "sl": round(sl_value, digits) if sl_value is not None else None,
                    "tp": round(tp_value, digits) if tp_value is not None else None,
                    "current": round(current, digits),
                    "r": _round(float(r_value), 2) if r_value is not None else None,
                    "durationMin": int(duration) if duration is not None else None,
                }
            )
        except (TypeError, ValueError):
            continue
    return out


def _recent(params: dict[str, Any]) -> dict[str, Any] | None:
    raw = params.get("recent")
    if not isinstance(raw, dict):
        return None
    tags = []
    for item in (raw.get("topTags") or [])[:5]:
        if isinstance(item, dict) and item.get("tag"):
            tags.append(
                {
                    "tag": str(item["tag"])[:20],
                    "netR": _round(float(item.get("netR") or 0), 2),
                }
            )
    return {
        "symbolTrades": int(raw.get("symbolTrades") or 0),
        "symbolWinRate": _round(raw.get("symbolWinRate"), 2),
        "symbolNetR": _round(raw.get("symbolNetR"), 2),
        "topTags": tags,
    }


def _exposure(positions: list[dict[str, Any]], params: dict[str, Any]) -> dict[str, Any]:
    net = 0.0
    symbol_risk = 0.0
    for item in positions:
        sign = 1 if item["side"] == "buy" else -1
        net += sign * float(item["volume"])
        if item.get("r") is not None:
            symbol_risk += abs(float(item["r"]))
    total = params.get("totalOpenRiskR")
    if total is None:
        total = symbol_risk
    return {
        "symbolNetVolume": round(net, 2),
        "symbolRiskR": round(symbol_risk, 2),
        "totalOpenRiskR": _round(float(total), 2),
    }


def _guard_size(payload: dict[str, Any], limit: int) -> int:
    size = len(json.dumps(payload, ensure_ascii=False).encode("utf-8"))
    if size > limit:
        raise SnapshotError(f"快照 {size} 字节，超过 {limit} 字节上限")
    return size


def build_market(params: dict[str, Any]) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    bars = _bars(params)
    as_of = int(params.get("asOf") or bars[-1]["time"])
    _replay_guard(params, as_of)
    digits = max(0, min(int(params.get("digits") or 5), 8))
    summary = summarize_bars(bars)
    price = _price(params, bars, digits)
    positions = _positions(params, price, digits)
    payload = {
        "kind": "market",
        "symbol": str(params.get("symbol") or "")[:20],
        "timeframe": TF_LABELS.get(str(params.get("timeframe") or "15"), "M15"),
        "asOf": _as_of_text(params, as_of),
        "price": price,
        "structure": summary,
        "session": _session(bars, as_of),
        "positions": positions,
        "exposure": _exposure(positions, params),
    }
    recent = _recent(params)
    if recent:
        payload["recent"] = recent
    size = _guard_size(payload, MAX_MARKET_BYTES)
    fields = [
        {
            "key": "price",
            "label": "报价",
            "text": f"{payload['symbol']} {payload['timeframe']} · 买 {price['bid']} / 卖 {price['ask']} · 点差 {price['spreadPoints']}",
        },
        {
            "key": "structure",
            "label": "结构",
            "text": f"变动 {summary['changePct']}% · 区间位置 {summary['rangePos']} · ATR {summary['atr']} · RSI {summary['rsi14']}",
        },
        {
            "key": "session",
            "label": "时段",
            "text": f"开市 {payload['session']['hoursOpen']} 小时 · 高 {payload['session']['high']} / 低 {payload['session']['low']}",
        },
        {
            "key": "positions",
            "label": "持仓",
            "text": f"{len(positions)} 个 · 净手数 {payload['exposure']['symbolNetVolume']} · 风险 {payload['exposure']['symbolRiskR']}R"
            if positions
            else "未包含持仓",
        },
    ]
    payload["_size"] = size
    return payload, fields


def build_view(
    params: dict[str, Any],
) -> tuple[dict[str, Any], list[dict[str, Any]], dict[str, float]]:
    """多周期研判快照；额外返回每个周期的当前 ATR，供事后评估使用。"""
    raw = params.get("bars")
    if not isinstance(raw, dict) or not raw:
        raise SnapshotError("没有可用的多周期 K 线")
    ordered = [key for key in ("5", "15", "60", "240") if key in raw]
    ordered += [key for key in raw if key not in ordered]
    timeframes = []
    atr_by_tf: dict[str, float] = {}
    primary_bars: list[dict[str, Any]] | None = None
    for key in ordered:
        try:
            bars = _bars({"bars": raw.get(key)})
        except SnapshotError:
            continue
        summary = summarize_bars(bars)
        label = TF_LABELS.get(str(key), str(key))
        timeframes.append({"tf": label, **summary})
        if summary.get("atr"):
            atr_by_tf[label] = float(summary["atr"])
        if primary_bars is None or str(key) == "15":
            primary_bars = bars
    if primary_bars is None or not timeframes:
        raise SnapshotError("多周期 K 线不足")
    as_of = int(params.get("asOf") or primary_bars[-1]["time"])
    _replay_guard(params, as_of)
    digits = max(0, min(int(params.get("digits") or 5), 8))
    price = _price(params, primary_bars, digits)
    signs: list[int] = []
    for item in timeframes:
        for key in ("changePct", "ema20DistPct"):
            value = item.get(key)
            if value is not None and value != 0:
                signs.append(1 if value > 0 else -1)
    if signs and all(sign > 0 for sign in signs):
        align = "up"
    elif signs and all(sign < 0 for sign in signs):
        align = "down"
    else:
        align = "mixed"
    h1 = next((item for item in timeframes if item["tf"] == "H1"), timeframes[0])
    structure = (
        "trend"
        if abs(float(h1.get("ema20DistPct") or 0)) >= 0.1
        and abs(float(h1.get("changePct") or 0)) >= 0.2
        else "range"
    )
    payload: dict[str, Any] = {
        "kind": "view",
        "symbol": str(params.get("symbol") or "")[:20],
        "asOf": _as_of_text(params, as_of),
        "price": price,
        "timeframes": [
            {
                key: item.get(key)
                for key in (
                    "tf",
                    "changePct",
                    "rangePos",
                    "atr",
                    "rsi14",
                    "ema20DistPct",
                )
            }
            for item in timeframes
        ],
        "signals": {
            "trendAlign": align,
            "structure": structure,
            "atrPercentile": timeframes[0].get("atrPercentile"),
        },
        "session": _session(primary_bars, as_of),
    }
    context = params.get("userContext")
    if isinstance(context, str) and context.strip():
        payload["userContext"] = context.strip()[:1000]
    size = _guard_size(payload, MAX_VIEW_BYTES)
    fields = [
        {
            "key": f"tf:{item['tf']}",
            "label": item["tf"],
            "text": f"变动 {item['changePct']}% · 区间 {item['rangePos']} · ATR {item['atr']} · RSI {item['rsi14']}",
        }
        for item in timeframes
    ]
    fields.append(
        {
            "key": "signals",
            "label": "信号",
            "text": f"趋势 {align} · 结构 {structure} · ATR 分位 {payload['signals']['atrPercentile']}",
        }
    )
    if "userContext" in payload:
        fields.append(
            {"key": "userContext", "label": "你粘贴的文字", "text": f"{len(payload['userContext'])} 字"}
        )
    payload["_size"] = size
    return payload, fields, atr_by_tf
