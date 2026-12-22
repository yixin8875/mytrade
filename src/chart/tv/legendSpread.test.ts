import { afterEach, describe, expect, it } from 'vitest';
import { LEGEND_SPREAD_PLACEHOLDER, mountLegendSpread } from './legendSpread';

const SPREAD_ID = 'mytrade-legend-spread';

function legendHtml(): string {
  return `
    <div data-qa-id="legend">
      <div data-qa-id="legend-series-item">
        <span data-qa-id="legend-source-title">XAUUSD</span>
        <span data-qa-id="legend-source-interval">5</span>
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

afterEach(() => {
  document.body.innerHTML = '';
});

describe('mountLegendSpread', () => {
  it('把点差文本挂在主图图例行末尾', async () => {
    const { host, doc } = setup();
    const handle = mountLegendSpread(host, '点差 12');
    await flush();

    const item = doc.querySelector('[data-qa-id="legend-series-item"]') as HTMLElement;
    const span = spreadSpan(doc) as HTMLElement;
    expect(span.textContent).toBe('点差 12');
    expect(span.parentElement).toBe(item);
    expect(span.dataset.mytradeLegendSpread).toBe('true');
    expect(doc.getElementById('mytrade-legend-spread-style')).toBeTruthy();
    handle.dispose();
  });

  it('setText 更新文本，null 显示占位', async () => {
    const { host, doc } = setup();
    const handle = mountLegendSpread(host);
    await flush();

    expect(spreadSpan(doc)?.textContent).toBe(LEGEND_SPREAD_PLACEHOLDER);
    handle.setText('点差 25');
    expect(spreadSpan(doc)?.textContent).toBe('点差 25');
    handle.setText(null);
    expect(spreadSpan(doc)?.textContent).toBe(LEGEND_SPREAD_PLACEHOLDER);
    handle.dispose();
  });

  it('图例重绘后自动补回，且不产生重复节点', async () => {
    const { host, doc } = setup();
    const handle = mountLegendSpread(host, '点差 8');
    await flush();

    doc.body.innerHTML = legendHtml();
    await flush();

    expect(doc.querySelectorAll(`#${SPREAD_ID}`)).toHaveLength(1);
    expect(spreadSpan(doc)?.textContent).toBe('点差 8');
    handle.dispose();
  });

  it('图例稍后才出现时，出现后自动补挂', async () => {
    const { host, doc } = setup(null);
    const handle = mountLegendSpread(host, '点差 6');
    await flush();
    expect(spreadSpan(doc)).toBeNull();

    doc.body.innerHTML = legendHtml();
    await flush();

    expect(spreadSpan(doc)?.textContent).toBe('点差 6');
    handle.dispose();
  });

  it('dispose 后移除节点并停止补回', async () => {
    const { host, doc } = setup();
    const handle = mountLegendSpread(host, '点差 3');
    await flush();

    handle.dispose();
    expect(spreadSpan(doc)).toBeNull();

    doc.body.innerHTML = legendHtml();
    await flush();
    expect(spreadSpan(doc)).toBeNull();
  });
});
