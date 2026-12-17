export type ConnState = 'connecting' | 'open' | 'closed';
export type Side = 'buy' | 'sell';
export type OrderType = 'market' | 'limit' | 'stop';
export type TradeMode = 'readonly' | 'demo' | 'live';

export interface SymbolInfo {
  name: string;
  description: string;
  digits: number;
  point: number;
  tickSize: number;
  tickValue: number;
  contractSize: number;
  minVolume: number;
  maxVolume: number;
  volumeStep: number;
  stopsLevelPoints: number;
  freezeLevelPoints: number;
  spreadPoints: number;
  tradeMode: number;
  fillingMode: number;
  visible: boolean;
  currency: string;
  marginMode: 'hedging' | 'netting';
}

export interface Quote {
  symbol: string;
  bid: number;
  ask: number;
  time: number;
  timeMs: number;
  /** 券商服务器时间与 UTC 的差（秒） */
  serverOffset?: number;
}

export interface Bar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/** 网关配置文件里配置的一个 MT5 终端账户 */
export interface AccountOption {
  id: string;
  label: string;
  login: number;
  server: string;
  terminalPath?: string;
  active: boolean;
  connected: boolean;
  /** 本机已用 Windows DPAPI 保存密码，可在启动/切换时自动登录 */
  hasPassword?: boolean;
  /** 是否来自 config.json 的 accounts；false 表示单终端回退账户 */
  configured?: boolean;
  /** 账户级风控覆盖；未出现的字段跟随全局默认 */
  risk?: Partial<RiskLimits>;
  /** 账户级门禁覆盖；未出现的字段跟随全局默认 */
  discipline?: Partial<AccountDiscipline>;
}

export interface Account {
  login: number;
  server: string;
  company: string;
  name: string;
  currency: string;
  leverage: number;
  balance: number;
  equity: number;
  margin: number;
  freeMargin: number;
  marginLevel: number | null;
  /** 追缴保证金比例（%），强平价估算用 */
  marginSoCall?: number;
  /** 强平比例（%），强平价估算用 */
  marginSoSo?: number;
  marginMode: 'hedging' | 'netting';
  tradeAllowed: boolean;
  accountType: 'demo' | 'contest' | 'real' | 'unknown';
}

/** 移动止损计划（网关每 0.4 秒执行一次） */
export interface TrailingPlan {
  distancePoints: number;
  stepPoints: number;
  activatedAt: number;
}

/** 分批止盈的一档：价格触及时平掉开仓手数的百分比（旧计划按当时剩余仓位） */
export interface PositionPlanStep {
  /** 稳定 id，拖拽/删除按它定位 */
  id: string;
  /** 触发价（服务端已按 tick 对齐） */
  price: number;
  /** 占开仓手数的百分比（1–99）；旧计划占当时剩余仓位 */
  closePercent: number | null;
  /** 平仓后把止损移到开仓价 */
  moveBreakeven: boolean;
  done: boolean;
  /** 仓位小到拆不开时置 true，不再重试 */
  skipped: boolean;
  /** 派生显示：相对初始风险的倍数；没有止损时为 null */
  atR: number | null;
}

/** 持仓上的分批止盈计划；由网关执行，App 关闭时不会运行 */
export interface PositionPlan {
  entry: number;
  /** 1R 的价格距离（|入场 - 初始止损|）；0 表示没有止损基准 */
  risk: number;
  side: Side;
  /** 建计划时的开仓手数；旧计划没有记录时为 null */
  initialVolume?: number | null;
  /**
   * initial = 每档比例占开仓手数（新计划）；
   * remaining = 旧口径，占当时剩余仓位。
   */
  volumeBase?: 'initial' | 'remaining';
  steps: PositionPlanStep[];
  templateId?: string | null;
  templateName?: string | null;
  source: 'template' | 'manual';
  /** 移保本时的偏移点数：补偿手续费/隔夜利息/滑点，0 表示按开仓价 */
  breakevenOffsetPoints?: number;
}

export interface Position {
  ticket: number;
  identifier: number;
  symbol: string;
  side: Side;
  volume: number;
  openPrice: number;
  sl: number | null;
  tp: number | null;
  profit: number;
  /** 打到止损时的盈亏（账户货币，负数） */
  slProfit?: number | null;
  /** 打到止盈时的盈亏（账户货币，正数） */
  tpProfit?: number | null;
  swap: number;
  commission: number;
  magic: number;
  comment: string;
  openTime: number;
  /** 当前仓位被强平的估算价（只有杠杆/仓位足够大时才给得出） */
  stopOutPrice?: number | null;
  /** 已启用的移动止损计划 */
  trailing?: TrailingPlan | null;
  /** 分批止盈计划；没有计划时为 null */
  plan?: PositionPlan | null;
}

export interface Order {
  ticket: number;
  symbol: string;
  type: OrderType;
  side: Side;
  volume: number;
  initialVolume: number;
  filledVolume: number;
  price: number;
  sl: number | null;
  tp: number | null;
  state: string;
  comment: string;
  magic: number;
  createdAt: number;
  expiration: number | null;
}

/** 批量撤单/全清里单笔的结果；error 为空表示成功 */
export interface BulkActionItem {
  ticket: number;
  error?: string;
  volume?: number;
}

export interface CancelAllResult {
  results: BulkActionItem[];
  /** 操作后仍存在的挂单数量（逐笔失败时会大于 0） */
  remaining: number;
}

export interface FlattenResult {
  cancelled: BulkActionItem[];
  closed: BulkActionItem[];
  /** 操作后券商侧剩余数量，用于提示“还有没清掉的” */
  remaining: { positions: number; orders: number };
}

/** 当日亏损上限的计算方式：账户日初余额百分比或固定金额（账户货币） */
export type DailyLossMode = 'percent' | 'amount';

/** 可按账户覆盖的风控字段；账户覆盖会盖在全局默认之上 */
export interface RiskLimits {
  max_lot: number;
  max_risk_pct: number;
  /** 大亏后仓位降档系数：降档期单笔上限乘以该系数；1 = 关闭 */
  size_cut_factor: number;
  /** 大亏后降档持续服务器日数；0 = 关闭 */
  size_cut_days: number;
  max_spread_points: number;
  max_positions: number;
  /** 当日亏损上限计算方式；percent = 按日初余额百分比，amount = 固定金额 */
  daily_loss_mode: DailyLossMode;
  /** 当日亏损（已实现 + 浮动）上限，占起始余额的百分比；0 = 不限制 */
  daily_loss_pct: number;
  /** 当日亏损上限固定金额（账户货币）；daily_loss_mode = amount 时生效，0 = 不限制 */
  daily_loss_amount: number;
  /** 当日亏损达到日亏上限的该百分比时自动全平并停机到次日；0 = 关闭自动全平 */
  daily_flatten_pct: number;
  /** 当日最多开仓次数；0 = 不限制 */
  max_trades_per_day: number;
  /** 连续亏损达到该次数后进入冷却；0 = 不启用 */
  max_consecutive_losses: number;
  cooldown_minutes: number;
  /** 单笔亏损小于该金额（账户货币）视为保本，不计入连亏也不清零；0 = 关闭 */
  ignore_loss_under: number;
}

export interface GatewayConfig extends RiskLimits {
  trade_mode: TradeMode;
  allow_live: boolean;
  deviation_points: number;
  trailing_step_points: number;
  magic: number;
  /** 开仓纪律门禁：off 关闭 / confirm 二次确认 / block 未完成则拒绝 */
  discipline_mode: DisciplineMode;
  /** 默认清单（playbook id），空串表示未配置 */
  discipline_playbook: string;
  /** 强行跳过清单时是否必须填写理由 */
  discipline_require_reason: boolean;
  /** 已配置的第三方推送通道名（不含密钥） */
  alert_channel_names?: string[];
}

/** 设置页的推送通道管理：字段定义由网关下发，密钥值永远不回传 */
export type AlertChannelFieldKind =
  | 'text'
  | 'password'
  | 'number'
  | 'select'
  | 'bool'
  | 'list'
  | 'headers';

export interface AlertChannelField {
  key: string;
  label: string;
  kind: AlertChannelFieldKind;
  required?: boolean;
  secret?: boolean;
  placeholder?: string;
  hint?: string;
  min?: number;
  max?: number;
  maxLength?: number;
  default?: unknown;
  options?: { value: string; label: string }[];
}

export interface AlertChannelTypeSpec {
  label: string;
  fields: AlertChannelField[];
}

export interface AlertChannelPublic {
  id: string;
  type: string;
  typeLabel: string;
  name: string;
  /** 非密钥字段值；密钥字段只出现在 secretKeys 里 */
  fields: Record<string, unknown>;
  secretKeys: string[];
}

export interface AlertChannelsResponse {
  channels: AlertChannelPublic[];
  schema: Record<string, AlertChannelTypeSpec>;
}

export interface AlertChannelSaveResponse {
  channels: AlertChannelPublic[];
  saved: { id: string; type: string; name: string };
}

export interface AlertChannelTestEvent {
  id: string;
  requestId?: string;
  label: string;
  type: string;
  ok: boolean;
  error?: string;
}

export type DisciplineMode = 'off' | 'confirm' | 'block';

/** 账户级门禁覆盖：只写要覆盖的键，其余跟随全局 */
export interface AccountDiscipline {
  mode: DisciplineMode;
  playbook: string;
  require_reason: boolean;
}
export type DisciplineGateState =
  | 'pending'
  | 'passed'
  | 'overridden'
  | 'blocked'
  | 'skipped';

/** 开仓清单里的一条规则：evaluated=false 表示还没勾选 */
export interface DisciplineRule {
  rule: string;
  followed: boolean | null;
  evaluated: boolean;
}

export interface DisciplineGate {
  clientId: string;
  playbookId: string | null;
  mode: DisciplineMode;
  state: DisciplineGateState;
  reason: string | null;
  positionId: number | null;
  createdAt: number;
  updatedAt: number;
  rules: DisciplineRule[];
  missing: string[];
  violated: string[];
}

/** 复盘抽屉里的「开仓时清单」：rules 是开单时的快照，之后改清单不影响 */
export interface PreTradeGateView {
  clientId: string;
  playbookId: string | null;
  playbookName: string | null;
  mode: DisciplineMode;
  state: DisciplineGateState;
  reason: string | null;
  createdAt: number;
  rules: DisciplineRule[];
  missing: string[];
  violated: string[];
}

/** order.place 里附带的门禁信息；confirmed 只表示接受风险，不表示清单已完成 */
export interface DisciplinePayload {
  clientOrderId: string;
  playbookId?: string;
  confirmed: boolean;
  reason?: string;
}

/** 当日风控状态（网关按服务器时间计算） */
export interface RiskStatus {
  dayStartBalance: number;
  dayPnl: number;
  dailyLoss: number;
  dailyLossLimit: number;
  /** 当日亏损熔断线金额（日亏上限 × 熔断比例）；0 = 未启用 */
  dailyFlattenLimit?: number;
  /** 当日是否已触发熔断自动停机（次日自动解除） */
  dailyHalt?: boolean;
  /** 当日是否曾出现亏损；即使浮亏回到 0，也锁定风控放宽到次日 */
  dayHadLoss?: boolean;
  /** 是否处于大亏后的仓位降档期 */
  sizeCutActive?: boolean;
  /** 是否已触发降档但尚未到生效服务器日 */
  sizeCutPending?: boolean;
  /** 降档系数；未降档时为 1 */
  sizeCutFactor?: number;
  /** 降档开始服务器日（Unix 秒） */
  sizeCutStart?: number;
  /** 降档到期服务器日（Unix 秒，该日起恢复） */
  sizeCutUntil?: number;
  /** 触发降档的原因：daily_loss / daily_flatten */
  sizeCutReason?: string;
  /** 当前实际生效的单笔手数上限 */
  effectiveMaxLot?: number;
  /** 当前实际生效的单笔风险上限（净值百分比） */
  effectiveMaxRiskPct?: number;
  /** 未设置止损的持仓数量；> 0 时禁止开新仓 */
  nakedPositions?: number;
  /** 未设置止损的挂单数量；> 0 时禁止开新仓 */
  nakedOrders?: number;
  /** 今日还能亏多少 */
  remaining: number;
  tradesToday: number;
  maxTrades: number;
  consecutiveLosses: number;
  maxConsecutiveLosses: number;
  cooldownUntil: number;
  cooldownRemainingSec: number;
  halted: boolean;
  haltReason: string;
  canTrade: boolean;
  blockReason: string;
  /** 拦截分类：halted / data_unavailable / daily_loss / naked_stop / cooldown / max_trades */
  blockCode?: string;
}

export interface BreakevenResult {
  ticket: number;
  sl: number;
  changed: boolean;
  /** 没有移动止损的原因：未回本 / 已回本但离现价太近放不下止损 */
  reason?: 'not_in_profit' | 'too_close';
  /** 未移动时的当时现价，便于界面说明 */
  price?: number;
  retcode: number;
  comment: string;
}

export interface GatewayTerminal {
  company: string;
  name: string;
  build: number;
  path: string;
  connected: boolean;
  tradeAllowed: boolean;
  dllsAllowed: boolean;
}

export interface GatewayHealth {
  connected: boolean;
  terminal: GatewayTerminal | null;
  account: Account | null;
  /** 配置里的多账户列表 */
  accounts?: AccountOption[];
  activeAccountId?: string;
  /** 当前账户真正生效的风控（全局默认 + 账户覆盖） */
  limits?: RiskLimits;
  /** 当前账户自己保存的覆盖项 */
  accountRisk?: Partial<RiskLimits>;
  tradeMode: TradeMode;
  config: GatewayConfig;
  /** 最近一次算出的当日风控状态 */
  risk?: RiskStatus | null;
  lastError: { code: number | string; message: string } | null;
  serverTime: number;
  /** 券商服务器时间与 UTC 的差（秒），用于图表时区 */
  serverOffset: number;
  version: string;
  /** 启动时的 SQLite 完整性自检结果；ok 为 null 表示还没跑完 */
  database?: {
    ok: boolean | null;
    messages: string[];
    checkedAt: number;
  };
  /** 网关运行观测：队列深度、慢命令、当前正在执行的命令 */
  runtime?: {
    queueDepth: number;
    commands: number;
    lastCommand: { method: string; ms: number; at: number } | null;
    slowestCommandMs: number;
    busy: { method: string | null; seconds: number } | null;
    pendingReconcile: boolean;
    lastIterationMs: number;
  };
}

/** account.switch 的返回值 */
export interface SwitchAccountResult {
  activeId: string;
  account: Account | null;
  accounts: AccountOption[];
  health: GatewayHealth;
}

/** accounts.create / accounts.update / accounts.delete 的返回值 */
export interface AccountMutationResult {
  activeId: string;
  accounts: AccountOption[];
  health: GatewayHealth;
}

export interface TradePreview {
  symbol: string;
  side: Side;
  type: OrderType;
  volume: number;
  price: number;
  sl: number | null;
  tp: number | null;
  margin: number;
  freeMargin: number;
  riskAmount: number | null;
  rewardAmount: number | null;
  riskPct: number | null;
  rr: number | null;
  spreadPoints: number;
  stopsLevelPoints: number;
  digits: number;
  warnings: string[];
}

export interface DraftOrder {
  active: boolean;
  /** 草稿所属品种；多图时只在实际品种的格子里画线 */
  symbol: string;
  side: Side;
  type: OrderType;
  price: number;
  sl: number | null;
  tp: number | null;
  volume: number;
}

/** 模板阶段：浮盈到某个 R 时执行一次动作（分批止盈 / 移保本） */
export interface TemplateStep {
  /** 触发倍数：入场到止损的距离记作 1R */
  atR: number;
  /** 平掉当前剩余仓位的百分比（1–99）；null = 本阶段不平仓，只动止损 */
  closePercent: number | null;
  /** 平仓后把止损移到开仓价 */
  moveBreakeven: boolean;
}

/** 一键下单模板：风险口径、最终止盈、分批止盈阶段 */
export interface TradeTemplate {
  id: string;
  name: string;
  /** 单笔风险口径：percent = 账户净值百分比；amount = 固定亏损金额 */
  riskMode: 'percent' | 'amount';
  /** 单笔风险占账户净值的百分比（riskMode = percent 时生效） */
  riskPercent: number;
  /** 单笔固定亏损金额，按账户货币计（riskMode = amount 时生效） */
  riskAmount: number;
  /** 最终止盈放在入场价外的 R 倍数；0 = 模板不自动设止盈 */
  rewardR: number;
  /** 按 atR 升序执行；空数组 = 成交后不管理 */
  steps: TemplateStep[];
  /** 下单默认启用：新开草稿时自动套用；同时最多一个模板为 true */
  autoApply: boolean;
}

/** 按风险算手数的设置 */
export interface RiskSettings {
  /** amount = 固定亏损金额，percent = 账户净值百分比 */
  mode: 'amount' | 'percent';
  value: number;
  /** 打开后，拖动止损会自动重算手数 */
  auto: boolean;
}

export interface TradeSizing {
  symbol: string;
  side: Side;
  type: OrderType;
  price: number;
  sl: number | null;
  tp: number | null;
  digits: number;
  step: number;
  volume: number;
  targetRisk: number;
  riskPerLot: number;
  riskAmount: number | null;
  rewardAmount: number | null;
  riskPct: number | null;
  rr: number | null;
  balance: number;
  equity: number;
  capped: string[];
  warnings: string[];
}

export interface ToastAction {
  label: string;
  run: () => void;
}

export interface Toast {
  id: number;
  kind: 'info' | 'error' | 'success' | 'warning';
  text: string;
  /** 可撤销提示：点击后执行，提示随即消失 */
  action?: ToastAction | null;
}

/** 一笔交易的逐笔成交：side = in 入场 / out 出场 */
export interface JournalFill {
  side: 'in' | 'out';
  /** 成交时间，券商服务器时钟的 epoch 秒 */
  time: number;
  price: number;
  volume: number;
}

/** 统计范围：当前账户 / 全部已知账户 / 自定义账户列表 */
export interface StatsScope {
  mode: 'current' | 'all' | 'logins';
  logins: number[];
}

/** 跨账户统计响应里回显的解析结果 */
export interface StatsScopeEcho {
  mode: string;
  logins: number[];
  currentLogin: number;
}

/** account_meta 里的账户，供统计范围选择器使用 */
export interface KnownAccount {
  login: number;
  label: string;
  server?: string | null;
  company?: string | null;
  currency?: string | null;
  account_id?: string | null;
  last_server_offset?: number | null;
  last_balance?: number | null;
  last_equity?: number | null;
  first_trade_at?: number | null;
  last_trade_at?: number | null;
  last_sync_at?: number | null;
  removed_at?: number | null;
  trades?: number;
  first_close_time?: number | null;
  last_close_time?: number | null;
}

export interface KnownAccountsResponse {
  currentLogin: number;
  accounts: KnownAccount[];
  modes: string[];
}

/** 手动全量回填的进度；from 是最老目标日，to 是当前游标 */
export interface JournalBackfillProgress {
  login: number;
  from: string | null;
  to: string | null;
  written: number;
  done: boolean;
  cancelled: boolean;
  running: boolean;
  startedAt?: number;
  updatedAt?: number;
  error?: string | null;
}

export interface JournalRecord {
  /** 该交易所属的 MT5 账户号 */
  login: number;
  position_id: number;
  symbol: string;
  side: Side;
  volume: number;
  entry_price: number;
  exit_price: number;
  profit: number;
  swap: number;
  commission: number;
  open_time: number;
  close_time: number;
  duration_sec: number;
  /** 持仓期间最大浮盈（账户货币） */
  mfe: number | null;
  /** 持仓期间最大浮亏（账户货币） */
  mae: number | null;
  tag: string | null;
  closed_by: 'sl' | 'tp' | 'stop_out' | 'manual' | string | null;
  /** 开仓订单上的止损价，没有就为空 */
  sl: number | null;
  /** 开仓订单上的止盈价，没有就为空 */
  tp: number | null;
  /** 初始风险（账户货币），用于把盈亏折成 R */
  risk: number | null;
  risk_source: string | null;
  /** 同步这笔交易时的服务器时区差（服务器时间 - UTC，秒）；老记录可能为空 */
  server_offset?: number | null;
  /** 逐笔入场/出场成交；老记录或未回填时为空 */
  fills?: JournalFill[] | null;
  /** 复盘标记时间；未复盘为空 */
  reviewed_at?: number | null;
  has_shot: number;
  recorded_at: number;
  /** 跨账户列表由后端补齐的账户名 / 币种 / 是否已从配置删除 */
  account_label?: string | null;
  account_currency?: string | null;
  account_removed?: boolean;
}

/** 交易日志的统一筛选；列表与统计共用，保证两处行集合一致 */
export interface JournalFilter {
  symbol?: string;
  tag?: string;
  result?: 'win' | 'loss';
  /** 0 = 待复盘，1 = 已复盘 */
  reviewed?: 0 | 1;
  /** 只看某个登录号的交易；跨账户列表按账户筛选 */
  account?: number;
}

export interface JournalBreakdown {
  key: string;
  trades: number;
  wins: number;
  pnl: number;
  winRate: number;
  /** 多币种分组时的币种；单币种为空 */
  currency?: string | null;
  /** 每笔平均盈亏 */
  expectancy?: number;
  /** 按初始风险折算的平均 R；没有带止损的交易时为空 */
  avgR?: number | null;
}

export interface JournalRStats {
  /** 能折算 R 的交易数（下单时带止损） */
  trades: number;
  /** 占区间全部交易的比例 */
  coverage: number | null;
  avgR: number | null;
  totalR: number;
  bestR: number | null;
  worstR: number | null;
  maxDrawdownR: number;
  /** 最高浮盈达到 1R 的交易占比 */
  hit1R: number | null;
  /** 风险来源计数：成交订单止损 / 持仓期记录 / 下单意图 */
  sources?: {
    journal: number;
    order: number;
    position: number;
    intent: number;
  };
}

export interface JournalTemplateStats {
  planned: number;
  reached1R: number;
  breakeven: number;
  held: number;
  breakevenRate: number | null;
  heldRate: number | null;
  avgR: number | null;
}

export interface JournalExecutionSide {
  trades: number;
  avgSlippage: number | null;
  avgSpread: number | null;
}

export interface JournalExecutionCross {
  matched: number;
  wins: JournalExecutionSide;
  losses: JournalExecutionSide;
}

export interface JournalSummary {
  trades: number;
  /** 区间内超过 5000 笔时只统计最近 5000 笔 */
  truncated?: boolean;
  wins: number;
  losses: number;
  winRate: number | null;
  /** 多币种时金额字段为空：金额不跨币种相加，见 currencyGroups */
  netPnl: number | null;
  grossProfit: number | null;
  grossLoss: number | null;
  profitFactor: number | null;
  expectancy: number | null;
  avgWin: number | null;
  avgLoss: number | null;
  avgDurationSec: number;
  maxDrawdown: number | null;
  bestTrade: number | null;
  worstTrade: number | null;
}

/** 单个账户在本次统计里的笔数、金额与是否已移除 */
export interface JournalStatsAccount {
  login: number;
  label: string;
  currency: string | null;
  removed: boolean;
  serverOffset: number | null;
  trades: number;
  netPnl: number;
  firstCloseTime: number | null;
  lastCloseTime: number | null;
}

/** 多币种时按币种分开的汇总与曲线 */
export interface JournalStatsCurrencyGroup {
  key: string;
  currency: string | null;
  accounts: number[];
  summary: JournalSummary;
  curve: { t: number; pnl: number; cum: number }[];
}

export interface JournalStats {
  days: number;
  summary: JournalSummary;
  /** 解析后的统计范围；旧后端没有这些字段 */
  scope?: StatsScopeEcho;
  accounts?: JournalStatsAccount[];
  currencyGroups?: JournalStatsCurrencyGroup[];
  /** 选中的账户币种不一致时为 true，金额字段置空 */
  mixedCurrency?: boolean;
  /** R 口径的汇总与曲线 */
  r: JournalRStats;
  /** 模板分批止盈的执行情况 */
  template: JournalTemplateStats;
  /** 入场执行成本与输赢的交叉 */
  execution: JournalExecutionCross;
  bySymbol: JournalBreakdown[];
  byHour: JournalBreakdown[];
  byTag: JournalBreakdown[];
  byDuration: JournalBreakdown[];
  curve: { t: number; pnl: number; cum: number }[];
  rCurve: { t: number; r: number; cum: number }[];
}

export interface PriceAlert {
  id: number;
  login?: number;
  symbol: string;
  kind: 'above' | 'below';
  price: number;
  note: string | null;
  enabled: number;
  repeat: number;
  cooldown_sec: number;
  created_at: number;
  triggered_at: number | null;
  trigger_count: number;
}

export interface AlertEvent {
  id: number;
  symbol: string;
  kind: 'above' | 'below';
  price: number;
  note: string;
  marketPrice: number | null;
  at: number;
  test?: boolean;
}

export interface WatchlistRow {
  symbol: string;
  description: string;
  digits: number;
  point: number;
  bid: number;
  ask: number;
  spreadPoints: number;
  changePct: number | null;
  hasPosition: boolean;
}

export interface TradeEvent {
  clientOrderId: string;
  retcode: number;
  order: number;
  deal: number;
  volume: number;
  price: number;
  comment: string;
  state: string;
  symbol: string;
  side: Side;
}

/** 平仓原因，来自 MT5 成交的 deal.reason */
export type CloseReason = 'tp' | 'sl' | 'so' | 'manual' | 'auto' | 'other';

/** 网关按持仓快照差异发布的成交/平仓事件（用于提示音） */
export interface PositionEvent {
  type: 'opened' | 'closed';
  ticket: number;
  symbol: string;
  side: Side;
  volume: number;
  price: number | null;
  partial: boolean;
  at: number;
  reason?: CloseReason;
  profit?: number | null;
  deal?: number | null;
}

export interface ExecutionRow {
  id: number;
  login?: number;
  client_id: string;
  ticket: number | null;
  symbol: string;
  side: Side;
  type: OrderType;
  volume: number;
  requested_price: number | null;
  fill_price: number | null;
  spread_points: number | null;
  slippage_points: number | null;
  latency_ms: number | null;
  retcode: number;
  state: 'filled' | 'accepted' | 'working' | 'rejected' | 'unknown';
  reason: string | null;
  created_at: number;
}

export interface ExecutionSymbolStats {
  key: string;
  count: number;
  filled: number;
  rejected: number;
  avgSpread: number | null;
  avgSlippage: number | null;
  avgLatency: number | null;
}

export interface ExecutionStats {
  days: number;
  summary: {
    total: number;
    filled: number;
    rejected: number;
    unknown: number;
    avgSpread: number | null;
    avgSlippage: number | null;
    slipPositivePct: number | null;
    maxSlippage: number | null;
    avgLatency: number | null;
    p50Latency: number | null;
    p90Latency: number | null;
    maxLatency: number | null;
  };
  bySymbol: ExecutionSymbolStats[];
  byHour: { key: string; count: number; rejected: number }[];
  rejectReasons: { key: string; count: number }[];
  rows: ExecutionRow[];
}

export interface AuditRecord {
  ts: string;
  kind: string;
  payload: unknown;
}

export interface AutoBreakevenEvent {
  ticket: number;
  sl: number;
  symbol: string;
}

/** 财经日历事件（来自网关缓存的 ForexFactory 周历） */
export interface CalendarEvent {
  id: string;
  title: string;
  country: string;
  impact: 'High' | 'Medium' | 'Low' | 'Holiday' | string;
  forecast: string;
  previous: string;
  /** 源站 ISO 时间（带时区偏移） */
  date: string;
  /** Unix 秒，前端按本地时区显示 */
  ts: number;
}

export interface CalendarWeek {
  events: CalendarEvent[];
  fetchedAt: number;
  stale: boolean;
  error: string | null;
}

export interface ExportResult {
  kind: 'csv' | 'json' | 'jsonl';
  name: string;
  path: string;
  rows: number;
  bytes: number;
}

export interface BackupInfo {
  name: string;
  path: string;
  bytes: number;
  createdAt: number;
  auditDays?: number;
  screenshots?: number;
  /** 自动备份（tally-auto-*），只保留最近 7 份；手动备份永不自动清理 */
  auto?: boolean;
}

export interface DataPaths {
  dir: string;
  exports: string;
  backups: string;
}

// ---------- 复盘：日历 / 笔记 / 策略 ----------

/** 日历里的一天；没有交易的日子也有格子，trades = 0 */
export interface DiaryDay {
  date: string;
  net: number;
  trades: number;
  wins: number;
  losses: number;
  /** 可折算 R 的交易的总 R；没有带止损的交易时为 null */
  r: number | null;
  rTrades: number;
}

export interface DiaryWeek {
  /** 周一到周日；不属于当前月份的格子为 null */
  days: (DiaryDay | null)[];
  /** 整周合计，包含相邻月份的交易日 */
  total: number;
}

export interface DiarySummary {
  net: number;
  trades: number;
  wins: number;
  losses: number;
  r: number | null;
  rTrades: number;
  winRate: number | null;
  expectancy: number | null;
  avgR: number | null;
  totalR: number;
  avgDurationSec: number;
  tradingDays: number;
  winDays: number;
  lossDays: number;
  dayWinRate: number | null;
  bestDay: DiaryDay | null;
  worstDay: DiaryDay | null;
}

export interface DiaryCurrencyGroup {
  key: string;
  currency: string | null;
  accounts: number[];
  weeks: DiaryWeek[];
  summary: DiarySummary;
}

export interface DiaryCalendar {
  month: string;
  today: string;
  timezoneOffsetMin: number;
  weeks: DiaryWeek[];
  summary: DiarySummary;
  /** 解析后的统计范围；旧后端没有这些字段 */
  scope?: StatsScopeEcho;
  currencyGroups?: DiaryCurrencyGroup[];
  /** 选中的账户币种不一致时为 true，weeks/summary 只是默认币种组 */
  mixedCurrency?: boolean;
  /** 时区未知、未进入日历分桶的行数 */
  unknownTimezone?: number;
}

export interface DayNote {
  day: string;
  note: string;
  mood: number | null;
  tags: string[];
  replaySessionId: string | null;
  created_at?: number;
  updated_at?: number | null;
}

export interface NoteTemplate {
  id: number;
  name: string;
  body: string;
}

export interface Playbook {
  id: string;
  login: number;
  name: string;
  description: string;
  rules: string[];
  archived_at: number | null;
  created_at: number;
  updated_at: number;
  /** strategy.list 附带；其他接口可能没有 */
  tradeCount?: number;
}

export interface RuleCheck {
  rule: string;
  /** true = 遵守，false = 违反，null = 还没评估 */
  followed: boolean | null;
}

/** 一笔交易在复盘层的标注；没复盘过的交易为 null */
export interface TradeAnnotation {
  playbookId: string | null;
  playbookName: string | null;
  rating: number | null;
  mistakes: string[];
  note: string;
  reviewedAt: number | null;
  rules: RuleCheck[];
  followed: number;
  broken: number;
}

export interface DiaryRecord extends JournalRecord {
  r: number | null;
  annotation: TradeAnnotation | null;
  /** 后端解析后的有效服务器偏移（行上没有时借用同账户最近的已知值） */
  serverOffset: number | null;
}

export interface DiaryDayDetail {
  date: string;
  summary: DiarySummary;
  records: DiaryRecord[];
  note: DayNote;
  templates: NoteTemplate[];
  playbooks: Playbook[];
  timezoneOffsetMin: number;
}

export interface TradeNoteDetail {
  positionId: number;
  playbookId: string | null;
  playbookName: string | null;
  rating: number | null;
  mistakes: string[];
  note: string;
  reviewedAt: number | null;
  rules: RuleCheck[];
  /** 开仓时的清单快照；门禁关闭或历史交易为 null */
  preTrade: PreTradeGateView | null;
  playbooks: Playbook[];
  timezoneOffsetMin: number;
  trade: {
    positionId: number;
    symbol: string;
    side: Side;
    volume: number;
    openTime: number;
    closeTime: number;
    profit: number;
    r: number | null;
    serverOffset: number | null;
  };
}

/** 遵守度里的一档交易汇总 */
export interface AdherenceBucket {
  net: number;
  trades: number;
  wins: number;
  losses: number;
  r: number | null;
  rTrades: number;
  winRate: number | null;
  expectancy: number | null;
  avgR: number | null;
  totalR: number;
  avgDurationSec: number;
}

export interface RuleStat {
  rule: string;
  evaluated: number;
  rate: number | null;
  followed: AdherenceBucket;
  broken: AdherenceBucket;
}

export interface AdherenceBook {
  id: string;
  name: string;
  description: string;
  rules: string[];
  archivedAt: number | null;
  /** 关联到这本策略的交易数 */
  total: number;
  /** 所有规则都评估完的交易数 */
  evaluated: number;
  possible: number;
  /** 通过的规则勾选 / 已评估的规则勾选 */
  rate: number | null;
  followed: AdherenceBucket;
  broken: AdherenceBucket;
  unassessed: number;
  ruleStats: RuleStat[];
  /** 开仓前门禁的完成情况（P1） */
  preTrade?: AdherencePreTrade;
}

/** 开仓前清单：跳过（无规则）与未完成（取消）不计入完成率分母 */
export interface AdherencePreTrade {
  total: number;
  passed: number;
  overridden: number;
  skipped: number;
  pending: number;
  /** passed / (passed + overridden) */
  completionRate: number | null;
  /** overridden / (passed + overridden) */
  overrideRate: number | null;
}

/** 跨账户只读汇总：策略本身仍按账户隔离 */
export interface AdherenceAccount {
  login: number;
  accountLabel: string;
  currency: string | null;
  timezoneKnown: boolean;
  books: number;
  total: number;
  evaluated: number;
  possible: number;
  rate: number | null;
  followed: AdherenceBucket;
  broken: AdherenceBucket;
  unassessed: number;
  preTrade: AdherencePreTrade;
}

export interface AdherenceResult {
  days: number;
  timezoneOffsetMin: number;
  books: AdherenceBook[];
  accounts?: AdherenceAccount[];
  scope?: StatsScopeEcho;
}

export interface ReviewSettings {
  timezoneOffsetMin: number;
  localOffsetMin: number;
}

// ---------- 例行清单（P1） ----------

export type RoutinePhase = 'pre' | 'during' | 'post';

export interface Routine {
  id: number;
  title: string;
  phase: RoutinePhase;
  /** 1 = 周一 … 7 = 周日 */
  weekdays: number[];
  sort: number;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface RoutineItem extends Routine {
  due: boolean;
  done: boolean;
}

export interface RoutineDay {
  date: string;
  today: string;
  weekday: number;
  /** 只有今天和最近 7 天能补勾，更早的日期只读 */
  editable: boolean;
  items: RoutineItem[];
  phases: Record<RoutinePhase, RoutineItem[]>;
  summary: {
    total: number;
    done: number;
    rate: number | null;
  };
}

export interface RoutineHeatCell {
  date: string;
  weekday: number;
  due: number;
  done: number;
  rate: number | null;
  future: boolean;
}

export interface RoutineHeatmap {
  start: string;
  end: string;
  today: string;
  weeks: number;
  cells: RoutineHeatCell[];
  summary: {
    rate: number | null;
    done: number;
    due: number;
    streak: number;
  };
}

// ---------- 盘后 3 分钟总结 ----------

export interface DailyReviewAnswers {
  best: string;
  worst: string;
  next: string;
}

export interface DailyReviewRecord extends DailyReviewAnswers {
  day: string;
  createdAt: number;
  updatedAt: number;
}

export interface DailyReviewMetrics {
  trades: number;
  wins: number;
  losses: number;
  winRate: number | null;
  netPnl: number;
  avgR: number | null;
  totalR: number;
  maxDrawdownR: number;
  rCoverage: number;
  maxFloatingLoss: number | null;
  orders: number;
  rejected: number;
  avgSpread: number | null;
  avgSlippage: number | null;
  discipline: {
    attempts: number;
    passed: number;
    overridden: number;
    skipped: number;
    pending: number;
    blocked: number;
    incomplete: number;
    completionRate: number | null;
    overrideRate: number | null;
  };
  routines: {
    total: number;
    done: number;
    rate: number | null;
    postTotal: number;
    postDone: number;
    postRate: number | null;
  };
}

export interface DailyReviewPreview {
  day: string;
  today: string;
  editable: boolean;
  metrics: DailyReviewMetrics;
  review: DailyReviewRecord | null;
}

export interface DailyReviewList {
  days: number;
  today: string;
  reviews: DailyReviewRecord[];
}

// ---------- 挑战进度与风险预算 ----------

export interface ChallengeConfig {
  enabled: boolean;
  name: string;
  /** 挑战起始日，YYYY-MM-DD */
  startDay: string;
  startBalance: number;
  profitTargetPct: number;
  maxDailyLossPct: number;
  maxTotalLossPct: number;
  minTradingDays: number;
  durationDays: number;
  riskPerTradePct: number;
}

export type ChallengeStatus =
  | 'active'
  | 'passed'
  | 'daily_loss'
  | 'total_loss'
  | 'expired';

export interface ChallengeProgress {
  status: ChallengeStatus;
  asOf: number;
  startDay: string;
  endDay: string;
  startBalance: number;
  balance: number;
  equity: number;
  currency: string;
  profit: number | null;
  profitPct: number | null;
  targetAmount: number;
  targetRemaining: number | null;
  targetProgress: number | null;
  paceDelta: number | null;
  onPace: boolean;
  dailyLimit: number;
  dailyLoss: number | null;
  dailyRemaining: number | null;
  dailyUsed: number | null;
  totalLimit: number;
  totalDrawdown: number | null;
  totalRemaining: number | null;
  totalUsed: number | null;
  tradingDays: number;
  minTradingDays: number;
  daysElapsed: number;
  daysLeft: number;
  durationDays: number;
  expired: boolean;
  riskAmount: number | null;
  riskBudgetTrades: number | null;
}

export interface ChallengeView {
  today: string;
  config: ChallengeConfig | null;
  progress: ChallengeProgress | null;
  account: {
    login: number;
    currency: string;
    balance: number;
    equity: number;
  };
}

// ---------- 错过机会（P1） ----------

export type MissedStatus =
  | 'tp'
  | 'sl'
  | 'timeout'
  | 'open'
  | 'no_entry'
  | 'no_data'
  | 'invalid';

export interface MissedSim {
  status: MissedStatus;
  note?: string;
  entryAt?: number;
  entryPrice?: number;
  exitAt?: number;
  exitPrice?: number;
  r?: number | null;
  mfeR?: number | null;
  maeR?: number | null;
  barsHeld?: number;
  bars?: number;
  windowEnd?: number;
  complete?: boolean;
  lastPrice?: number;
}

export interface MissedTrade {
  id: number;
  symbol: string;
  side: Side;
  observedAt: number;
  entryPrice: number | null;
  sl: number | null;
  tp: number | null;
  playbookId: string | null;
  note: string;
  sim: MissedSim | null;
  createdAt: number;
  updatedAt: number;
  /** 跨账户列表补充：记录归属账户 */
  login?: number;
  accountLabel?: string;
  /** 该账户的服务器偏移（秒）；null 表示时区未知 */
  serverOffset?: number | null;
  /** 只有当前连接账户的记录可以模拟/删除 */
  accountCurrent?: boolean;
}

export interface MissedList {
  missed: MissedTrade[];
  summary: {
    total: number;
    simulated: number;
    hits: number;
    stops: number;
    totalR: number | null;
  };
  scope?: StatsScopeEcho;
}

// ---------- 绩效趋势与散点（P1） ----------

export interface TrendTrade {
  positionId: number;
  /** 跨账户时需要区分同号持仓 */
  login?: number;
  accountLabel?: string;
  symbol: string;
  side: Side;
  volume: number;
  openTime: number;
  closeTime: number;
  profit: number;
  r: number | null;
  risk: number | null;
  durationSec: number | null;
  mfe: number | null;
  mae: number | null;
  tag: string | null;
  /** 该行自己的服务器偏移（秒）；null 表示时区未知 */
  serverOffset?: number | null;
  /** YYYY-MM-DD（按该行自己的复盘时区）；时区未知时为 null */
  day: string | null;
}

export interface TrendSeries {
  days: number;
  start: string;
  end: string;
  timezoneOffsetMin: number;
  scope?: StatsScopeEcho;
  unknownTimezone?: number;
  trades: TrendTrade[];
}

// ---------- 过程评分（P2） ----------

export interface ScoreComponent {
  key: string;
  label: string;
  weight: number;
  unit: string;
  /** 公式说明，和 settings/文档里的版本一致 */
  rule: string;
  value: number | null;
  score: number | null;
  included: boolean;
  reason: string | null;
}

export interface ProcessScore {
  version: number;
  score: number | null;
  sample: { trades: number; rTrades: number; days: number };
  windowStart: string;
  windowEnd: string;
  components: ScoreComponent[];
  note: string | null;
}

// ---------- AI 复盘（自带 Key，默认关闭） ----------

export type AiKind = 'day' | 'week' | 'month' | 'quarter' | 'trade' | 'replay';

export interface AiUsage {
  input: number;
  output: number;
}

export interface AiProvider {
  id: string;
  label: string;
  defaultModel: string;
  hasKey?: boolean;
}

export type AiTask =
  | 'review'
  | 'chat'
  | 'rules'
  | 'market'
  | 'precheck'
  | 'position'
  | 'alert'
  | 'view'
  | 'query'
  | 'tag';

export interface AiGeneration {
  temperature: number;
  maxTokens: number;
  timeoutSeconds: number;
  retries: number;
}

export interface AiProfile {
  name: string;
  provider: string;
  model: string;
  baseUrl: string;
  generation: AiGeneration;
}

export interface AiPromptSettings {
  mode: 'append' | 'replace';
  extra: Record<AiKind, string>;
  override: Record<AiKind, string>;
}

export interface AiUsageSummary {
  month: { calls: number; input: number; output: number; tokens: number };
  today: { calls: number; input: number; output: number; tokens: number };
  tasks: { task: string; calls: number; input: number; output: number }[];
}

export interface AiModel {
  id: string;
  label: string;
}

export interface AiModelList {
  models: AiModel[];
  fetchedAt: number;
  cached: boolean;
  source: string;
  notice: string | null;
}

export interface AiTestResult {
  ok: boolean;
  latencyMs: number;
  count: number;
  notice: string | null;
}

/** 复盘追问的一轮消息；只保存在当前面板，不写库。 */
export interface AiChatMessage {
  role: 'user' | 'assistant';
  text: string;
}

export interface AiChatResult {
  kind: string;
  anchor: string;
  provider: string;
  model: string;
  profile: string;
  text: string;
  usage: { input: number; output: number } | null;
  rounds: number;
  remaining: number;
}

export interface AiRuleCandidate {
  text: string;
  reason: string;
  sources: string[];
}

export interface AiRulesResult {
  candidates: AiRuleCandidate[];
  sourceCount: number;
  days: number;
  provider: string;
  model: string;
  profile: string;
  usage: { input: number; output: number } | null;
}

export interface AiDueItem {
  kind: 'week' | 'month';
  label: string;
  start: string;
  end: string;
  date: string;
  trades: number;
}

export interface AiDueResult {
  items: AiDueItem[];
  checkedAt: number;
}

export interface AiStatus {
  version: number;
  enabled: boolean;
  hasKey: boolean;
  provider: string;
  model: string;
  baseUrl: string;
  generation: AiGeneration;
  profiles: AiProfile[];
  routing: Record<AiTask, string>;
  prompts: AiPromptSettings;
  promptTemplates: Record<AiKind, string>;
  defaults: { includeNotes: boolean };
  budget: { dailyTokens: number };
  keys: Record<string, boolean>;
  providers: AiProvider[];
  usage: AiUsageSummary;
  modelsCache: { fetchedAt: number; count: number };
  notice: string;
}

/** 「将发送哪些字段」里的一行说明 */
export interface AiPayloadField {
  key: string;
  label: string;
  text: string;
}

export interface AiPayloadPreview {
  kind: AiKind;
  date: string;
  fields: AiPayloadField[];
  payload: Record<string, unknown>;
  bytes: number;
}

export interface AiReviewResult {
  kind: AiKind;
  date: string;
  provider: string;
  model: string;
  task?: string;
  profile?: string;
  text: string;
  generatedAt: number;
  cached: boolean;
  usage: AiUsage | null;
  fields: AiPayloadField[];
}

/** ai.cached：只读本地缓存，未命中时 text / generatedAt 为 null */
export interface AiCachedResult {
  kind: AiKind;
  date: string;
  provider: string;
  model: string;
  task?: string;
  profile?: string;
  text: string | null;
  generatedAt: number | null;
  cached: boolean;
  usage: AiUsage | null;
  fields: AiPayloadField[];
}

/** M3 执行教练：盘面 / 下单前 / 持仓 / 告警共用三节输出 */
export interface AiCoachResult {
  kind: 'market' | 'precheck' | 'position' | 'alert';
  symbol?: string;
  timeframe?: string;
  asOf?: string;
  text: string;
  fields: AiPayloadField[];
  bytes: number;
  provider: string;
  model: string;
  profile: string;
  usage: AiUsage | null;
  generatedAt: number;
  cached: boolean;
  disclaimer: string;
}

/** preview=true 时只返回将发送的字段，不出网 */
export interface AiPreviewResult {
  preview: true;
  kind: 'market' | 'view' | 'precheck' | 'position' | 'alert';
  symbol?: string;
  timeframe?: string;
  timeframeLabel?: string;
  fields: AiPayloadField[];
  payload: Record<string, unknown>;
  bytes: number;
}

export interface AiViewResult {
  kind: 'view';
  symbol: string;
  timeframe: string;
  timeframeLabel: string;
  asOf: string;
  direction: '偏多' | '中性' | '偏空' | string;
  confidence: '低' | '中' | '高' | string;
  horizon: '日内' | '数日' | string;
  horizonBars: number;
  priceAtCall: number | null;
  text: string;
  fields: AiPayloadField[];
  bytes: number;
  provider: string;
  model: string;
  profile: string;
  usage: AiUsage | null;
  generatedAt: number;
  viewId: number;
  cached: boolean;
  disclaimer: string;
}

export interface AiViewHistoryItem {
  id: number;
  symbol: string;
  timeframe: string;
  asOf: string;
  direction: string;
  confidence: string;
  horizonBars: number;
  priceAtCall: number | null;
  text: string;
  provider: string;
  model: string;
  createdAt: number;
  evaluatedAt: number | null;
  outcome: 'hit' | 'miss' | 'range' | null;
  realizedMove: number | null;
}

export interface AiViewStats {
  sample: number;
  hits: number;
  misses: number;
  ranges: number;
  hitRate: number | null;
  shown: boolean;
  evaluated: number;
  minSample: number;
  bySymbol: Record<string, Omit<AiViewStats, 'evaluated' | 'minSample' | 'bySymbol' | 'byTimeframe' | 'byModel'>>;
  byTimeframe: Record<
    string,
    Omit<AiViewStats, 'evaluated' | 'minSample' | 'bySymbol' | 'byTimeframe' | 'byModel'>
  >;
  byModel: Record<
    string,
    Omit<AiViewStats, 'evaluated' | 'minSample' | 'bySymbol' | 'byTimeframe' | 'byModel'>
  >;
}

export interface AiViewPendingItem {
  id: number;
  symbol: string;
  timeframe: string;
  asOf: string;
  direction: string;
  dueAt: number;
  due: boolean;
}

export interface AiViewsResult {
  history: AiViewHistoryItem[];
  pending: AiViewPendingItem[];
  stats: AiViewStats;
  evaluated: number;
  checkedAt: number;
  disclaimer: string;
}

/** 稳定性事件（网关 SQLite，90 天保留，仅本机） */
export interface StabilityEvent {
  ts: number;
  kind: string;
  severity: 'info' | 'warn' | 'error';
  method: string | null;
  durationMs: number | null;
  detail: Record<string, unknown>;
}

/** 按本机自然日聚合的一行 */
export interface StabilityDay {
  day: string;
  starts: number;
  restarts: number;
  connects: number;
  disconnects: number;
  disconnectSec: number;
  connectFailed: number;
  commands: number;
  errors: number;
  timeouts: number;
  unknown: number;
  slow: number;
  p50Ms: number;
  p95Ms: number;
  reconcileRuns: number;
  reconcileNotFound: number;
  reconcileNotApplied: number;
  reconcileSkipped: number;
  planFailures: number;
  intentsRecovered: number;
  intentsDropped: number;
  riskUnavailable: number;
  riskBlocked: number;
}

export interface StabilitySummary {
  generatedAt: number;
  days: number;
  timezone: 'local';
  process: {
    version: string;
    bootId: string;
    startedAt: number;
    uptimeSec: number;
    starts: number;
    restartsDuringSession: number;
  };
  connection: {
    connected: boolean | null;
    connects: number;
    disconnects: number;
    disconnectSec: number;
    connectFailed: number;
  };
  commands: {
    total: number;
    errors: number;
    timeouts: number;
    unknown: number;
    slow: number;
    p50Ms: number;
    p95Ms: number;
    maxMs: number;
  };
  reconcile: {
    runs: number;
    notFound: number;
    notApplied: number;
    skipped: number;
  };
  plans: {
    stepFailures: number;
    intentsRecovered: number;
    intentsDropped: number;
  };
  risk: {
    unavailable: number;
    blocked: number;
    topReasons: Array<{ reason: string; count: number }>;
  };
  byDay: StabilityDay[];
  recent: StabilityEvent[];
}
