/**
 * 把实时买价 / 卖价 / 点差挂到主图的原生图例里。
 *
 * TradingView 的图例只渲染品种信息和 OHLC，没有报价字段；图例在 same-origin
 * iframe 里且会随品种/指标重绘，所以沿用 headerAlert 的做法：按库自带的
 * `data-qa-id` 找到图例行，挂一个文本节点，并由 watchChartFrame 在重绘后补回。
 */
import { watchChartFrame } from './chartFrame';

const ID = 'mytrade-legend-spread';
const STYLE_ID = 'mytrade-legend-spread-style';

export const LEGEND_SPREAD_PLACEHOLDER = '点差 —';
/** 与图上的 Ask 红线、Bid 蓝线同色 */
const BID_COLOR = '#1f5fd6';
const ASK_COLOR = '#c2413a';

export interface LegendQuote {
  /** 已格式化的买价（Bid）；缺数据显示 — */
  bid: string | null;
  /** 已格式化的卖价（Ask）；缺数据显示 — */
  ask: string | null;
  /** 完整点差文本，如「点差 48」 */
  spread: string;
}

export interface LegendSpreadHandle {
  /** 更新买价/卖价/点差；传 null 显示占位 */
  setQuote(quote: Partial<LegendQuote> | null): void;
  dispose(): void;
}

type Quote = {
  bid: string | null;
  ask: string | null;
  spread: string;
};

function normalize(quote: Partial<LegendQuote> | null | undefined): Quote {
  return {
    bid: quote?.bid ?? null,
    ask: quote?.ask ?? null,
    spread: quote?.spread || LEGEND_SPREAD_PLACEHOLDER,
  };
}

function ensureStyle(doc: Document): void {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = [
    `#${ID}{position:static;display:inline-flex;flex:0 0 auto;align-items:center;height:24px;`,
    'margin:0 0 0 8px;padding:0 4px;white-space:nowrap;pointer-events:none;',
    'font:500 12px/18px ui-sans-serif,system-ui,sans-serif;font-variant-numeric:tabular-nums;',
    'color:var(--color-content-primary-neutral-normal,#787b86)}',
  ].join('');
  (doc.head ?? doc.documentElement).appendChild(style);
}

function makePart(doc: Document, part: string, text: string): HTMLSpanElement {
  const el = doc.createElement('span');
  el.setAttribute('data-part', part);
  el.textContent = text;
  return el;
}

function buildSpan(doc: Document): HTMLElement {
  const span = doc.createElement('span');
  span.id = ID;
  span.setAttribute('data-mytrade-legend-spread', 'true');

  const bid = makePart(doc, 'bid', '买价 ');
  const bidValue = doc.createElement('span');
  bidValue.setAttribute('data-part', 'bid-value');
  bidValue.style.color = BID_COLOR;
  bid.appendChild(bidValue);

  const ask = makePart(doc, 'ask', '卖价 ');
  const askValue = doc.createElement('span');
  askValue.setAttribute('data-part', 'ask-value');
  askValue.style.color = ASK_COLOR;
  ask.appendChild(askValue);

  span.append(
    bid,
    makePart(doc, 'sep', ' · '),
    ask,
    makePart(doc, 'sep', ' · '),
    makePart(doc, 'spread', LEGEND_SPREAD_PLACEHOLDER),
  );
  return span;
}

function ensureSpan(doc: Document): HTMLElement | null {
  const legend = doc.querySelector('[data-qa-id="legend"]');
  if (!legend) return null;
  ensureStyle(doc);
  const existing = doc.getElementById(ID);
  if (existing) return existing;
  const series = legend.querySelector('[data-qa-id="legend-series-item"]') ?? legend;
  const span = buildSpan(doc);
  series.appendChild(span);
  return span;
}

/**
 * 图例标题行还有空位时，把报价绝对定位到标题右侧同一行（高于浮动工具条）；
 * 图幅太窄放不下时退回图例行末尾流式换行，避免占满标题行或被裁切。
 */
function placeSpan(span: HTMLElement): void {
  const series = span.parentElement;
  const titleRow = series?.firstElementChild;
  if (!series || !titleRow || titleRow === span) return;
  const titleWidth = titleRow.getBoundingClientRect().width;
  const spanWidth = span.getBoundingClientRect().width;
  if (titleWidth > 0 && titleWidth + 4 + spanWidth <= series.clientWidth) {
    series.style.position = 'relative';
    span.style.position = 'absolute';
    span.style.top = '0';
    span.style.left = `${Math.ceil(titleWidth) + 4}px`;
    span.style.marginInlineStart = '0';
    span.style.paddingInline = '0';
  } else {
    span.style.position = '';
    span.style.top = '';
    span.style.left = '';
    span.style.marginInlineStart = '';
    span.style.paddingInline = '';
    series.style.position = '';
  }
}

export function mountLegendSpread(
  host: HTMLElement | null | undefined,
  initial: Partial<LegendQuote> | null = null,
): LegendSpreadHandle {
  let quote = normalize(initial);
  let disposed = false;

  const render = (doc: Document): void => {
    if (disposed) return;
    const span = ensureSpan(doc);
    if (!span) return;
    const setPart = (part: string, text: string) => {
      const el = span.querySelector(`[data-part="${part}"]`);
      if (el && el.textContent !== text) el.textContent = text;
    };
    setPart('bid-value', quote.bid ?? '—');
    setPart('ask-value', quote.ask ?? '—');
    setPart('spread', quote.spread);
    placeSpan(span);
  };

  const stopFrame = watchChartFrame(host, (doc) => {
    if (doc) render(doc);
  });

  return {
    setQuote(next) {
      quote = normalize(next);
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
