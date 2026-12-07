import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { gateway } from '../gateway/client';
import { useApp } from '../store/useApp';
import { DisciplineView } from './DisciplineView';
import { InsightsView } from './InsightsView';
import { RecordsView } from './RecordsView';

type CallImpl = (
  method: string,
  params?: Record<string, unknown>,
  timeoutMs?: number,
) => Promise<unknown>;

function resetApp() {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  useApp.setState({
    page: 'records',
    conn: 'closed',
    account: null,
    health: null,
    symbols: [],
    recordsTab: 'list',
    insightsTab: 'reports',
    disciplineTab: 'strategy',
    journalFocus: null,
    journalFilter: {},
    journalDays: null,
    statsScope: { mode: 'current', logins: [] },
    toast: null,
  });
}

function mockGateway(
  options: {
    missed?: unknown[];
    adherence?: unknown;
    calendarWeeks?: unknown[];
    dayRecords?: unknown[];
  } = {},
) {
  const impl: CallImpl = (method) => {
    if (method === 'journal.stats') return Promise.resolve({});
    if (method === 'journal.list') return Promise.resolve([]);
    if (method === 'diary.calendar') {
      return Promise.resolve({
        month: '2026-11',
        today: '2026-11-15',
        timezoneOffsetMin: 480,
        weeks: options.calendarWeeks ?? [],
        summary: null,
      });
    }
    if (method === 'diary.day') {
      return Promise.resolve({
        date: '2026-11-15',
        summary: {
          net: 0,
          trades: 0,
          wins: 0,
          losses: 0,
          r: null,
          rTrades: 0,
          winRate: null,
          expectancy: null,
          avgR: null,
          totalR: 0,
          avgDurationSec: 0,
          tradingDays: 0,
          winDays: 0,
          lossDays: 0,
          dayWinRate: null,
          bestDay: null,
          worstDay: null,
        },
        records: options.dayRecords ?? [],
        note: { day: '2026-11-15', note: '', mood: null, tags: [], replaySessionId: null },
        templates: [],
        playbooks: [],
        timezoneOffsetMin: 480,
      });
    }
    if (method === 'review.trades') {
      return Promise.resolve({
        days: 180,
        start: '2026-08-19',
        end: '2026-11-15',
        timezoneOffsetMin: 480,
        trades: [],
      });
    }
    if (method === 'strategy.list') return Promise.resolve({ playbooks: [] });
    if (method === 'strategy.adherence') {
      return Promise.resolve(options.adherence ?? { books: [] });
    }
    if (method === 'missed.list') {
      return Promise.resolve({ missed: options.missed ?? [], summary: null });
    }
    if (method === 'routine.day') {
      return Promise.resolve({ date: '2026-11-15', items: [], total: 0, done: 0 });
    }
    if (method === 'routine.heatmap') return Promise.resolve({ weeks: [], days: [] });
    if (method === 'routine.list') return Promise.resolve({ routines: [] });
    return Promise.resolve([]);
  };
  return vi.spyOn(gateway, 'call').mockImplementation(impl as unknown as typeof gateway.call);
}

describe('RecordsView', () => {
  beforeEach(resetApp);

  it('默认挂载交易日志，切到盈亏日历后两个面板都保留', async () => {
    mockGateway();
    const user = userEvent.setup();
    render(<RecordsView />);

    expect(useApp.getState().recordsTab).toBe('list');
    expect(screen.getByRole('tab', { name: '交易日志' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.getByRole('heading', { name: '交易日志' })).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: '盈亏日历' }));

    expect(useApp.getState().recordsTab).toBe('calendar');
    const journal = screen.getByRole('heading', { name: '交易日志' });
    const diary = screen.getByRole('heading', { name: '盈亏日历' });
    // keep-alive：两个面板都还在 DOM 里，只有非当前页签被 hidden 包裹
    expect(journal.closest('.hidden')).not.toBeNull();
    expect(diary.closest('.hidden')).toBeNull();
  });

  it('全部账户时日历请求携带 scope，切换后显示范围标记', async () => {
    useApp.setState({ statsScope: { mode: 'all', logins: [] } });
    const call = mockGateway();
    const user = userEvent.setup();
    render(<RecordsView />);

    await user.click(screen.getByRole('tab', { name: '盈亏日历' }));

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('diary.calendar', {
        month: expect.any(String),
        scope: { mode: 'all', logins: [] },
      });
    });
    expect(
      screen.getAllByRole('button', { name: /统计范围：全部账户/ }).length,
    ).toBeGreaterThan(0);
  });

  it('盈亏日历的格子保留两位小数，不做四舍五入', async () => {
    mockGateway({
      calendarWeeks: [
        {
          total: 0,
          days: [
            {
              date: '2026-11-02',
              net: 46.71,
              trades: 3,
              wins: 2,
              losses: 1,
              r: 1.2,
              rTrades: 2,
            },
            null,
            null,
            null,
            null,
            null,
            null,
          ],
        },
      ],
    });
    const user = userEvent.setup();
    render(<RecordsView />);

    await user.click(screen.getByRole('tab', { name: '盈亏日历' }));

    expect(await screen.findByText('+46.71')).toBeInTheDocument();
    expect(screen.queryByText('+47')).not.toBeInTheDocument();
  });

  it('日明细按后端给的有效偏移显示时间', async () => {
    mockGateway({
      calendarWeeks: [
        {
          total: 0,
          days: [
            {
              date: '2026-11-27',
              net: 152.85,
              trades: 1,
              wins: 1,
              losses: 0,
              r: null,
              rTrades: 0,
            },
            null,
            null,
            null,
            null,
            null,
            null,
          ],
        },
      ],
      dayRecords: [
        {
          position_id: 19990052,
          login: 504084045,
          symbol: 'USTEC',
          side: 'buy',
          volume: 1,
          entry_price: 1,
          exit_price: 2,
          profit: 152.85,
          swap: 0,
          commission: 0,
          open_time: 1795786967,
          close_time: 1795797259,
          duration_sec: 600,
          mfe: 152.85,
          mae: -1,
          tag: null,
          closed_by: 'manual',
          risk: null,
          risk_source: null,
          server_offset: null,
          serverOffset: 7200,
          r: null,
          annotation: null,
        },
      ],
    });
    const user = userEvent.setup();
    render(<RecordsView />);

    await user.click(screen.getByRole('tab', { name: '盈亏日历' }));
    await user.click(await screen.findByRole('button', { name: /^27/ }));

    expect(await screen.findByText('22:34')).toBeInTheDocument();
    expect(screen.queryByText('00:34')).not.toBeInTheDocument();
  });
});

describe('InsightsView', () => {
  beforeEach(resetApp);

  it('默认挂载报表，切到绩效后两个页签都保留且只取一次 review.trades', async () => {
    const call = mockGateway();
    const user = userEvent.setup();
    render(<InsightsView />);

    expect(useApp.getState().insightsTab).toBe('reports');
    expect(screen.getByRole('tab', { name: '报表' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('heading', { name: '统计报表' })).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: '绩效' }));

    expect(useApp.getState().insightsTab).toBe('review');
    expect(screen.getByRole('heading', { name: '绩效趋势' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '深度分析' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '统计报表' })).toBeInTheDocument();

    const reviews = call.mock.calls.filter(([method]) => method === 'review.trades');
    expect(reviews).toHaveLength(1);
  });
});

describe('DisciplineView', () => {
  beforeEach(resetApp);

  it('默认挂载策略手册，点错过机会切换页签', async () => {
    mockGateway();
    const user = userEvent.setup();
    render(<DisciplineView />);

    expect(useApp.getState().disciplineTab).toBe('strategy');
    expect(screen.getByRole('tab', { name: '策略手册' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.getByRole('heading', { name: '策略手册' })).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: '错过机会' }));

    expect(useApp.getState().disciplineTab).toBe('missed');
    expect(screen.getByRole('heading', { name: '错过机会' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '策略手册' })).toBeInTheDocument();
  });

  it('全部账户时遵守度请求携带 scope 并显示范围标记', async () => {
    useApp.setState({ statsScope: { mode: 'all', logins: [] } });
    const call = mockGateway();
    render(<DisciplineView />);

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('strategy.adherence', {
        days: 90,
        scope: { mode: 'all', logins: [] },
      });
    });
    expect(
      screen.getAllByRole('button', { name: /统计范围：全部账户/ }).length,
    ).toBeGreaterThan(0);
  });

  it('全部账户时显示按账户遵守度只读卡片', async () => {
    useApp.setState({ statsScope: { mode: 'all', logins: [] } });
    mockGateway({
      adherence: {
        days: 90,
        timezoneOffsetMin: 480,
        books: [],
        accounts: [
          {
            login: 111,
            accountLabel: '主账户',
            currency: 'USD',
            timezoneKnown: true,
            books: 1,
            total: 3,
            evaluated: 2,
            possible: 4,
            rate: 0.5,
            followed: {},
            broken: {},
            unassessed: 1,
            preTrade: {},
          },
        ],
      },
    });
    render(<DisciplineView />);

    expect(await screen.findByText('按账户遵守度')).toBeInTheDocument();
    expect(screen.getByText('主账户')).toBeInTheDocument();
    expect(screen.getByText(/3 笔关联 · 已评估 2 笔/)).toBeInTheDocument();
  });

  it('全部账户时错过机会携带 scope，其他账户记录只读', async () => {
    useApp.setState({ statsScope: { mode: 'all', logins: [] } });
    const call = mockGateway({
      missed: [
        {
          id: 7,
          symbol: 'EURUSD',
          side: 'buy',
          observedAt: 1793701800,
          entryPrice: null,
          sl: null,
          tp: null,
          playbookId: null,
          note: '',
          sim: null,
          createdAt: 1793701800,
          updatedAt: 1793701800,
          login: 222,
          accountLabel: '副账户',
          serverOffset: null,
          accountCurrent: false,
        },
      ],
    });
    const user = userEvent.setup();
    render(<DisciplineView />);

    await user.click(screen.getByRole('tab', { name: '错过机会' }));

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('missed.list', {
        scope: { mode: 'all', logins: [] },
      });
    });
    expect(await screen.findByText('副账户')).toBeInTheDocument();
    expect(screen.getByText('其他账户只读')).toBeInTheDocument();
  });
});
