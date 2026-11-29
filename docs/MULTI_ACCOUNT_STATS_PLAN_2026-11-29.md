# 多账户交易统计方案

日期：2026-11-29
状态：待确认（确认后再开发）
范围：交易日志、报表、总览、分析/趋势、日历、评分，以及内容型页面的账户边界

## 1. 结论

1. **交易日志已经落盘**，不是每次从 MT5 现算。数据库表 `journal` 以 `(login, position_id)` 为主键，两个账户的数据已经共同存在同一个 SQLite 库里。
2. 现在"只能统计当前账户"的根因不是存储，而是三件事：
   - 所有查询都强制按当前 login 过滤；
   - 采集只覆盖最近 30 天，且只在该账户连接终端时进行；
   - 账户元信息（名称、服务器、币种、时区）没有留存。
3. 本方案不需要重建日志表，只需要：
   - 新增 `account_meta` 元信息表；
   - 给只读统计接口加"统计范围"参数；
   - 增加切换账户时的 90 天自动回填与手动全量回填。

## 2. 现状核实

### 2.1 数据链路

| 数据 | 来源 | 是否已落盘 | 账户维度 |
|---|---|---|---|
| 交易日志 `journal` | 后台把 MT5 成交配对成"一笔交易" | 是，SQLite | `login` |
| 报表 `journal.stats` | 读 `journal` | 是 | 当前 login |
| 交易日志页 `journal.list` | 读 `journal` | 是 | 当前 login |
| 分析 / 趋势 `review.trades` | 读 `journal` | 是 | 当前 login |
| 日历 `diary.calendar` | 读 `journal` | 是 | 当前 login |
| 过程评分 `score.get` | `journal` + 策略手册遵守率 | 是 | 当前 login |
| 执行质量 `executions.stats` | 本 App 发出的订单请求记录 | 是 | 当前 login |
| 交易 Dock 成交明细 / 回放 | 实时读 MT5 `history_deals_get` | 否 | 当前账户 |
| 笔记 / 策略 / 纪律 / 例行 / AI 复盘 | 各自数据表 | 是 | 当前 login |

同步链路（[gateway/journal.py:235](../gateway/journal.py:235)）：

1. 工作线程每 2 秒触发一次 `TradeJournal.sync`（[gateway/mt5_worker.py:301](../gateway/mt5_worker.py:301)）；
2. `history_deals_get` 只取**最近 30 天**（[gateway/journal.py:248](../gateway/journal.py:248)）；
3. 开平仓成交配对、加权价、MFE/MAE、持有时长；
4. 从 `history_orders_get` 取开仓 SL/TP，换算初始风险 risk；
5. 写入 `journal`。

### 2.2 本机实测（`%LOCALAPPDATA%\MyTrade\gateway\data\mytrade.db`）

| 登录号 | 笔数 | 时间范围 | 净盈亏 | 缺 risk | 缺 server_offset |
|---|---|---|---|---|---|
| 165363616 | 71 | 2026-10-12 ~ 11-10 | -2793.25 | 71/71 | 71/71 |
| 504084045 | 59 | 2026-11-10 ~ 11-27 | +161.78 | 18/59 | 1/59 |

结论：两个账户的数据都在库里，报表页没有入口去查另一个账户。当前 `config.json` 仍是单终端模式（没有 `accounts` 列表），这两个 login 来自同一终端换号登录。

### 2.3 关键代码位置

| 位置 | 现状 |
|---|---|
| [gateway/store.py:138](../gateway/store.py:138) | `journal` 主键 `(login, position_id)` |
| [gateway/store.py:820](../gateway/store.py:820) | `journal_list` 无条件拼 `j.login=?` |
| [gateway/store.py:1698](../gateway/store.py:1698) | `journal_between` 只接受单个 login |
| [gateway/mt5_worker.py:478](../gateway/mt5_worker.py:478) | `journal.stats` 传当前 `_login()` |
| [gateway/review.py:174](../gateway/review.py:174) | `review.trades` 按当前 login + 当前账户时区 |
| [gateway/review.py:239](../gateway/review.py:239) | 日历按当前账户 `server_offset` 统一换算 |
| [gateway/score.py:82](../gateway/score.py:82) | 评分按当前 login 取交易 |
| [src/views/Reports.tsx:95](../src/views/Reports.tsx:95) | 报表调用不带账户参数 |
| [src/views/Overview.tsx:75](../src/views/Overview.tsx:75) | 总览调用不带账户参数 |
| [src/views/Executions.tsx:57](../src/views/Executions.tsx:57) | 执行质量按当前 login |
| [gateway/worker_account.py:235](../gateway/worker_account.py:235) | 有持仓时不允许切换账户 |

## 3. 问题定义

### P0 查询范围锁死

所有只读统计都只取当前 login，没有任何"全部账户"或"指定账户"的入口。

### P1 采集窗口不完整

- 只拉 30 天：某账户超过 30 天未连接，早期交易永久缺失；
- 只在该账户连接终端时同步：非当前账户的新交易不会进库；
- `history_orders_get` 同样只取 30 天，老交易的 risk 补不回来；
- MFE/MAE 依赖同步时的 M1 K 线，太老的历史可能已取不到。

### P2 账户元信息缺失

- `journal` 行只有 login，没有名称、服务器、币种；
- 单终端模式连账户列表都没有；
- 账户被删除或改名后，历史只能显示数字 login。

### P3 跨账户口径缺口

| 口径 | 风险 |
|---|---|
| 币种 | 不同账户入金货币可能不同，净盈亏不能直接相加 |
| 时区 | 老数据 `server_offset` 为 NULL，会按当前账户时区错分日期/时段 |
| R 倍数 | 缺 risk 的交易无法在别的账户连接时补算 |
| MFE/MAE | 补录旧交易时可能没有 M1 历史 |
| 余额/权益 | 只有当前连接账户是实时的，其他账户只能是"最近一次记录" |

## 4. 目标与非目标

### 目标

1. 任意统计页面可以查看：当前账户 / 全部账户 / 自定义账户组合。
2. 交易日志列表增加账户列，可按账户筛选。
3. 每个账户的历史尽量完整：保留 30 天滚动同步，切换账户时自动回填 90 天，并提供手动全量回填。
4. 账户元信息持久化，删除账户后历史仍可读。
5. 多币种时给出正确的分组口径，不伪造一个"总盈亏"。

### 非目标

1. 不做后台轮流登录所有账户自动采集。切换账户会断开当前连接，并影响持仓管理、告警、自动保本。
2. 不跨账户合并账户私有内容：日记笔记、策略手册、纪律设置、例行清单、AI 复盘记录仍归属单个账户。
3. 不做汇率换算。多币种只分组展示，不折合成一种货币。
4. 不修改 MT5 历史，不删除已有 journal 数据。

## 5. 总体设计

### 5.1 统计范围契约

所有只读统计 RPC 增加可选参数：

```json
{
  "scope": { "mode": "current" }
}
```

```json
{
  "scope": { "mode": "all" }
}
```

```json
{
  "scope": { "mode": "logins", "logins": [165363616, 504084045] }
}
```

- 缺省或 `mode=current`：保持现有行为，只查当前 login。
- `mode=all`：查 `account_meta` 里所有已知 login（含已从配置删除但库里有历史的账户）。
- `mode=logins`：只查勾选的 login，后端做并集校验。
- 响应回显解析后的 `scope`、账户列表和每个账户的币种/时区，前端据此决定分组方式。

### 5.2 `account_meta` 表

```sql
CREATE TABLE IF NOT EXISTS account_meta (
    login INTEGER PRIMARY KEY,
    label TEXT NOT NULL,
    server TEXT,
    company TEXT,
    currency TEXT,
    account_id TEXT,              -- config.json 里的账户 id，便于关联
    last_server_offset INTEGER,   -- 该账户最近一次已知的服务器时区差
    last_balance REAL,            -- 最近一次连接时的余额快照
    last_equity REAL,
    first_trade_at INTEGER,
    last_trade_at INTEGER,
    last_sync_at INTEGER,
    removed_at INTEGER,           -- 从配置删除的时间；历史仍保留
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
```

写入时机：

1. 数据库迁移时，从 `SELECT DISTINCT login FROM journal` 回填，label 用 `登录号 <login>`。
2. 每次连接成功、`account_info` 变化时，用实时值 upsert（label 取账户配置名；单终端模式用 `登录号 <login>`）。
3. 账户新增/改名时同步 label；删除时只写 `removed_at`，不删行。
4. 每次 journal 同步后更新 `last_sync_at`、`first_trade_at`、`last_trade_at`。

不存 MT5 账户持有人姓名，只存券商 company、服务器和币种。

### 5.3 Store 查询改造

`journal_list` / `journal_between` / `journal_export` / `execution_stats` 等改为接受 `logins: list[int]`：

```python
where = " AND ".join(["j.login IN (%s)" % marks, "j.close_time >= ?", *clauses])
```

- 保留原 `login: int` 参数作为兼容入口，内部转成单元素列表。
- 空列表直接返回空结果，不退化成"全部"。
- 已有索引 `idx_journal_login(login, close_time)` 可支持 IN 查询，不需要新增索引。

### 5.4 时间口径

- 窗口起点按**每个账户自己的时区**分别计算：`账户本地日切 + 账户 server_offset`；
- 分桶（时段/日历）按**行上的 `server_offset`** 换算；
- 回退顺序：行 `server_offset` → `account_meta.last_server_offset` → 该账户所有行都不参与时段分桶，归入"时区未知"，不用当前账户的时区硬套；
- 时区未知的行仍计入总笔数、胜率、净盈亏（金额不受时区影响），只是不进入时段/日历分桶。

### 5.5 币种口径

新增 `account_meta.currency` 后，按币种分组：

| 指标 | 多币种时是否可合并 |
|---|---|
| 交易笔数 / 胜/负笔数 / 胜率 | 可合并 |
| 平均 R / 累计 R / R 回撤 / 1R 到达率 | 可合并（R 已按风险归一化） |
| 平均持仓时长 | 可合并 |
| 净盈亏 / 毛利 / 毛损 / 盈亏比 / 期望值 / 最佳最差单笔 / 金额回撤 | **按币种分开**，不跨币种相加 |
| 盈亏曲线 | 同币种一条；多币种时按币种分别绘制 |
| 分组表（品种/标签/时长）的金额列 | 多币种时增加"币种"维度 |

- 所有账户币种相同：完全合并，界面不提示。
- 出现多币种：顶部显示"按币种分组统计"，金额卡片按币种分列；R 与胜率仍显示合并值。
- 币种未知的账户（从未在功能上线后连接过）：归入"币种未知"组，不参与任何金额合计。

### 5.6 余额 / 权益

`account_meta` 只保存最近一次连接时的余额快照，可能过期：

- 当前账户：实时值照旧；
- 其他账户：显示"最近记录（时间）"，不参与合并；
- 全部账户视图不提供"总余额/总权益"。

### 5.7 R 与 MFE 的覆盖说明

- 跨账户统计只使用**已落库**的 risk；不会为了补 risk 去连接其他账户终端；
- 报表在 R 区块标注覆盖率（现有 `r.coverage` 已具备），并在"全部账户"时提示哪些账户缺 risk；
- 账户重新连接时，自动回填会顺带补最近 90 天的 risk；更早的只能通过手动全量回填。

### 5.8 写操作与账户边界

| 操作 | 规则 |
|---|---|
| 给交易打标签 / 上传截图 | 按行上的 `(login, position_id)` 写回，允许在"全部账户"列表里操作 |
| 打开交易详情 | 允许；图表/回放需要该账户的实时行情，非当前账户时禁用并提示"切到该账户后查看" |
| 笔记 / 策略 / 纪律勾选 / 例行 / AI 复盘 | 必须指定具体账户；"全部账户"时提示先选择账户 |
| 导出 CSV | 支持全部账户，新增账户名称与币种两列 |

## 6. 采集与回填

### 6.1 保留现有滚动同步

当前账户每 2 秒同步最近 30 天，保持不变。

### 6.2 切换账户时自动回填 90 天

- 账户连接成功后，若 `last_sync_at` 距今超过 6 小时，触发一次 90 天窗口的 `sync`；
- 6 小时内重复切换只做常规 30 天同步，避免反复扫描；
- 仍在工作线程内执行，但拆成小批：按 `position_id` 分页，每轮最多处理 N 笔（建议 50）；
- MFE/MAE 只对最近 30 天内的交易计算，30–90 天只补成交配对与 risk，避免几百次 M1 请求卡住工作线程；
- 完成后更新 `last_sync_at` 并写审计 `journal.backfill`。

### 6.3 手动全量回填

入口：设置 → MT5 账户 → 每个账户旁的"同步历史"。

- 从当前时间向前，按 90 天一段倒序回填；
- 游标持久化在 `state`（按 login 隔离）：`journal.backfill = {from, to, done, written}`；
- 每个工作线程 tick 处理一段，避免阻塞下单与风控；健康信息里显示"回填中"；
- 通过事件 `journalBackfill` 推送进度 `{login, from, to, written, done}`；
- 可暂停/继续；重新连接后从游标继续；
- 老于 MFE 计算上限（默认 180 天，可配置）的交易不计算 MFE/MAE。

### 6.4 已知限制

- MT5 终端可能尚未下载完整历史，`history_deals_get` 首次只返回部分；需要该账户在终端里先加载历史；
- 券商服务器若已清理历史，任何方案都补不回来；
- 全量回填会持续占用工作线程片段，建议在非交易时段执行，界面明确提示。

## 7. API 变更

### 7.1 只读接口加 `scope`

| RPC | 变更 |
|---|---|
| `journal.list` | 支持 scope；返回行已含 login |
| `journal.stats` | 支持 scope；响应增加 `accounts[]`、`currencyGroups[]` |
| `executions.stats` | 支持 scope |
| `review.trades` | 支持 scope；逐行按自身 offset 换算日期 |
| `diary.calendar` | 支持 scope；逐行按自身 offset 归日 |
| `score.get` | 支持 scope；遵守率按账户分别计算后按已评估规则数加权 |
| `data.export`（journal） | 支持 scope；CSV 增加账户名称、币种 |

### 7.2 新增接口

| RPC | 作用 |
|---|---|
| `accounts.known` | 返回 `account_meta` 列表（label、server、currency、笔数、最近交易时间、是否已从配置删除） |
| `journal.backfill.start` | 开始/继续某账户全量回填 |
| `journal.backfill.status` | 查询进度 |
| `journal.backfill.cancel` | 取消当前回填 |

### 7.3 事件

| 事件 | 载荷 |
|---|---|
| `journalBackfill` | `{login, from, to, written, done, error?}` |

## 8. 前端设计

### 8.1 统计范围状态

- 全局状态 `statsScope`，取值 `current | all | logins[]`；
- 默认 `current`，持久化在 localStorage；
- 切换账户（顶栏切换实盘账户）不自动改变统计范围；
- 统计范围变化时，相关页面重新请求数据；各页 effect 目前依赖 `activeLogin`，改为依赖 `statsScopeKey`。

### 8.2 入口位置

- 选择器组件放在**报表页顶部**，交易日志页顶部复用同一个组件；
- 其他统计页面（总览/分析/趋势/日历/评分）顶部显示只读标记："统计范围：全部账户"，点击跳转到报表页修改；
- 选择器形态：`当前账户 | 全部账户 | 自定义…`，自定义展开账户多选，显示每个账户的币种与最近交易时间。

### 8.3 页面逐页行为

| 页面 | 全部账户时 | 限制 |
|---|---|---|
| 总览 | 30 天统计与最近交易合并；持仓/挂单/风控仍为当前账户 | 余额/权益不合并 |
| 报表 | 汇总、曲线、分组、执行质量全部支持 | 多币种按币种分组；金额不跨币种 |
| 交易日志 | 列表合并，新增账户列与账户筛选 | 图表/回放仅当前账户 |
| 分析 / 趋势 | 合并交易集合，筛选与分组可用 | 时段需逐行时区 |
| 日历 | 每日盈亏合并（同币种）；多币种按币种切换 | 日笔记仍按账户，需选择账户查看 |
| 评分 | 交易类分量跨账户；遵守率按账户加权 | 策略手册仍按账户 |
| 纪律 | 只读汇总可跨账户；勾选/编辑需选账户 | 门禁记录按 (login, client_id) |
| AI 复盘 | **一期仍按当前账户** | 上下文含笔记/策略，暂不跨账户 |
| 错过机会 | 二期再评估 | 数据按 login 观测 |

> "全部页面"的边界：所有**只读统计**支持跨账户；账户私有内容（笔记、策略、纪律设置、例行、AI 复盘记录）不合并。若希望 AI 复盘也跨账户，需要单独定义上下文与计费，列为 P3 可选项。

### 8.4 展示细节

- 交易日志行增加账户徽标（label 或"登录号 xxxx"），删除的账户标"已移除"；
- 空状态区分"该账户没有交易"与"该账户尚未同步过历史"；
- 多币种汇总卡片按币种分组，标题写"按币种分开统计"；
- R 覆盖率旁边显示"缺 risk：账户 A 71 笔"之类的提示，可点击跳账户同步页。

## 9. 迁移与兼容

1. 启动时创建 `account_meta`，从 `journal` 的 distinct login 回填；
2. 旧的 `journal` 行不改写，`server_offset` 为 NULL 的行按 5.4 的回退规则处理；
3. 单终端模式（config 无 `accounts`）继续可用：label 为"登录号 <login>"，账户管理页只显示一个"当前终端"；
4. 账户删除只标记 `removed_at`，历史统计仍包含它，选择器里显示"已移除"；
5. 数据库备份/导出自动包含新表，无需额外处理；
6. 如果用户从不重新连接某账户，该账户的币种/时区保持未知，报表按"未知"组展示，不猜。

## 10. 实施计划

### P0 基础（约 1–2 人日）

- `account_meta` 建表、迁移与回填；
- 连接时 upsert、账户增删改同步；
- `accounts.known`；
- Store 查询支持 login 列表；
- scope 解析与回显。

### P1 报表与日志（约 2–3 人日）

- 报表页范围选择器与全局状态；
- `journal.stats` / `journal.list` / `executions.stats` 跨账户；
- 币种分组与 R 覆盖率提示；
- 交易日志账户列、账户筛选；
- CSV 导出增加账户与币种列；
- 总览页跟随 scope（余额/持仓保持当前账户）。

### P2 其余统计页与回填（约 3–4 人日）

- `review.trades` / `diary.calendar` / `score.get` 跨账户与逐行时区；
- 切换账户自动回填 90 天；
- 手动全量回填、进度事件、续跑；
- 分析/趋势/日历/评分页的范围标记。

### P3 可选（约 2–3 人日）

- 纪律页跨账户只读汇总；
- 错过机会跨账户；
- AI 复盘跨账户上下文（需单独评审）。

## 11. 验收标准

1. 两个账户时，"全部账户"报表笔数等于各账户之和（实测应为 130 笔）；
2. 切换实盘账户不改变"全部账户"的统计结果，只改变默认 `current` 视图；
3. 单账户/默认 scope 下的数字与改造前完全一致；
4. 多币种时金额按币种分组，R/胜率可合并，界面上没有跨币种总额；
5. `server_offset` 为 NULL 的行不出现在时段/日历分桶里，也不被算到当前账户时区；
6. 非当前账户的日志可读、可打标签；图表/回放给出明确提示；
7. 手动全量回填可暂停/续跑，进度可见，不阻塞下单与风控；
8. 数据库迁移可在旧库上重复执行，结果幂等。

## 12. 测试计划

### 后端 pytest

- `test_store_scope.py`：IN 查询、空列表、单 login 兼容；
- `test_account_meta.py`：迁移回填、upsert、删除标记；
- `test_journal_backfill.py`：分页、游标、幂等、MFE 上限；
- `test_stats_multi.py`：多币种分组、R 合并、时区回退；
- `test_review_calendar_multi.py`：逐行 offset 归日；
- `test_score_multi.py`：遵守率加权。

### 前端 vitest

- 范围选择器：默认 current、切换触发重新请求、localStorage 记忆；
- 报表：多币种分组渲染、无跨币种合计；
- 交易日志：账户列、账户筛选、非当前账户回放禁用提示；
- 总览：scope=all 时余额卡片仍标"当前账户"。

## 13. 已确认（2026-11-29）

1. **页面边界 = 1A**：所有只读统计支持跨账户；笔记、策略、纪律设置、例行、AI 复盘仍按账户隔离。AI 复盘一期固定当前账户。
2. **默认范围 = 2A**：默认"当前账户"，手动切换后记住；切换实盘账户不改变统计范围。
3. **已删除账户 = 3A**：仍出现在选择器，标注"已移除"，历史可查、可打标签；删除账户不删除历史。
4. **自动回填 = 4B**：常规 30 天同步始终执行；距 `last_sync_at` 超过 6 小时才额外回填 90 天，6 小时内重复切换不重复扫描。
5. **MFE 上限 = 5A**：手动全量回填只对最近 180 天计算 MFE/MAE（可配置），更早的留空并在回填报告中注明数量。
