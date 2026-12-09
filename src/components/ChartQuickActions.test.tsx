import { useState } from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GOLD_INFO } from '../replay/testUtils';
import { useApp } from '../store/useApp';
import type { DraftOrder, Quote } from '../gateway/types';
import type { IChartWidgetApi } from '../../public/charting_library/charting_library';

const mocks = vi.hoisted(() => ({ measurePriceAxis: vi.fn() }));

vi.mock('./ChartChips', () => ({
  measurePriceAxis: mocks.measurePriceAxis,
}));

import { ChartQuickActions } from './ChartQuickActions';

const QUOTE: Quote = {
  symbol: 'XAUUSD',
  bid: 3980,
  ask: 3980.2,
  time: 1_700_000_000,
  timeMs: 1_700_000_000_000,
};

function draft(overrides: Partial<DraftOrder> = {}): DraftOrder {
  return {
    active: false,
    symbol: '',
    side: 'buy',
    type: 'limit',
    price: 0,
    sl: null,
    tp: null,
    volume: 0.01,
    ...overrides,
  };
}

/** y → 价格：y=300 时 3742.00，落在买价下方 */
function priceAxisBox() {
  return {
    top: 42,
    height: 857,
    right: 64,
    inAxis: (x: number, y: number) => x > 671 && y >= 42 && y <= 899,
    priceAtLocal: (y: number) => 4000 - (y - 42),
    yFor: (price: number) => 42 + (4000 - price),
  };
}

const hosts: HTMLElement[] = [];

/**
 * 父组件持有 spot：原生「+」点击后传价格，菜单自己 onClose 时清空。
 * 这样测试跑的就是 ChartPanel 的真实数据流。
 */
function setup(price: number | null) {
  const host = document.createElement('div');
  const frame = document.createElement('iframe');
  host.append(frame);
  document.body.append(host);
  hosts.push(host);

  const hostRef = { current: host };
  const chart = {} as IChartWidgetApi;

  function Harness() {
    const [spot, setSpot] = useState(price == null ? null : { price });
    return (
      <ChartQuickActions
        chart={chart}
        host={hostRef}
        onClose={() => setSpot(null)}
        spot={spot}
        symbol="XAUUSD"
      />
    );
  }

  const view = render(<Harness />);
  return { host, doc: frame.contentDocument!, ...view };
}

beforeEach(() => {
  mocks.measurePriceAxis.mockReset();
  mocks.measurePriceAxis.mockImplementation(() => priceAxisBox());
  useApp.setState({
    page: 'trade',
    symbols: [GOLD_INFO],
    symbol: 'XAUUSD',
    quote: QUOTE,
    draft: draft(),
    alertsOpen: false,
    calendarOpen: false,
    alertPrefill: null,
    ticketOpen: false,
    toast: null,
  });
});

afterEach(() => {
  while (hosts.length) hosts.pop()!.remove();
});

describe('ChartQuickActions', () => {
  it('原生「+」给价格后，按价格轴位置弹出菜单', async () => {
    setup(3742);

    expect(await screen.findByText('XAUUSD · 3742.00')).toBeInTheDocument();
    expect(screen.getByText('以 3742.00 在 XAUUSD 添加警报')).toBeInTheDocument();
    expect(screen.getByText('买入 0.01 XAUUSD @ 3742.00 限价')).toBeInTheDocument();
    expect(screen.getByText('卖出 0.01 XAUUSD @ 3742.00 停损')).toBeInTheDocument();
    expect(screen.getByText('Alt+A')).toBeInTheDocument();
    expect(screen.getByText('Alt+Shift+B')).toBeInTheDocument();
    expect(screen.getByText('Alt+Shift+S')).toBeInTheDocument();

    // 3742 对应 y=300，菜单锚点贴在「+」的 20px 高度中间
    const trigger = document.querySelector('[data-slot="menu-trigger"]') as HTMLElement;
    expect(trigger.style.top).toBe('290px');
    expect(trigger.style.right).toBe('64px');
  });

  it('点「买入」只预填草稿并打开下单区，同时收起菜单', async () => {
    setup(3742);
    await userEvent.click(await screen.findByText('买入 0.01 XAUUSD @ 3742.00 限价'));

    const state = useApp.getState();
    expect(state.draft).toEqual(
      draft({ active: true, symbol: 'XAUUSD', side: 'buy', type: 'limit', price: 3742 }),
    );
    expect(state.ticketOpen).toBe(true);
    expect(state.toast).toMatchObject({ kind: 'info' });
    await waitFor(() =>
      expect(screen.queryByText('XAUUSD · 3742.00')).not.toBeInTheDocument(),
    );
  });

  it('点「添加价格警报」打开面板并写入预填', async () => {
    setup(3742);
    await userEvent.click(await screen.findByText('以 3742.00 在 XAUUSD 添加警报'));

    const state = useApp.getState();
    expect(state.alertsOpen).toBe(true);
    expect(state.alertPrefill).toEqual({
      symbol: 'XAUUSD',
      price: 3742,
      kind: 'below',
      nonce: 1,
    });
    expect(state.draft.active).toBe(false);
  });

  it('点图表内部会收起（iframe 内的点击不会冒泡到父文档）', async () => {
    const { doc } = setup(3742);
    expect(await screen.findByText('XAUUSD · 3742.00')).toBeInTheDocument();

    act(() => {
      doc.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    await waitFor(() =>
      expect(screen.queryByText('XAUUSD · 3742.00')).not.toBeInTheDocument(),
    );
  });

  it('告警 / 日历面板打开时不显示', async () => {
    useApp.setState({ alertsOpen: true });
    setup(3742);
    await waitFor(() =>
      expect(screen.queryByText('XAUUSD · 3742.00')).not.toBeInTheDocument(),
    );

    useApp.setState({ alertsOpen: false, calendarOpen: true });
    await waitFor(() =>
      expect(screen.queryByText('XAUUSD · 3742.00')).not.toBeInTheDocument(),
    );
  });

  it('量不到价格轴时收起，不把菜单弹到错误位置', async () => {
    mocks.measurePriceAxis.mockImplementation(() => null);
    setup(3742);

    await waitFor(() =>
      expect(screen.queryByText('XAUUSD · 3742.00')).not.toBeInTheDocument(),
    );
  });

  it('不再由 iframe 悬停触发：没有原生「+」的价格就不弹', async () => {
    const { doc } = setup(null);

    act(() => {
      doc.dispatchEvent(
        new MouseEvent('mousemove', { bubbles: true, clientX: 700, clientY: 300 }),
      );
    });
    await new Promise((resolve) => setTimeout(resolve, 120));

    expect(screen.queryByLabelText('图表快捷操作')).not.toBeInTheDocument();
    expect(screen.queryByText('XAUUSD · 3742.00')).not.toBeInTheDocument();
  });
});
