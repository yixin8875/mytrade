import { gateway } from '../../gateway/client';
import type { Bar as GatewayBar } from '../../gateway/types';
import type {
  EntityId,
  IChartWidgetApi,
  IChartingLibraryWidget,
} from '../../../public/charting_library/charting_library';

/**
 * 锚定成交量分布（Anchored Volume Profile）。
 *
 * 这版 Charting Library 只有固定范围成交量分布（fixed_range_volume_profile），
 * 没有锚定 VP 的绘图类，也没有 VbPAnchored 指标。这里用固定范围 VP 模拟：
 * 左边界就是锚点，右边界固定在最新一根 K 线上；每来一根新 K 线把右边界推过去，
 * 库会自己重算整段分布的 POC / VA / 柱体。
 *
 * 只有用户显式打开「锚定」的画线才会被跟随；手动拖右边界即自动取消锚定，
 * 不跟用户抢控制权。锚定关系按 (品种, 左锚点时间) 存 localStorage，
 * 重启/换品种后按左锚点重新认领。
 */

export const ANCHORED_VP_TOOL = 'fixed_range_volume_profile';

const STORAGE_PREFIX = 'mytrade.anchoredVp:';
const POLL_MS = 1000;
/** 等图表把新 K 线吃进去再改边界；库的事件和绘图重算不是同一个 tick */
const EXTEND_DELAY_MS = 250;
const RETRY_DELAY_MS = 300;
const MAX_RETRIES = 2;
/** 秒级时间戳的比较容差 */
const TIME_TOLERANCE = 1;
/** 图表一张画线都读不到时，先观察这么久再回收登记（重启后画线是异步恢复的） */
const EMPTY_GRACE_MS = 5000;
/** 连续这么多次轮询都找不到画线，才认为它确实被删掉了 */
const MISSING_GRACE = 3;
/** 切周期后库会按新周期重排画线点位，这段时间内的变化不当作拖动 */
const BASELINE_MS = 2500;

type AnchorRegistry = Record<string, number[]>;

interface ManagedAnchor {
  leftTime: number;
  /** 本管理器最后一次看到的右边界；和画线不一致说明用户手动拖过 */
  rightTime: number;
  /** 已 setPoints、但库还没读回来的目标；用来区分「库异步生效」和「用户拖动」 */
  pendingRight?: number;
  /** 连续找不到画线的次数；库重绘时可能瞬时空读，不能一次就取消锚定 */
  misses?: number;
}

interface Point {
  time: number;
  price: number;
}

interface SortedPoints {
  left: Point;
  right: Point;
}

interface AnchorShape {
  getPoints(): Point[];
  setPoints(points: Point[]): void;
}

function storage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function readRegistry(slot: string): AnchorRegistry {
  try {
    const raw = storage()?.getItem(STORAGE_PREFIX + slot);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: AnchorRegistry = {};
    for (const [symbol, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(value)) continue;
      const times = value.filter(
        (time): time is number => typeof time === 'number' && Number.isFinite(time),
      );
      if (times.length > 0) out[symbol] = times;
    }
    return out;
  } catch {
    return {};
  }
}

function writeRegistry(slot: string, registry: AnchorRegistry): void {
  try {
    const store = storage();
    if (!store) return;
    if (Object.keys(registry).length === 0) store.removeItem(STORAGE_PREFIX + slot);
    else store.setItem(STORAGE_PREFIX + slot, JSON.stringify(registry));
  } catch {
    /* 存储满/被禁用时不影响图表 */
  }
}

/** 两个点的顺序在库里不一定稳定，按时间排一下再决定哪边是锚点、哪边是最新 */
function sortedPoints(points: unknown): SortedPoints | null {
  if (!Array.isArray(points) || points.length < 2) return null;
  const first = points[0] as Partial<Point> | null;
  const second = points[1] as Partial<Point> | null;
  if (
    !first ||
    !second ||
    typeof first.time !== 'number' ||
    typeof second.time !== 'number' ||
    typeof first.price !== 'number' ||
    typeof second.price !== 'number'
  ) {
    return null;
  }
  const a: Point = { time: first.time, price: first.price };
  const b: Point = { time: second.time, price: second.price };
  return a.time <= b.time ? { left: a, right: b } : { left: b, right: a };
}

export class AnchoredVolumeProfileManager {
  private readonly widget: IChartingLibraryWidget;
  private readonly slot: string;

  private started = false;
  private disposed = false;
  private chartSymbol = '';
  private chartResolution = '';
  /** 最新一根 K 线的时间（秒）；初始值从 history.get 取 */
  private lastBarTime = Number.NaN;
  private registry: AnchorRegistry = {};
  /** 受管理的画线 id -> 锚点信息 */
  private readonly anchored = new Map<EntityId, ManagedAnchor>();
  /** 图上一张画线都读不到时的时间戳；用来给「重启后画线还没恢复」留观察期 */
  private emptySince = 0;
  /** 切周期后的重新基线窗口：库重排点位期间不把变化当成用户拖动 */
  private baselineUntil = 0;

  private pollTimer = 0;
  private extendTimer = 0;
  private readonly retryTimers = new Set<number>();
  private offBar: (() => void) | null = null;
  private readonly unsubs: (() => void)[] = [];

  constructor(widget: IChartingLibraryWidget, slot: string) {
    this.widget = widget;
    this.slot = slot;
  }

  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    this.registry = readRegistry(this.slot);

    const chart = this.chart();
    if (chart) {
      this.chartSymbol = this.symbolOf(chart);
      this.chartResolution = this.resolutionOf(chart);

      const symbolSub = chart.onSymbolChanged();
      const onSymbol = () => {
        this.chartSymbol = this.symbolOf(chart);
        this.lastBarTime = Number.NaN;
        // 切品种后画线会整批换掉，旧的 id 不再可靠；登记表会按左锚点重新认领
        this.anchored.clear();
        void this.loadLastBar().then(() => this.reconcile());
      };
      symbolSub.subscribe(null, onSymbol);
      this.unsubs.push(() => symbolSub.unsubscribe(null, onSymbol));

      const intervalSub = chart.onIntervalChanged();
      const onInterval = () => {
        this.chartResolution = this.resolutionOf(chart);
        this.lastBarTime = Number.NaN;
        // 切周期后库会按新周期重排画线点位（5m→15m 会把点对齐到 15m 的 K 线），
        // 这和用户拖右边界看起来一样；先认下这次变化，窗口过后再恢复拖动检测
        this.baselineUntil = Date.now() + BASELINE_MS;
        void this.loadLastBar().then(() => this.reconcile());
      };
      intervalSub.subscribe(null, onInterval);
      this.unsubs.push(() => intervalSub.unsubscribe(null, onInterval));
    }

    this.offBar = gateway.on('bar', (data) => this.onBar(data));
    this.pollTimer = window.setInterval(() => this.reconcile(), POLL_MS);
    this.reconcile();
    void this.loadLastBar().then(() => {
      this.reconcile();
      this.extendAll();
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    window.clearInterval(this.pollTimer);
    window.clearTimeout(this.extendTimer);
    this.pollTimer = 0;
    this.extendTimer = 0;
    for (const timer of this.retryTimers) window.clearTimeout(timer);
    this.retryTimers.clear();
    this.offBar?.();
    this.offBar = null;
    for (const off of this.unsubs) {
      try {
        off();
      } catch {
        /* 图表已经销毁 */
      }
    }
    this.unsubs.length = 0;
    this.anchored.clear();
  }

  /** 只有固定范围成交量分布才能锚定 */
  canAnchor(id: EntityId): boolean {
    const chart = this.chart();
    if (!chart) return false;
    try {
      return chart.getAllShapes().some((shape) => shape.id === id && shape.name === ANCHORED_VP_TOOL);
    } catch {
      return false;
    }
  }

  isAnchored(id: EntityId): boolean {
    return this.anchored.has(id);
  }

  /**
   * 切换锚定状态。
   * 返回 true=已锚定，false=已取消，null=这条画线不能锚定或缺少最新 K 线。
   */
  async toggle(id: EntityId): Promise<boolean | null> {
    if (!this.canAnchor(id)) return null;
    if (this.anchored.has(id)) {
      this.unanchor(id);
      return false;
    }

    const lastBar = await this.ensureLastBarTime();
    if (!Number.isFinite(lastBar)) return null;

    const shape = this.shape(id);
    const points = this.pointsOf(shape);
    if (!shape || !points || points.left.time >= lastBar) return null;

    this.anchored.set(id, { leftTime: points.left.time, rightTime: points.right.time });
    this.registerRef(this.chartSymbol, points.left.time);
    this.writeRight(id, lastBar, 0);
    return true;
  }

  private chart(): IChartWidgetApi | null {
    try {
      return this.widget.activeChart() ?? null;
    } catch {
      return null;
    }
  }

  private symbolOf(chart: IChartWidgetApi): string {
    try {
      return String(chart.symbol() ?? '');
    } catch {
      return '';
    }
  }

  private resolutionOf(chart: IChartWidgetApi): string {
    try {
      return String(chart.resolution() ?? '');
    } catch {
      return '';
    }
  }

  private shape(id: EntityId): AnchorShape | null {
    const chart = this.chart();
    if (!chart) return null;
    try {
      return (chart.getShapeById(id) as unknown as AnchorShape | null) ?? null;
    } catch {
      return null;
    }
  }

  private pointsOf(shape: AnchorShape | null): SortedPoints | null {
    if (!shape?.getPoints) return null;
    try {
      return sortedPoints(shape.getPoints());
    } catch {
      return null;
    }
  }

  /**
   * 右边界的变化能不能用「我们自己刚写进去的那一次」解释。
   * 库的 setPoints 要等下一次重绘才生效：紧跟着回读会得到空数组，
   * 过一会儿右边界才从旧值走到目标值。这段过程不是用户拖动。
   */
  private isOwnWrite(entry: ManagedAnchor, rightTime: number): boolean {
    // 刚切过周期：库正在按新周期重排点位，这次变化不是用户拖动
    if (Date.now() < this.baselineUntil) return true;
    if (Math.abs(rightTime - entry.rightTime) <= TIME_TOLERANCE) return true;
    if (entry.pendingRight == null) return false;
    return (
      rightTime >= entry.rightTime - TIME_TOLERANCE &&
      rightTime <= entry.pendingRight + TIME_TOLERANCE
    );
  }

  /** 认下库实际生效的右边界；走到写入目标后清掉 pending */
  private settleRight(entry: ManagedAnchor, rightTime: number): void {
    entry.rightTime = rightTime;
    if (entry.pendingRight != null && Math.abs(rightTime - entry.pendingRight) <= TIME_TOLERANCE) {
      entry.pendingRight = undefined;
    }
  }

  private async loadLastBar(): Promise<void> {
    if (this.disposed) return;
    const chart = this.chart();
    if (!chart) return;
    const symbol = this.chartSymbol || this.symbolOf(chart);
    const resolution = this.chartResolution || this.resolutionOf(chart);
    if (!symbol || !resolution) return;
    try {
      const result = await gateway.call<{ bars: GatewayBar[] }>('history.get', {
        symbol,
        resolution,
        count: 2,
      });
      if (this.disposed) return;
      const last = result.bars?.[result.bars.length - 1];
      if (last && Number.isFinite(last.time)) this.pushLastBar(last.time);
    } catch {
      /* 网关离线时等 bar 推送；锚定开关会提示稍后再试 */
    }
  }

  private async ensureLastBarTime(): Promise<number> {
    if (Number.isFinite(this.lastBarTime)) return this.lastBarTime;
    await this.loadLastBar();
    return this.lastBarTime;
  }

  private pushLastBar(time: number): void {
    const previous = Number.isFinite(this.lastBarTime) ? this.lastBarTime : -Infinity;
    this.lastBarTime = Math.max(previous, time);
  }

  private onBar(data: unknown): void {
    if (this.disposed) return;
    const payload = data as { symbol?: string; resolution?: string; bar?: GatewayBar } | null;
    const bar = payload?.bar;
    if (!bar || !Number.isFinite(bar.time) || payload.symbol !== this.chartSymbol) return;
    // 同一品种的其它周期（多图布局、别的窗口的残留订阅）也会推 bar；
    // 拿别的周期的 K 线时间推右边界既推不动，还会每秒空转 setPoints
    if (payload.resolution && this.chartResolution && payload.resolution !== this.chartResolution) {
      return;
    }
    if (!Number.isFinite(this.lastBarTime)) {
      this.lastBarTime = bar.time;
      this.scheduleExtend();
      return;
    }
    if (bar.time <= this.lastBarTime) return;
    this.lastBarTime = bar.time;
    this.scheduleExtend();
  }

  private scheduleExtend(): void {
    if (this.disposed || this.extendTimer) return;
    this.extendTimer = window.setTimeout(() => {
      this.extendTimer = 0;
      this.extendAll();
    }, EXTEND_DELAY_MS);
  }

  /** 每次轮询/新 K 线都扫一遍：认领登记过的画线、清理删掉的、必要时延长右边界 */
  private reconcile(): void {
    if (this.disposed) return;
    const chart = this.chart();
    if (!chart) return;

    // 库切品种时会先发 onSymbolChanged、model 里的品种稍后才更新，
    // 缓存里的 chartSymbol 可能落后一步；回收登记必须用图表此刻的真实品种，
    // 否则会把刚切走那个品种的登记当成孤儿删掉，切回来就认领不到了
    const symbol = this.symbolOf(chart);
    if (symbol) this.chartSymbol = symbol;

    let shapes: Array<{ id: EntityId; name: string }> = [];
    try {
      shapes = chart.getAllShapes();
    } catch {
      return;
    }
    const profiles = shapes.filter((shape) => shape.name === ANCHORED_VP_TOOL);

    // 重启/重建图表后画线是异步恢复的，恢复完成前 getAllShapes 为空；
    // 这时回收登记会把还没回来的锚定全部删掉，先留一段观察期
    const now = Date.now();
    if (shapes.length === 0) {
      if (!this.emptySince) this.emptySince = now;
    } else {
      this.emptySince = 0;
    }
    const canPrune = shapes.length > 0 || now - this.emptySince >= EMPTY_GRACE_MS;

    for (const [id, entry] of [...this.anchored]) {
      if (profiles.some((shape) => shape.id === id)) {
        entry.misses = 0;
        continue;
      }
      entry.misses = (entry.misses ?? 0) + 1;
      if (!canPrune || entry.misses < MISSING_GRACE) continue;
      this.anchored.delete(id);
      this.unregisterRef(this.chartSymbol, entry.leftTime);
    }

    const refs = this.registry[this.chartSymbol] ?? [];
    const matched = new Set<number>();
    for (const ref of refs) {
      const shape = profiles.find((candidate) => {
        const points = this.pointsOf(this.shape(candidate.id));
        return points != null && Math.abs(points.left.time - ref) <= TIME_TOLERANCE;
      });
      if (!shape) continue;
      const points = this.pointsOf(this.shape(shape.id));
      if (!points) continue;
      matched.add(ref);
      if (!this.anchored.has(shape.id)) {
        this.anchored.set(shape.id, { leftTime: points.left.time, rightTime: points.right.time });
      }
    }

    const live = refs.filter((ref) => matched.has(ref));
    if (canPrune && live.length !== refs.length) {
      if (live.length > 0) this.registry[this.chartSymbol] = live;
      else delete this.registry[this.chartSymbol];
      writeRegistry(this.slot, this.registry);
    }

    if (Number.isFinite(this.lastBarTime)) this.extendAll();
  }

  private extendAll(): void {
    if (this.disposed) return;
    const lastBar = this.lastBarTime;
    if (!Number.isFinite(lastBar)) return;

    for (const [id, entry] of [...this.anchored]) {
      const shape = this.shape(id);
      if (!shape) {
        entry.misses = (entry.misses ?? 0) + 1;
        if (entry.misses >= MISSING_GRACE) this.unanchor(id);
        continue;
      }
      entry.misses = 0;
      const points = this.pointsOf(shape);
      if (!points) continue;

      // 用户手动拖过右边界：取消锚定，停在用户放下的位置
      if (!this.isOwnWrite(entry, points.right.time)) {
        this.unanchor(id);
        continue;
      }
      this.settleRight(entry, points.right.time);

      // 用户拖动左边界：锚点跟着走，登记也更新
      if (Math.abs(points.left.time - entry.leftTime) > TIME_TOLERANCE) {
        this.unregisterRef(this.chartSymbol, entry.leftTime);
        entry.leftTime = points.left.time;
        this.registerRef(this.chartSymbol, entry.leftTime);
      }

      if (points.left.time >= lastBar) continue;
      if (points.right.time >= lastBar) {
        this.settleRight(entry, points.right.time);
        continue;
      }
      this.writeRight(id, lastBar, 0);
    }
  }

  /** 把右边界写到目标时间；回读不一致（图表还没吃进新 bar）时重试 */
  private writeRight(id: EntityId, target: number, attempt: number): void {
    if (this.disposed) return;
    const entry = this.anchored.get(id);
    if (!entry) return;
    const shape = this.shape(id);
    if (!shape) {
      entry.misses = (entry.misses ?? 0) + 1;
      if (entry.misses >= MISSING_GRACE) this.unanchor(id);
      return;
    }
    const points = this.pointsOf(shape);
    if (!points) return;
    if (!this.isOwnWrite(entry, points.right.time)) {
      this.unanchor(id);
      return;
    }
    this.settleRight(entry, points.right.time);
    if (points.right.time >= target - TIME_TOLERANCE) {
      entry.pendingRight = undefined;
      return;
    }

    entry.pendingRight = target;
    try {
      shape.setPoints([points.left, { time: target, price: points.right.price }]);
    } catch {
      entry.pendingRight = undefined;
      this.unanchor(id);
      return;
    }

    const after = this.pointsOf(this.shape(id));
    if (after) this.settleRight(entry, after.right.time);
    if (after && Math.abs(after.right.time - target) <= TIME_TOLERANCE) {
      entry.pendingRight = undefined;
      return;
    }
    if (attempt >= MAX_RETRIES) return;

    const timer = window.setTimeout(() => {
      this.retryTimers.delete(timer);
      this.writeRight(id, target, attempt + 1);
    }, RETRY_DELAY_MS);
    this.retryTimers.add(timer);
  }

  private unanchor(id: EntityId): void {
    const entry = this.anchored.get(id);
    if (!entry) return;
    this.anchored.delete(id);
    this.unregisterRef(this.chartSymbol, entry.leftTime);
  }

  private registerRef(symbol: string, leftTime: number): void {
    if (!symbol) return;
    const list = this.registry[symbol] ?? [];
    if (list.some((time) => Math.abs(time - leftTime) <= TIME_TOLERANCE)) return;
    this.registry[symbol] = [...list, leftTime];
    writeRegistry(this.slot, this.registry);
  }

  private unregisterRef(symbol: string, leftTime: number): void {
    if (!symbol) return;
    const list = this.registry[symbol];
    if (!list) return;
    const next = list.filter((time) => Math.abs(time - leftTime) > TIME_TOLERANCE);
    if (next.length > 0) this.registry[symbol] = next;
    else delete this.registry[symbol];
    writeRegistry(this.slot, this.registry);
  }
}
