import type { SessionWindow } from './sessionTime';

/**
 * 会话成交量分布（SVP）/ 会话 TPO 的纯计算与布局。
 *
 * 数据只有 M1 OHLCV（volume 是券商 tick_volume），所以：
 *  - SVP：每根 M1 的成交量均摊到它触及的价格行；涨跌按 close>=open 拆分。
 *    真正的 tick 级买卖方向拿不到，POC/VA 与 TradingView 会有少量出入。
 *  - TPO：每个 30 分钟周期的高低价之间算一个连续价格块，每行记 1 个字母，
 *    行的字母数量 = 触及该行的周期数；POC/VA 按时间计数算。
 *
 * 这里不碰 DOM / 图表库，便于单测；布局函数把价格和时间换算成画布坐标，
 * 由 profileOverlay.ts 负责真正绘制。
 */

export interface ProfileBar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface RowGrid {
  low: number;
  high: number;
  /** 每行高度（价格单位） */
  rowHeight: number;
  /** 行数，已限制在 MAX_ROWS 以内 */
  count: number;
}

/** 行数上限：再细的画布上也画不出来，同时保护计算量 */
export const MAX_ROWS = 400;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function finiteBar(bar: ProfileBar): boolean {
  return (
    Number.isFinite(bar.time) &&
    Number.isFinite(bar.open) &&
    Number.isFinite(bar.high) &&
    Number.isFinite(bar.low) &&
    Number.isFinite(bar.close) &&
    Number.isFinite(bar.volume)
  );
}

function boundsOf(bars: readonly ProfileBar[], tickSize: number): { low: number; high: number } | null {
  let low = Number.POSITIVE_INFINITY;
  let high = Number.NEGATIVE_INFINITY;
  for (const bar of bars) {
    const barLow = Math.min(bar.low, bar.high);
    const barHigh = Math.max(bar.low, bar.high);
    if (barLow < low) low = barLow;
    if (barHigh > high) high = barHigh;
  }
  if (!Number.isFinite(low) || !Number.isFinite(high)) return null;
  if (!(high > low)) high = low + (tickSize > 0 ? tickSize : 1e-9);
  return { low, high };
}

/** 把会话高低区间切成长度一致的价格行，行高不小于 tickSize */
export function buildRowGrid(
  low: number,
  high: number,
  rowCount: number,
  tickSize: number,
): RowGrid | null {
  if (!Number.isFinite(low) || !Number.isFinite(high) || !(high > low)) return null;
  if (!Number.isFinite(rowCount) || rowCount < 1) return null;
  const tick = Number.isFinite(tickSize) && tickSize > 0 ? tickSize : 0;
  const rows = Math.max(1, Math.round(rowCount));
  const rowHeight = Math.max((high - low) / rows, tick, Number.EPSILON);
  const count = Math.max(1, Math.min(MAX_ROWS, Math.ceil((high - low) / rowHeight - 1e-9)));
  return { low, high, rowHeight, count };
}

export function rowIndex(grid: RowGrid, price: number): number {
  const raw = Math.floor((price - grid.low) / grid.rowHeight);
  return clamp(raw, 0, grid.count - 1);
}

export function rowBottom(grid: RowGrid, index: number): number {
  return grid.low + clamp(index, 0, grid.count - 1) * grid.rowHeight;
}

export function rowTop(grid: RowGrid, index: number): number {
  const top = grid.low + (clamp(index, 0, grid.count - 1) + 1) * grid.rowHeight;
  return Math.min(grid.high, top);
}

export function rowCenter(grid: RowGrid, index: number): number {
  return (rowBottom(grid, index) + rowTop(grid, index)) / 2;
}

/**
 * 峰值行：并列时取更靠近区间中点的那行（TradingView 的 POC 习惯）。
 * 全零时返回 0。
 */
export function peakIndex(weights: readonly number[]): number {
  if (weights.length === 0) return 0;
  let best = 0;
  let bestValue = Number.NEGATIVE_INFINITY;
  const center = (weights.length - 1) / 2;
  for (let index = 0; index < weights.length; index += 1) {
    const raw = weights[index];
    const value = Number.isFinite(raw) ? Math.max(0, raw) : 0;
    if (value > bestValue + 1e-9) {
      best = index;
      bestValue = value;
    } else if (Math.abs(value - bestValue) <= 1e-9 && Math.abs(index - center) < Math.abs(best - center)) {
      best = index;
    }
  }
  return best;
}

/**
 * 价值区：从 POC 行开始，每一步比较上下相邻行，先并入更大的一侧；
 * 两侧一样大时同时并入。直到覆盖 percent% 的总量或碰到区间边缘。
 */
export function valueAreaIndexes(
  weights: readonly number[],
  poc: number,
  percent: number,
): { low: number; high: number; sum: number } {
  const count = weights.length;
  if (count === 0) return { low: 0, high: 0, sum: 0 };
  const start = clamp(Math.round(poc), 0, count - 1);
  let total = 0;
  for (const value of weights) total += Number.isFinite(value) ? Math.max(0, value) : 0;
  if (!(total > 0)) return { low: start, high: start, sum: 0 };

  const target = (total * clamp(Number.isFinite(percent) ? percent : 70, 0, 100)) / 100;
  let low = start;
  let high = start;
  let sum = Math.max(0, weights[start] ?? 0);
  let guard = 0;
  while (sum + 1e-9 < target && (low > 0 || high < count - 1) && guard < count * 2 + 8) {
    guard += 1;
    const below = low > 0 ? Math.max(0, weights[low - 1] ?? 0) : -1;
    const above = high < count - 1 ? Math.max(0, weights[high + 1] ?? 0) : -1;
    if (above > below) {
      high += 1;
      sum += above;
    } else if (below > above) {
      low -= 1;
      sum += below;
    } else if (above >= 0 && below >= 0) {
      high += 1;
      sum += above;
      low -= 1;
      sum += below;
    } else if (above >= 0) {
      high += 1;
      sum += above;
    } else if (below >= 0) {
      low -= 1;
      sum += below;
    } else {
      break;
    }
  }
  return { low, high, sum };
}

export interface VolumeBin {
  index: number;
  bottom: number;
  top: number;
  total: number;
  up: number;
  down: number;
}

export interface VolumeProfile extends RowGrid {
  bins: VolumeBin[];
  pocIndex: number;
  pocPrice: number;
  vaLowIndex: number;
  vaHighIndex: number;
  vaLow: number;
  vaHigh: number;
  total: number;
  max: number;
}

export function buildVolumeProfile(
  bars: readonly ProfileBar[],
  rowCount: number,
  tickSize: number,
  valueAreaPercent = 70,
): VolumeProfile | null {
  const valid = bars.filter((bar) => finiteBar(bar) && bar.volume > 0);
  if (valid.length === 0) return null;
  const bounds = boundsOf(valid, tickSize);
  if (!bounds) return null;
  const grid = buildRowGrid(bounds.low, bounds.high, rowCount, tickSize);
  if (!grid) return null;

  const totals = new Array<number>(grid.count).fill(0);
  const ups = new Array<number>(grid.count).fill(0);
  for (const bar of valid) {
    const lowRow = rowIndex(grid, Math.min(bar.low, bar.high));
    const highRow = rowIndex(grid, Math.max(bar.low, bar.high));
    const touched = highRow - lowRow + 1;
    const perRow = bar.volume / touched;
    const up = bar.close >= bar.open;
    for (let row = lowRow; row <= highRow; row += 1) {
      totals[row] += perRow;
      if (up) ups[row] += perRow;
    }
  }

  const total = totals.reduce((sum, value) => sum + value, 0);
  if (!(total > 0)) return null;
  const max = Math.max(...totals);
  const pocIndex = peakIndex(totals);
  const area = valueAreaIndexes(totals, pocIndex, valueAreaPercent);
  const bins = totals.map((value, index) => {
    const up = ups[index] ?? 0;
    return {
      index,
      bottom: rowBottom(grid, index),
      top: rowTop(grid, index),
      total: value,
      up,
      down: Math.max(0, value - up),
    };
  });

  return {
    ...grid,
    bins,
    pocIndex,
    pocPrice: rowCenter(grid, pocIndex),
    vaLowIndex: area.low,
    vaHighIndex: area.high,
    vaLow: rowBottom(grid, area.low),
    vaHigh: rowTop(grid, area.high),
    total,
    max,
  };
}

export interface TpoPeriod {
  /** 从会话起点开始的周期序号，0 = 第一个 30 分钟 */
  index: number;
  letter: string;
  lowRow: number;
  highRow: number;
}

export interface TpoProfile extends RowGrid {
  /** 周期长度（秒），布局时用来把每个周期对到时间轴 */
  periodSeconds: number;
  counts: number[];
  periods: TpoPeriod[];
  pocIndex: number;
  pocPrice: number;
  vaLowIndex: number;
  vaHighIndex: number;
  vaLow: number;
  vaHigh: number;
  total: number;
  max: number;
}

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/** 周期序号 -> 字母：A-Z 用完再用 a-z */
export function tpoLetter(index: number): string {
  if (!Number.isFinite(index) || index < 0) return '?';
  return LETTERS[Math.floor(index) % LETTERS.length] ?? '?';
}

export function buildTpoProfile(
  bars: readonly ProfileBar[],
  sessionStart: number,
  periodMinutes: number,
  rowCount: number,
  tickSize: number,
  valueAreaPercent = 70,
): TpoProfile | null {
  const periodSec = Math.round(Number(periodMinutes) * 60);
  if (!Number.isFinite(periodSec) || periodSec < 60) return null;
  if (!Number.isFinite(sessionStart)) return null;

  const valid = bars.filter(
    (bar) => finiteBar(bar) && bar.time >= sessionStart && bar.time < sessionStart + 7 * 86_400,
  );
  if (valid.length === 0) return null;

  const ranges = new Map<number, { low: number; high: number }>();
  for (const bar of valid) {
    const index = Math.floor((bar.time - sessionStart) / periodSec);
    if (index < 0 || index > 10_000) continue;
    const barLow = Math.min(bar.low, bar.high);
    const barHigh = Math.max(bar.low, bar.high);
    const slot = ranges.get(index);
    if (!slot) {
      ranges.set(index, { low: barLow, high: barHigh });
    } else {
      if (barLow < slot.low) slot.low = barLow;
      if (barHigh > slot.high) slot.high = barHigh;
    }
  }
  if (ranges.size === 0) return null;

  const bounds = boundsOf(valid, tickSize);
  if (!bounds) return null;
  const grid = buildRowGrid(bounds.low, bounds.high, rowCount, tickSize);
  if (!grid) return null;

  const periods: TpoPeriod[] = [];
  for (const [index, range] of ranges) {
    const lowRow = rowIndex(grid, range.low);
    const highRow = rowIndex(grid, range.high);
    periods.push({
      index,
      letter: tpoLetter(index),
      lowRow: Math.min(lowRow, highRow),
      highRow: Math.max(lowRow, highRow),
    });
  }
  periods.sort((a, b) => a.index - b.index);

  const counts = new Array<number>(grid.count).fill(0);
  for (const period of periods) {
    for (let row = period.lowRow; row <= period.highRow; row += 1) counts[row] += 1;
  }

  const total = counts.reduce((sum, value) => sum + value, 0);
  if (!(total > 0)) return null;
  const max = Math.max(...counts);
  const pocIndex = peakIndex(counts);
  const area = valueAreaIndexes(counts, pocIndex, valueAreaPercent);

  return {
    ...grid,
    periodSeconds: periodSec,
    counts,
    periods,
    pocIndex,
    pocPrice: rowCenter(grid, pocIndex),
    vaLowIndex: area.low,
    vaHighIndex: area.high,
    vaLow: rowBottom(grid, area.low),
    vaHigh: rowTop(grid, area.high),
    total,
    max,
  };
}

export interface ProfileViewport {
  width: number;
  height: number;
  timeToX: (time: number) => number | null;
  priceToY: (price: number) => number | null;
}

export type ProfilePlacement = 'right' | 'left';

export interface ProfileLine {
  x1: number;
  x2: number;
  y: number;
  kind: 'poc' | 'vah' | 'val';
}

export interface ProfileLabel {
  text: string;
  x: number;
  y: number;
  align: 'left' | 'right';
  kind: 'poc' | 'vah' | 'val' | 'session';
}

export interface ProfileBand {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SvpBar {
  x: number;
  y: number;
  width: number;
  height: number;
  upWidth: number;
  downWidth: number;
  inVa: boolean;
}

export interface SvpLayout {
  xStart: number;
  xEnd: number;
  width: number;
  bars: SvpBar[];
  lines: ProfileLine[];
  labels: ProfileLabel[];
}

export interface SvpLayoutOptions {
  placement: ProfilePlacement;
  showLevels: boolean;
  showSessionLabel: boolean;
  formatPrice: (price: number) => string;
}

export function layoutSvp(
  profile: VolumeProfile,
  session: SessionWindow,
  view: ProfileViewport,
  options: SvpLayoutOptions,
): SvpLayout | null {
  if (!(view.width > 0) || !(view.height > 0)) return null;
  const startX = view.timeToX(session.start);
  const endX = view.timeToX(session.end);
  if (startX == null || endX == null) return null;
  // 会话起点/终点常在可视区外（正在进行的会话尤其常见），先收紧到画布内，
  // 否则左对齐的分布会整块画到屏幕外
  const left = clamp(Math.min(startX, endX), 0, view.width);
  const right = clamp(Math.max(startX, endX), 0, view.width);
  const width = right - left;
  if (!(width >= 36)) return null;

  // 覆盖层不拦截鼠标，柱子占会话宽度的 42% 以内，避免盖住 K 线
  const maxBarWidth = Math.max(16, Math.min(220, width * 0.42));
  const anchor = options.placement === 'right' ? right - 3 : left + 3;
  const direction = options.placement === 'right' ? -1 : 1;

  const bars: SvpBar[] = [];
  for (const bin of profile.bins) {
    if (!(bin.total > 0)) continue;
    const topY = view.priceToY(bin.top);
    const bottomY = view.priceToY(bin.bottom);
    if (topY == null || bottomY == null) continue;
    const y = Math.min(topY, bottomY);
    const height = Math.max(1, Math.abs(topY - bottomY) - 1);
    if (y + height < 0 || y > view.height) continue;
    const ratio = profile.max > 0 ? clamp(bin.total / profile.max, 0, 1) : 0;
    const barWidth = Math.max(1, ratio * maxBarWidth);
    const upWidth = barWidth * (bin.up / bin.total);
    bars.push({
      x: direction < 0 ? anchor - barWidth : anchor,
      y,
      width: barWidth,
      height,
      upWidth,
      downWidth: Math.max(0, barWidth - upWidth),
      inVa: bin.index >= profile.vaLowIndex && bin.index <= profile.vaHighIndex,
    });
  }
  if (bars.length === 0) return null;

  const lines: ProfileLine[] = [];
  const labels: ProfileLabel[] = [];
  const lineX1 = left + 2;
  const lineX2 = right - 2;
  const labelX = options.placement === 'right' ? right - 4 : left + 4;
  const align: 'left' | 'right' = options.placement === 'right' ? 'right' : 'left';

  if (options.showLevels) {
    const push = (price: number, kind: 'poc' | 'vah' | 'val', text: string) => {
      const y = view.priceToY(price);
      if (y == null || y < -6 || y > view.height + 6) return;
      lines.push({ x1: lineX1, x2: lineX2, y, kind });
      labels.push({ text: `${text} ${options.formatPrice(price)}`, x: labelX, y, align, kind });
    };
    push(profile.pocPrice, 'poc', 'POC');
    push(profile.vaHigh, 'vah', 'VAH');
    push(profile.vaLow, 'val', 'VAL');
  }

  if (options.showSessionLabel) {
    const topY = view.priceToY(profile.high);
    const labelY = topY == null ? 12 : clamp(topY - 10, 10, view.height - 10);
    labels.push({ text: session.label, x: left + 3, y: labelY, align: 'left', kind: 'session' });
  }

  return { xStart: left, xEnd: right, width, bars, lines, labels };
}

export interface TpoLetter {
  x: number;
  y: number;
  text: string;
  width: number;
  height: number;
  fontSize: number;
  poc: boolean;
  inVa: boolean;
}

export interface TpoBar {
  x: number;
  y: number;
  width: number;
  height: number;
  inVa: boolean;
}

export interface TpoLayout {
  xStart: number;
  xEnd: number;
  width: number;
  gridLeft: number;
  gridWidth: number;
  cellWidth: number;
  dense: boolean;
  letters: TpoLetter[];
  blocks: TpoBar[];
  vaBand: ProfileBand | null;
  pocBand: ProfileBand | null;
  lines: ProfileLine[];
  labels: ProfileLabel[];
}

/**
 * TPO 布局。字母按周期的真实时间落位；放得下就逐格画字母，
 * 放不下（缩放较大或周期多）改成每行一根横向计数条，标出 POC / 价值区。
 */
export function layoutTpo(
  profile: TpoProfile,
  session: SessionWindow,
  view: ProfileViewport,
  options: SvpLayoutOptions,
): TpoLayout | null {
  if (!(view.width > 0) || !(view.height > 0)) return null;
  const startX = view.timeToX(session.start);
  const endX = view.timeToX(session.end);
  if (startX == null || endX == null) return null;
  // 同 SVP：把会话边界收紧到画布内，部分露出的会话也能画在可见区域
  const left = clamp(Math.min(startX, endX), 0, view.width);
  const right = clamp(Math.max(startX, endX), 0, view.width);
  const width = right - left;
  if (!(width >= 48)) return null;

  // 每个周期的字母必须落在它真实发生的时间段上。旧实现把整段会话按
  // 「序号 × 固定列宽」压进可视宽度，缩放后字母会和 K 线时间轴错位；
  // 现在逐周期换算 x，只画与可视区相交的周期。
  const periodSec = profile.periodSeconds;
  if (!(periodSec > 0)) return null;

  const columns: {
    x: number;
    width: number;
    letter: string;
    lowRow: number;
    highRow: number;
  }[] = [];
  let gridLeft = Number.POSITIVE_INFINITY;
  let gridRight = Number.NEGATIVE_INFINITY;
  for (const period of profile.periods) {
    const periodStart = session.start + period.index * periodSec;
    const startX0 = view.timeToX(periodStart);
    const endX0 = view.timeToX(periodStart + periodSec);
    if (startX0 == null || endX0 == null) continue;
    const x = Math.min(startX0, endX0);
    const columnWidth = Math.max(1, Math.abs(endX0 - startX0));
    if (x + columnWidth < 0 || x > view.width) continue;
    columns.push({
      x,
      width: columnWidth,
      letter: period.letter,
      lowRow: period.lowRow,
      highRow: period.highRow,
    });
    if (x < gridLeft) gridLeft = x;
    if (x + columnWidth > gridRight) gridRight = x + columnWidth;
  }
  if (columns.length === 0) return null;

  const visibleLeft = Math.max(0, gridLeft);
  const visibleRight = Math.min(view.width, gridRight);
  const gridWidth = Math.max(1, visibleRight - visibleLeft);
  // 边缘列可能被裁得很窄，用中位列宽判断字母放不放得下
  const widths = columns.map((column) => column.width).sort((a, b) => a - b);
  const cellWidth = widths[Math.floor(widths.length / 2)] ?? 10;

  const firstLine = view.priceToY(profile.low + profile.rowHeight * 0.5);
  const secondLine = view.priceToY(profile.low + profile.rowHeight * 1.5);
  const rowPx =
    firstLine != null && secondLine != null ? Math.max(1, Math.abs(firstLine - secondLine)) : 10;

  let letterCount = 0;
  for (const column of columns) letterCount += column.highRow - column.lowRow + 1;
  // 字母/行太密，或者总格数过大：退化成计数条，避免每帧画几千个字母
  const dense = cellWidth < 5.5 || rowPx < 6.5 || letterCount > 4000;

  const letters: TpoLetter[] = [];
  const blocks: TpoBar[] = [];
  if (dense) {
    for (let row = 0; row < profile.count; row += 1) {
      const count = profile.counts[row] ?? 0;
      if (!(count > 0)) continue;
      const topY = view.priceToY(rowTop(profile, row));
      const bottomY = view.priceToY(rowBottom(profile, row));
      if (topY == null || bottomY == null) continue;
      const y = Math.min(topY, bottomY);
      const height = Math.max(1, Math.abs(topY - bottomY) - 0.5);
      if (y + height < 0 || y > view.height) continue;
      const ratio = profile.max > 0 ? clamp(count / profile.max, 0, 1) : 0;
      const barWidth = Math.max(1, ratio * gridWidth);
      blocks.push({
        x: options.placement === 'right' ? visibleRight - barWidth : visibleLeft,
        y,
        width: barWidth,
        height,
        inVa: row >= profile.vaLowIndex && row <= profile.vaHighIndex,
      });
    }
  } else {
    for (const column of columns) {
      const fontSize = Math.max(6, Math.min(10, rowPx - 1.5, column.width - 1));
      for (let row = column.lowRow; row <= column.highRow; row += 1) {
        const centerY = view.priceToY(rowCenter(profile, row));
        if (centerY == null || centerY < -rowPx || centerY > view.height + rowPx) continue;
        letters.push({
          x: column.x,
          y: centerY,
          text: column.letter,
          width: column.width,
          height: rowPx,
          fontSize,
          poc: row === profile.pocIndex,
          inVa: row >= profile.vaLowIndex && row <= profile.vaHighIndex,
        });
      }
    }
  }

  const bandFor = (lowIndex: number, highIndex: number): ProfileBand | null => {
    const topY = view.priceToY(rowTop(profile, highIndex));
    const bottomY = view.priceToY(rowBottom(profile, lowIndex));
    if (topY == null || bottomY == null) return null;
    return {
      x: visibleLeft,
      y: Math.min(topY, bottomY),
      width: gridWidth,
      height: Math.max(1, Math.abs(topY - bottomY)),
    };
  };

  const lines: ProfileLine[] = [];
  const labels: ProfileLabel[] = [];
  const labelX = options.placement === 'right' ? visibleRight - 4 : visibleLeft + 4;
  const align: 'left' | 'right' = options.placement === 'right' ? 'right' : 'left';

  if (options.showLevels) {
    const push = (price: number, kind: 'poc' | 'vah' | 'val', text: string) => {
      const y = view.priceToY(price);
      if (y == null || y < -6 || y > view.height + 6) return;
      lines.push({ x1: visibleLeft, x2: visibleRight, y, kind });
      labels.push({ text: `${text} ${options.formatPrice(price)}`, x: labelX, y, align, kind });
    };
    push(profile.pocPrice, 'poc', 'POC');
    push(profile.vaHigh, 'vah', 'VAH');
    push(profile.vaLow, 'val', 'VAL');
  }

  if (options.showSessionLabel) {
    const topY = view.priceToY(profile.high);
    const labelY = topY == null ? 12 : clamp(topY - 10, 10, view.height - 10);
    labels.push({ text: session.label, x: left + 3, y: labelY, align: 'left', kind: 'session' });
  }

  return {
    xStart: left,
    xEnd: right,
    width,
    gridLeft,
    gridWidth,
    cellWidth,
    dense,
    letters,
    blocks,
    vaBand: bandFor(profile.vaLowIndex, profile.vaHighIndex),
    pocBand: bandFor(profile.pocIndex, profile.pocIndex),
    lines,
    labels,
  };
}
