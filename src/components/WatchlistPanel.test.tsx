import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { gateway } from '../gateway/client';
import type { SymbolInfo, WatchlistRow } from '../gateway/types';
import { useApp } from '../store/useApp';
import { GOLD_INFO } from '../replay/testUtils';
import { WatchlistPanel } from './WatchlistPanel';

const SYMBOLS: SymbolInfo[] = [
  { ...GOLD_INFO, name: 'XAUUSD', description: 'Gold' },
  { ...GOLD_INFO, name: 'EURUSD', description: 'Euro vs US Dollar' },
  { ...GOLD_INFO, name: 'GBPUSD', description: 'Pound vs US Dollar' },
] as SymbolInfo[];

const ROWS: WatchlistRow[] = [
  {
    symbol: 'XAUUSD',
    description: 'Gold',
    digits: 2,
    point: 0.01,
    bid: 2000,
    ask: 2000.5,
    spreadPoints: 50,
    changePct: 1.25,
    hasPosition: true,
  },
  {
    symbol: 'EURUSD',
    description: 'Euro vs US Dollar',
    digits: 5,
    point: 0.00001,
    bid: 1.085,
    ask: 1.0852,
    spreadPoints: 20,
    changePct: -0.4,
    hasPosition: false,
  },
];

function reset() {
  window.localStorage.clear();
  useApp.setState({
    conn: 'open',
    symbols: SYMBOLS,
    symbol: 'XAUUSD',
    watchlist: ['XAUUSD', 'EURUSD'],
    watchRows: ROWS,
    orders: [],
    watchColumnOpen: true,
  });
  vi.spyOn(gateway, 'call').mockImplementation((async (method: string) => {
    if (method === 'watchlist.get') return ROWS;
    return [];
  }) as never);
}

describe('WatchlistPanel', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    reset();
  });

  it('以表格显示自选品种的买卖价与涨跌', () => {
    render(<WatchlistPanel />);

    expect(screen.getByText('XAUUSD')).toBeInTheDocument();
    expect(screen.getByText('2000.00')).toBeInTheDocument();
    expect(screen.getByText('1.08500')).toBeInTheDocument();
    expect(screen.getByText('+1.25%')).toBeInTheDocument();
  });

  it('搜索只保留匹配的品种', async () => {
    const user = userEvent.setup();
    render(<WatchlistPanel />);

    await user.type(screen.getByLabelText('搜索自选品种'), 'EUR');

    expect(screen.queryByText('XAUUSD')).not.toBeInTheDocument();
    expect(screen.getByText('EURUSD')).toBeInTheDocument();
  });

  it('持仓中筛选只保留有持仓的品种', async () => {
    const user = userEvent.setup();
    render(<WatchlistPanel />);

    await user.click(screen.getByRole('button', { name: '持仓中' }));

    expect(screen.getByText('XAUUSD')).toBeInTheDocument();
    expect(screen.queryByText('EURUSD')).not.toBeInTheDocument();
  });

  it('点击行切换图表品种', async () => {
    const user = userEvent.setup();
    render(<WatchlistPanel />);

    await user.click(screen.getByText('EURUSD'));

    expect(useApp.getState().symbol).toBe('EURUSD');
  });

  it('每行是可用键盘聚焦的原生按钮，并标出当前品种', () => {
    render(<WatchlistPanel />);

    const row = screen.getByRole('button', { name: '切换到 XAUUSD' });
    expect(row.tagName).toBe('BUTTON');
    expect(row.tabIndex).toBe(0);
    expect(row).toHaveAttribute('aria-current', 'true');
    expect(screen.getByRole('button', { name: '切换到 EURUSD' })).not.toHaveAttribute(
      'aria-current',
    );
  });

  it('添加菜单可按代码或名称筛选后加入自选', async () => {
    const user = userEvent.setup();
    render(<WatchlistPanel />);

    await user.click(screen.getByRole('button', { name: '添加自选品种' }));
    const input = screen.getByLabelText('搜索可添加品种');

    // 已在自选里的品种不出现（行上的「从自选移除」按钮不算候选）
    expect(screen.queryByRole('button', { name: /^XAUUSD/ })).not.toBeInTheDocument();
    // 按代码筛选，名称也能看到，方便确认
    await user.type(input, 'gbp');
    expect(screen.getByText('Pound vs US Dollar')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^GBPUSD/ }));

    expect(useApp.getState().watchlist).toContain('GBPUSD');
    expect(screen.queryByLabelText('搜索可添加品种')).not.toBeInTheDocument();
  });

  it('添加菜单没有匹配项时给出提示', async () => {
    const user = userEvent.setup();
    render(<WatchlistPanel />);

    await user.click(screen.getByRole('button', { name: '添加自选品种' }));
    await user.type(screen.getByLabelText('搜索可添加品种'), 'ZZZ');

    expect(screen.getByText('没有匹配的品种')).toBeInTheDocument();
  });

  it('可以收起行情列', async () => {
    const user = userEvent.setup();
    render(<WatchlistPanel />);

    await user.click(screen.getByRole('button', { name: '收起行情列' }));

    expect(useApp.getState().watchColumnOpen).toBe(false);
  });

  it('本地自选为空时先从网关副本恢复，不用可见品种覆盖', async () => {
    useApp.setState({ watchlist: [] });
    render(<WatchlistPanel />);

    await waitFor(() => expect(useApp.getState().watchlist).toEqual(['XAUUSD', 'EURUSD']));

    expect(gateway.call).toHaveBeenCalledWith('watchlist.get', {});
    expect(gateway.call).not.toHaveBeenCalledWith('watchlist.set', expect.anything());
  });

  it('网关里也没有自选时才用可见品种补默认列表', async () => {
    vi.mocked(gateway.call).mockImplementation((async (method: string) => {
      if (method === 'watchlist.get') return [];
      return [];
    }) as never);
    useApp.setState({ watchlist: [] });
    render(<WatchlistPanel />);

    await waitFor(() =>
      expect(useApp.getState().watchlist).toEqual(['XAUUSD', 'EURUSD', 'GBPUSD']),
    );
    expect(gateway.call).toHaveBeenCalledWith('watchlist.set', {
      symbols: ['XAUUSD', 'EURUSD', 'GBPUSD'],
    });
  });
});
