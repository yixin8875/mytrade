# 交易台成交量与 MT5 不一致：排查报告

- 日期：2026-11-30
- 范围：`gateway/worker_market.py`、`gateway/mt5_worker.py`、`gateway/worker_base.py`、`src/chart/tv/datafeed.ts`
- 结论：**历史 K 线的成交量来自 MT5 `tick_volume`，应当一致；正在走的那根 K 线不是，它显示的是网关 10Hz 轮询次数**。另外周线/月线的实时 K 线时间桶用固定秒数对齐，与 MT5 的周/月起点不一致。
- 状态：2026-11-30 已按「方案 A」修复——`WorkerMarket._update_bar` 改为回源 MT5 当前 K 线（`_current_bar`），
  成交量、OHLC、时间戳全部以 MT5 为准，并更新了 `gateway/tests/test_worker_market_extra.py`；前端无改动。

---

## TL;DR

| 现象 | 根因 | 位置 |
| --- | --- | --- |
| 当前 K 线成交量与 MT5 差很多，冷门品种偏大、热门品种偏小 | 实时 K 线成交量 = 订阅快照 + 每次轮询 `+1`，与市场真实笔数无关 | `worker_market.py:357-383`、`mt5_worker.py:349-351` |
| 收盘/休市后成交量还在往上涨 | 轮询照常执行，不检查是否出现新 tick | 同上 |
| 周线/月线的实时 K 线时间戳与 MT5 对不上，成交量记错桶 | `604800 / 2592000` 固定秒对齐，不是自然周/自然月 | `worker_base.py:66-76`、`worker_market.py:358-369` |
| 切周期或重启后数值突然"跳"回和 MT5 一致 | 前端重取历史，实时合成值被真实值覆盖 | `src/chart/tv/datafeed.ts:84-114` |
| 个别品种还是对不上 | 口径不同：MT5 那边可能显示的是 Real Volume | `worker_market.py:34,230,289`（只用了 `tick_volume`） |

---

## 1. 数据链路

```
MT5 终端
  ├─ copy_rates_from_pos / copy_rates_range   → 历史 & 订阅快照（tick_volume，正确）
  └─ symbol_info_tick（每 0.1s 轮询一次）      → 合成实时 K 线（volume 自己 +1，错误）
        ↓
gateway  ── history.get ───────────────→ datafeed.getBars ──→ TradingView 历史 K 线
         ── bars.subscribe（快照） ─────→ datafeed.subscribeBars
         ── "bar" 事件（0.25s 节流推送）→ onTick ────────────→ TradingView 当前 K 线
                                                                      ↓
                                                            成交量指标 / 成交量图
```

- 历史 K 线：`worker_market.py:223-233`，逐根取 MT5 `tick_volume`，**正确**。
- 订阅快照：`worker_market.py:278-290`，取 MT5 最后一根 K 线，**正确**。
- 实时更新：`worker_market.py:357-383`，**自己合成 OHLCV**，成交量按轮询次数累加，**错误**。
- 前端只做透传：`datafeed.ts:45-55`（`volume: bar.volume`）、`datafeed.ts:256-260`（`onTick`），没有二次加工。

---

## 2. 问题逐条

### P0：实时 K 线的成交量 = 轮询次数，不是 MT5 的 tick_volume

证据链：

1. 主循环每 0.10 秒调用一次 `_poll_ticks()`（`mt5_worker.py:349-351`）：
   ```python
   if now - last_tick >= 0.10:
       last_tick = now
       self._poll_ticks()
   ```
2. `_poll_ticks` 对每个 `(symbol, resolution)` 订阅都调用一次 `_update_bar`
   （`worker_market.py:330-355`）。
3. `_update_bar` 对同一根 K 线**无条件** `volume + 1.0`，不判断这一轮是否真的来了新 tick
   （`worker_market.py:370-378`）：
   ```python
   bar = {
       ...
       "volume": float(bar["volume"]) + 1.0,
   }
   ```
4. 0.25 秒的 `last_push` 节流只控制**推送频率**，不影响累加（`worker_market.py:380-383`）。

因此：

```
交易台显示值 ≈ 订阅那一刻的 MT5 tick_volume + 已过去的秒数 × 10
```

与品种、时段、真实成交笔数**完全无关**。同一根 1 分钟 K 线，交易台大约会显示 `+600`（扣掉推送节流和主循环其他工作，实际约 9~10 次/秒）。

典型量级对比（1 分钟 K 线，仅为量级示意，实际随券商数据源浮动）：

| 品种 / 时段 | MT5 1m tick volume 典型值 | 交易台显示 |
| --- | --- | --- |
| EURUSD 亚洲午后 | 50 ~ 200 | ≈ 600（偏高） |
| EURUSD 欧美重叠 | 300 ~ 1500 | ≈ 600（可能偏低） |
| XAUUSD 欧美盘 | 1000 ~ 5000 | ≈ 600（严重偏低） |
| XAUUSD 非农/CPI | 10000+ | ≈ 600（差一到两个数量级） |

这解释了为什么"感觉有问题"：它不是整体偏移，而是**方向都不固定**，安静时偏大、活跃时偏小。

> 补充：MT5 的 `symbol_info_tick` 只返回**最后一笔**报价，拿不到"这一轮新增了多少笔"。
> 所以只要用"轮询 + 本地计数"来估算成交量，数学上就不可能对。

### P1：收盘/休市后成交量继续增长

`_update_bar` 的时间桶由 `tick.time` 计算（`worker_market.py:358-359`）。休市时 `tick.time` 停在最后一笔，
桶不变，但代码仍每 0.1 秒 `+1`。于是：

- 周末挂着图表：最后一根 K 线的成交量会一直涨（每小时 +36000）。
- MT5 里同一根 K 线纹丝不动。

这是最容易复现、也最能佐证 P0 的现象。

### P1：周线 / 月线实时 K 线的时间桶错位

`RES_SECONDS`（`worker_base.py:66-76`）用固定秒数定义周期：

```python
"1W": 604800,
"1M": 2592000,
```

`_update_bar` 用 `(ts // seconds) * seconds` 求桶起点（`worker_market.py:358-359`）。

- **周线**：Unix epoch 是 1970-01-01（周四），所以周桶永远落在**周四 00:00**；
  MT5 的周线一般从周一 00:00 开始（个别券商周日）。
- **月线**：2592000 秒 = 30 天滚动，不是自然月。

实测：`2026-11-26 14:30`（周四）→ 周桶 `2026-11-26 00:00`（MT5 应为 `2026-11-23` 周一）；
月桶 `2026-11-03 00:00`（MT5 应为 `2026-11-01`）。

后果：实时那根周/月 K 线的时间戳与 MT5 不一致，图上可能出现一根错位的 K 线，
成交量也记进了错误的桶。分钟/小时/日线不受影响（都能被 86400 整除）。

### P2：成交量口径 —— tick_volume vs real_volume

网关三个取数点都只读 `tick_volume`（`worker_market.py:34,230,289`），从不读 `real_volume`。

MT5 图表右键的"成交量"可以切换 Tick / Real：

- 外汇和多数 CFD 的 real volume 为 0，只能用 tick volume，此时两边口径一致；
- 部分指数/期货类 CFD 有真实成交量，若 MT5 那边切到 Real Volume，**本来就不是一个数**。

另外 TradingView 官方网页版用的是它自己的行情源（交易所成交量），与本项目无关，
不要拿 TV 官网和交易台对比。

### P2：没有回源校正，快照会线性漂移

订阅时取的是 MT5 当时那根 K 线的真实值（`worker_market.py:278-290`），之后再也不回源。
显示值与 MT5 的差值随时间线性增长（每秒约 +10 减去真实笔数）。

只有在以下时机才会被纠正：切换品种/周期、重连（`datafeed.ts:84-114` 会重发订阅并让图表重新 `getBars`）、
重启应用。**"切一下周期就对了"是这条链路的典型特征。**

### P3：顺带发现的其他细节

- 新 K 线的 `open` 用上一根的 `close`（`worker_market.py:364`），MT5 用该周期首个 tick 价，跳空时不同。
- 实时 K 线的 `high/low` 只用 `tick.bid` 更新，MT5 的 OHLC 可能包含 ask 侧波动（视品种报价方式）。
- 图表库合成的周期（2/3/10/45 分、2h 等）按基础周期**累加**成交量，这个求和与 MT5 同周期一致，
  前提是基础周期数据本身正确——对比时请保证两边品种、周期、服务器时间一致。
- 3M/6M/12M 由网关按月线求和（`resolutions.py:36-66`），历史部分正确；实时部分同样受 P0/P1 影响。

---

## 3. 快速验证（约 5 分钟）

1. 同一品种、同一周期把 MT5 和交易台并排打开，盯住当前正在走的那根 K 线。
2. 数 10 秒：交易台成交量应涨 **约 100**，MT5 涨的是这 10 秒真实笔数。
3. 收盘/休市后保持图表打开 1 分钟：交易台继续涨，MT5 不动 → 坐实 P0/P1。
4. 切一次周期（或重启应用）再切回来：最新几根 K 线的成交量会变成与 MT5 一致 → 坐实"只有实时/刚收盘的 K 线是错的"。
5. 周线、月线各看一次实时那根 K 线的时间戳 → 坐实 P1。

可选：临时在 `_update_bar` 里打印 `copy_rates_from_pos(symbol, tf, 0, 1)` 的 `tick_volume`
与合成值对比，能直接看到漂移曲线。

---

## 4. 修复建议

### 方案 A（推荐，已实现）：实时 K 线直接回源 MT5

不再手工合成 OHLCV，每个推送周期（0.25s）读一次 MT5 当前 K 线：

```python
def _current_bar(self, symbol: str, resolution: str) -> dict | None:
    tf = TIMEFRAMES.get(resolution)
    if tf is None:
        return None
    rates = mt5.copy_rates_from_pos(symbol, tf, 0, 1)
    if rates is None or len(rates) == 0:
        return None
    r = rates[-1]
    return {
        "time": int(r["time"]),
        "open": float(r["open"]),
        "high": float(r["high"]),
        "low": float(r["low"]),
        "close": float(r["close"]),
        "volume": float(r["tick_volume"]),
    }

def _update_bar(self, symbol: str, resolution: str, state: dict) -> None:
    now = time.monotonic()
    if now - state["last_push"] < 0.25:
        return                      # 未到推送窗口就不必读 MT5
    # 先记时间窗口：MT5 读失败时也按 4Hz 重试，避免刷 IPC
    state["last_push"] = now
    bar = self._current_bar(symbol, resolution)
    if bar is None:
        return
    previous = state.get("bar")
    if previous is not None and bar["time"] < int(previous["time"]):
        return                      # 不让图表时间倒退
    state["bar"] = bar
    self._emit("bar", {"symbol": symbol, "resolution": resolution, "bar": bar})
```

优点：

- 成交量、OHLC、K 线时间戳全部与 MT5 一致；
- 顺带修好周线/月线时间桶错位、新 K 线 `open`、休市继续增长；
- 逻辑更简单，删掉一套自己维护的合成状态。

成本：

- 每个 `(symbol, resolution)` 每 0.25 秒一次 `copy_rates_from_pos`，是 MT5 本地 IPC，开销很小；
  四图布局、同品种多周期最多几十次/秒，实测可接受。若担心，可放宽到 0.5~1 秒。

报价 `tick` 事件（`_poll_ticks` 的 10Hz 部分）保持不变，不影响盘口/K 线跟随价格的手感。

### 方案 B（最小改动）：只修成交量

保留现有的合成 OHLC，只做三件事：

1. 每次 `_update_bar`（或每 0.5~1 秒）读一次 MT5 当前 K 线的 `tick_volume`，**覆盖**而不是累加；
2. 新桶时间以 MT5 当前 K 线的 `time` 为准，不用 `ts // seconds * seconds`；
3. `tick.time` 没有前进时不改成交量（休市保护）。

改动小，但保留了两套时间逻辑，容易再次跑偏；长期建议直接上方案 A。

### 附带建议

- **real_volume 开关**：若想与 MT5 的 Real Volume 对齐，可在 `rates` 里取 `real_volume`，
  有非零真实成交量时优先使用，否则回落 `tick_volume`；默认仍用 tick volume，避免改变现有语义。
- **前端**：`volume_precision` 目前是 0（`datafeed.ts:205`），对 tick volume 正确；
  若将来支持 real volume，需要按品种调整小数位。
- **回归测试**：`gateway/tests/test_worker_market_extra.py` 已随本次修复更新，覆盖：
  - 实时 K 线 OHLCV 直接取 MT5 当前 K 线；
  - 同一根 K 线重复轮询不改变成交量；
  - 休市（MT5 返回同一根）不增长；
  - 0.25s 节流与时间倒退保护；
  - MT5 无数据时保持原值。

### 验收标准

- 1 分钟 K 线收盘后，交易台与 MT5 的成交量**完全相等**；
- 休市挂机 10 分钟，最后一根 K 线成交量不变；
- 周线、月线实时 K 线的时间戳与 MT5 一致；
- 断线重连后数值不跳变（因为本来就对）。

---

## 5. 影响范围

- **受影响**：图表成交量指标、成交量图；Pine 脚本里读 `volume` 的指标（OBV、VWAP、MFI、
  成交量均线、量价类信号）；任何把 `bar.volume` 当输入的自定义指标。
- **不受影响**：下单、仓位、手数、风控、盈亏计算（这些用的是持仓/订单的 `volume`，即手数，
  与行情成交量无关）；复盘/回放读取的是已落库的历史 K 线，不经过实时合成。
- **历史 K 线**：除"当前正在走"和"刚收盘但尚未重新取历史"的几根外，其余应和 MT5 一致。
  如果连很早的历史都对不上，问题不在这条链路，优先核对：
  - 两个终端连的是不是同一个账户/服务器；
  - MT5 成交量是否切到了 Real Volume；
  - 对比的周期是否一致（图表库合成周期请以基础周期为准）。
