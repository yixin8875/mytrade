/**
 * 把实时点差挂到主图的原生图例里。
 *
 * TradingView 的图例只渲染品种信息和 OHLC，没有点差字段；图例在 same-origin
 * iframe 里且会随品种/指标重绘，所以沿用 headerAlert 的做法：按库自带的
 * `data-qa-id` 找到图例行，挂一个文本节点，并由 watchChartFrame 在重绘后补回。
 */
import { watchChartFrame } from './chartFrame';

const ID = 'mytrade-legend-spread';
const STYLE_ID = 'mytrade-legend-spread-style';

export const LEGEND_SPREAD_PLACEHOLDER = '点差 —';

export interface LegendSpreadHandle {
  /** 更新点差文本；传 null 显示占位 */
  setText(text: string | null): void;
  dispose(): void;
}

function ensureStyle(doc: Document): void {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = [
    `#${ID}{display:inline-flex;align-items:center;flex:0 0 auto;height:24px;`,
    'margin-inline-start:8px;padding-inline:4px;white-space:nowrap;pointer-events:none;',
    'font:500 12px/18px ui-sans-serif,system-ui,sans-serif;font-variant-numeric:tabular-nums;',
    'color:var(--color-content-primary-neutral-normal,#787b86)}',
  ].join('');
  (doc.head ?? doc.documentElement).appendChild(style);
}

function ensureSpan(doc: Document, text: string): HTMLElement | null {
  const legend = doc.querySelector('[data-qa-id="legend"]');
  if (!legend) return null;
  ensureStyle(doc);
  const existing = doc.getElementById(ID);
  if (existing) return existing;
  const series = legend.querySelector('[data-qa-id="legend-series-item"]') ?? legend;
  const span = doc.createElement('span');
  span.id = ID;
  span.setAttribute('data-mytrade-legend-spread', 'true');
  span.textContent = text;
  series.appendChild(span);
  return span;
}

export function mountLegendSpread(
  host: HTMLElement | null | undefined,
  initial: string | null = null,
): LegendSpreadHandle {
  let text = initial ?? LEGEND_SPREAD_PLACEHOLDER;
  let disposed = false;

  const render = (doc: Document): void => {
    if (disposed) return;
    const span = ensureSpan(doc, text);
    if (span && span.textContent !== text) span.textContent = text;
  };

  const stopFrame = watchChartFrame(host, (doc) => {
    if (doc) render(doc);
  });

  return {
    setText(next) {
      text = next ?? LEGEND_SPREAD_PLACEHOLDER;
      if (disposed) return;
      try {
        const doc = host?.querySelector('iframe')?.contentDocument;
        if (doc) render(doc);
      } catch {
        /* iframe 正在销毁或跨文档访问失败时，等下一次重绘再补 */
      }
    },
    dispose() {
      disposed = true;
      stopFrame();
      try {
        host?.querySelector('iframe')?.contentDocument?.getElementById(ID)?.remove();
      } catch {
        /* 图表已销毁时文档可能不可访问 */
      }
    },
  };
}
