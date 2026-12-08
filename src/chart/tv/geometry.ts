import type { IChartWidgetApi } from '../../../public/charting_library/charting_library';

/**
 * 图表 iframe / canvas 几何与坐标换算。
 *
 * TradingView 把图表画在 same-origin 的 blob iframe 里，公开 API 只有
 * coordinateToTime（坐标 -> 时间），没有 timeToCoordinate；价格换算要走
 * 内部 `_priceScale.priceToCoordinate`。ChartChips 和会话分布覆盖层共用这套探测逻辑。
 */

export type ChartInternals = {
  getPanes?: () => {
    getMainSourcePriceScale?: () => {
      _priceScale?: { priceToCoordinate?: (price: number) => number };
    } | null;
  }[];
  getVisiblePriceRange?: () => { from: number; to: number } | null;
  getTimeScale?: () => { coordinateToTime?: (x: number) => number | null } | null;
};

type TvGlobal = {
  __tv?: { activeChart?: () => ChartInternals };
};

export interface PaneBox {
  top: number;
  left: number;
  width: number;
  right: number;
  height: number;
  coord: (price: number) => number | null;
  /** 画布 y 坐标 -> 价格；用于拖动右侧小块 */
  priceAt: (y: number) => number | null;
  /** 当前可见的价格区间 */
  range: { from: number; to: number } | null;
}

export function measurePane(
  host: HTMLElement,
  chartApi?: IChartWidgetApi | null,
): PaneBox | null {
  const tv = (window as unknown as TvGlobal).__tv;
  const chart = (chartApi as unknown as ChartInternals | null | undefined) ?? tv?.activeChart?.();
  const scale = chart?.getPanes?.()[0]?.getMainSourcePriceScale?.()?._priceScale;
  if (!scale?.priceToCoordinate) return null;

  // 图表刚创建时 iframe/画布还没就绪，取不到就等下一帧
  const frame = host.querySelector('iframe') ?? document.querySelector('iframe');
  const doc = frame?.contentDocument;
  if (!frame || !doc) return null;

  let canvas: HTMLCanvasElement | null = null;
  for (const item of doc.querySelectorAll('canvas')) {
    const rect = item.getBoundingClientRect();
    if (rect.width > 200 && rect.height > 200) {
      canvas = item;
      break;
    }
  }
  if (!canvas) return null;

  let range: { from: number; to: number } | null = null;
  try {
    const visible = chart?.getVisiblePriceRange?.();
    if (visible && Number.isFinite(visible.from) && Number.isFinite(visible.to)) {
      range = { from: visible.from, to: visible.to };
    }
  } catch {
    range = null;
  }

  const frameRect = frame.getBoundingClientRect();
  const canvasRect = canvas.getBoundingClientRect();
  return {
    top: frameRect.top + canvasRect.top,
    left: frameRect.left + canvasRect.left,
    width: canvasRect.width,
    right: frameRect.left + canvasRect.left + canvasRect.width,
    height: canvasRect.height,
    range,
    coord: (price: number) => {
      const value = scale.priceToCoordinate?.(price);
      return typeof value === 'number' && Number.isFinite(value) ? value : null;
    },
    priceAt: (y: number) => {
      if (!range) return null;
      const fromY = scale.priceToCoordinate?.(range.from);
      const toY = scale.priceToCoordinate?.(range.to);
      if (
        typeof fromY !== 'number' ||
        typeof toY !== 'number' ||
        !Number.isFinite(fromY) ||
        !Number.isFinite(toY) ||
        fromY === toY
      ) {
        return null;
      }
      return range.from + ((y - fromY) * (range.to - range.from)) / (toY - fromY);
    },
  };
}

export interface PriceAxisBox {
  /** 容器内 y：价格 -> 像素，用于把「+」贴到十字线高度 */
  yFor: (price: number) => number | null;
  /** 容器内绘图区顶部与高度 */
  top: number;
  height: number;
  /** 容器内 CSS right：按钮贴在主图右缘（价格轴左侧） */
  right: number;
  /** crossHairMoved 的 offsetX/offsetY（库容器内坐标）是否落在价格轴上 */
  inAxis: (offsetX: number, offsetY: number) => boolean;
  /** iframe 内 clientY -> 价格；价格轴悬停与右键兜底取样 */
  priceAtLocal: (clientY: number) => number | null;
}

/**
 * 价格轴几何：复用 measurePane 的 iframe/canvas/价格标尺探测，
 * 把「价格轴条带」和「价格 -> 容器内 y」换算出来，供图表快捷按钮定位。
 */
export function measurePriceAxis(
  host: HTMLElement,
  chartApi?: IChartWidgetApi | null,
  margin = 28,
): PriceAxisBox | null {
  const pane = measurePane(host, chartApi);
  if (!pane) return null;
  const frame = host.querySelector('iframe') ?? document.querySelector('iframe');
  const doc = frame?.contentDocument;
  if (!frame || !doc) return null;

  let canvas: HTMLCanvasElement | null = null;
  for (const item of doc.querySelectorAll('canvas')) {
    const rect = item.getBoundingClientRect();
    if (rect.width > 200 && rect.height > 200) {
      canvas = item;
      break;
    }
  }
  if (!canvas) return null;

  const frameRect = frame.getBoundingClientRect();
  const canvasRect = canvas.getBoundingClientRect();
  const hostRect = host.getBoundingClientRect();
  const paneTop = frameRect.top - hostRect.top + canvasRect.top;
  const paneRight = frameRect.left + canvasRect.left + canvasRect.width;

  return {
    top: paneTop,
    height: canvasRect.height,
    right: Math.max(hostRect.right - paneRight + 4, 4),
    yFor: (price) => {
      const coord = pane.coord(price);
      return coord == null ? null : paneTop + coord;
    },
    inAxis: (offsetX, offsetY) =>
      offsetX >= canvasRect.right - margin &&
      offsetX <= canvasRect.right + 80 &&
      offsetY >= canvasRect.top &&
      offsetY <= canvasRect.bottom,
    priceAtLocal: (clientY) => pane.priceAt(clientY - canvasRect.top),
  };
}

/**
 * 时间 -> 画布 x 的取样器。公开 API 只有 coordinateToTime（坐标 -> 时间），
 * 所以采样一条单调曲线再按时间插值；会话分布一帧要换算十几条时间，
 * 用这个函数只采样一次。超出可视范围时按首/末段线性外推，
 * 这样部分露出的会话也能算出边界（结果限制在 [-width, 2*width]）。
 */
export function timeMapper(
  chart: IChartWidgetApi | null | undefined,
  width: number,
): ((time: number) => number | null) | null {
  if (!chart || !(width > 0)) return null;
  const scale = (chart as unknown as ChartInternals).getTimeScale?.();
  const toTime = scale?.coordinateToTime;
  if (!toTime) return null;

  const samples: { x: number; t: number }[] = [];
  const steps = 48;
  for (let index = 0; index <= steps; index++) {
    const x = (index / steps) * width;
    let t: number | null = null;
    try {
      t = toTime.call(scale, x);
    } catch {
      t = null;
    }
    if (typeof t === 'number' && Number.isFinite(t)) samples.push({ x, t });
  }
  if (samples.length < 2) return null;

  const clampX = (x: number) => Math.max(-width, Math.min(width * 2, x));
  const first = samples[0];
  const last = samples[samples.length - 1];

  return (time: number) => {
    if (!Number.isFinite(time)) return null;
    if (time < first.t) {
      const b = samples[1];
      if (b.t === first.t) return first.x;
      return clampX(first.x + ((time - first.t) / (b.t - first.t)) * (b.x - first.x));
    }
    if (time > last.t) {
      const a = samples[samples.length - 2];
      if (last.t === a.t) return last.x;
      return clampX(last.x + ((time - last.t) / (last.t - a.t)) * (last.x - a.x));
    }
    for (let index = 1; index < samples.length; index++) {
      const a = samples[index - 1];
      const b = samples[index];
      const low = Math.min(a.t, b.t);
      const high = Math.max(a.t, b.t);
      if (time < low || time > high) continue;
      if (b.t === a.t) return a.x;
      return a.x + ((time - a.t) / (b.t - a.t)) * (b.x - a.x);
    }
    return null;
  };
}

/** 单次换算；内部走 timeMapper，行为与旧实现一致（含边界外推） */
export function timeToX(
  chart: IChartWidgetApi | null | undefined,
  time: number,
  width: number,
): number | null {
  return timeMapper(chart, width)?.(time) ?? null;
}
