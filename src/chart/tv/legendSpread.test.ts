import { afterEach, describe, expect, it } from 'vitest';
import { LEGEND_SPREAD_PLACEHOLDER, mountLegendSpread } from './legendSpread';

const SPREAD_ID = 'mytrade-legend-spread';
const PLACEHOLDER_TEXT = `买价 — · 卖价 — · ${LEGEND_SPREAD_PLACEHOLDER}`;

function legendHtml(): string {
  return `
    <div data-qa-id="legend">
      <div data-qa-id="legend-series-item">
        <div class="noWrap">
          <div data-qa-id="legend-titles">
            <span data-qa-id="legend-source-title">XAUUSD</span>
            <span data-qa-id="legend-source-interval">5</span>
          </div>
        </div>
        <div class="valuesWrapper">开=1 高=2 低=0 收=1</div>
      </div>
      <div data-qa-id="legend-sources-wrapper"></div>
    </div>`;
}

function setup(html: string | null = legendHtml()) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const iframe = document.createElement('iframe');
  host.appendChild(iframe);
  const doc = iframe.contentDocument as Document;
  doc.body.innerHTML = html ?? '';
  return { host, doc };
}

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

function spreadSpan(doc: Document): HTMLElement | null {
  return doc.getElementById(SPREAD_ID);
}

function part(doc: Document, name: string): HTMLElement | null {
  return doc.querySelector(`#${SPREAD_ID} [data-part="${name}"]`);
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('mountLegendSpread', () => {
  it('把买价/卖价/点差挂在主图图例行末尾，买价蓝、卖价红', async () => {
    const { host, doc } = setup();
    const handle = mountLegendSpread(host, {
      bid: '3587.11',
      ask: '3587.59',
      spread: '点差 48',
    });
    await flush();

    const item = doc.querySelector('[data-qa-id="legend-series-item"]') as HTMLElement;
    const span = spreadSpan(doc) as HTMLElement;
    expect(span.textContent).toBe('买价 3587.11 · 卖价 3587.59 · 点差 48');
    expect(span.parentElement).toBe(item);
    expect(span.dataset.mytradeLegendSpread).toBe('true');
    expect(doc.getElementById('mytrade-legend-spread-style')).toBeTruthy();

    const bidValue = part(doc, 'bid-value') as HTMLElement;
    const askValue = part(doc, 'ask-value') as HTMLElement;
    expect(bidValue.textContent).toBe('3587.11');
    expect(askValue.textContent).toBe('3587.59');
    expect(bidValue.style.color).toBeTruthy();
    expect(askValue.style.color).toBeTruthy();
    expect(bidValue.style.color).not.toBe(askValue.style.color);
    handle.dispose();
  });

  it('setQuote 更新报价，null 显示占位', async () => {
    const { host, doc } = setup();
    const handle = mountLegendSpread(host);
    await flush();

    expect(spreadSpan(doc)?.textContent).toBe(PLACEHOLDER_TEXT);
    handle.setQuote({ bid: '1.08345', ask: '1.08352', spread: '点差 7' });
    expect(spreadSpan(doc)?.textContent).toBe('买价 1.08345 · 卖价 1.08352 · 点差 7');
    handle.setQuote({ bid: null, ask: null, spread: '点差 —' });
    expect(spreadSpan(doc)?.textContent).toBe(PLACEHOLDER_TEXT);
    expect(part(doc, 'bid-value')?.textContent).toBe('—');
    handle.dispose();
  });

  it('图例重绘后自动补回，且不产生重复节点', async () => {
    const { host, doc } = setup();
    const handle = mountLegendSpread(host, { bid: '10', ask: '11', spread: '点差 8' });
    await flush();

    doc.body.innerHTML = legendHtml();
    await flush();

    expect(doc.querySelectorAll(`#${SPREAD_ID}`)).toHaveLength(1);
    expect(spreadSpan(doc)?.textContent).toBe('买价 10 · 卖价 11 · 点差 8');
    handle.dispose();
  });

  it('图例稍后才出现时，出现后自动补挂', async () => {
    const { host, doc } = setup(null);
    const handle = mountLegendSpread(host, { bid: '10', ask: '11', spread: '点差 6' });
    await flush();
    expect(spreadSpan(doc)).toBeNull();

    doc.body.innerHTML = legendHtml();
    await flush();

    expect(spreadSpan(doc)?.textContent).toBe('买价 10 · 卖价 11 · 点差 6');
    handle.dispose();
  });

  it('dispose 后移除节点并停止补回', async () => {
    const { host, doc } = setup();
    const handle = mountLegendSpread(host, { bid: '10', ask: '11', spread: '点差 3' });
    await flush();

    handle.dispose();
    expect(spreadSpan(doc)).toBeNull();

    doc.body.innerHTML = legendHtml();
    await flush();
    expect(spreadSpan(doc)).toBeNull();
  });
});
