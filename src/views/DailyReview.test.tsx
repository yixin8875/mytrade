import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { gateway } from '../gateway/client';
import { useApp } from '../store/useApp';
import type {
  DailyReviewList,
  DailyReviewMetrics,
  DailyReviewPreview,
} from '../gateway/types';
import { DailyReviewCard } from './DailyReview';

const DAY = '2026-11-30';

function metrics(overrides: Partial<DailyReviewMetrics> = {}): DailyReviewMetrics {
  return {
    trades: 4,
    wins: 3,
    losses: 1,
    winRate: 75,
    netPnl: 100,
    avgR: 0.5,
    totalR: 2,
    maxDrawdownR: 0.5,
    rCoverage: 4,
    maxFloatingLoss: -80,
    orders: 5,
    rejected: 1,
    avgSpread: 1.2,
    avgSlippage: 0.2,
    discipline: {
      attempts: 2,
      passed: 1,
      overridden: 0,
      skipped: 0,
      pending: 1,
      blocked: 1,
      incomplete: 0,
      completionRate: 1,
      overrideRate: 0,
    },
    routines: {
      total: 2,
      done: 1,
      rate: 0.5,
      postTotal: 1,
      postDone: 1,
      postRate: 1,
    },
    ...overrides,
  };
}

function preview(overrides: Partial<DailyReviewPreview> = {}): DailyReviewPreview {
  return {
    day: DAY,
    today: DAY,
    editable: true,
    metrics: metrics(),
    review: null,
    ...overrides,
  };
}

function reviewList(reviews: DailyReviewList['reviews'] = []): DailyReviewList {
  return { days: 7, today: DAY, reviews };
}

function resetApp() {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  useApp.setState({ conn: 'open', toast: null });
}

function mockGateway(values: Record<string, unknown>) {
  return vi
    .spyOn(gateway, 'call')
    .mockImplementation(((method: string) =>
      Promise.resolve(method in values ? values[method] : null)) as typeof gateway.call);
}

describe('DailyReviewCard', () => {
  beforeEach(resetApp);

  it('加载当天指标与历史，保存前保持禁用', async () => {
    const spy = mockGateway({
      'daily.review.preview': preview(),
      'daily.review.list': reviewList(),
    });
    render(<DailyReviewCard date={DAY} onSelectDay={() => {}} />);

    expect(await screen.findByText('4 笔 · 75%')).toBeInTheDocument();
    expect(screen.getByText('+100.00')).toBeInTheDocument();
    expect(screen.getByText('-80.00')).toBeInTheDocument();
    expect(screen.getByText('1 / 0 / 1')).toBeInTheDocument();
    expect(spy).toHaveBeenCalledWith('daily.review.preview', { date: DAY });
    expect(screen.getByRole('button', { name: '保存总结' })).toBeDisabled();
  });

  it('已保存的回答回填到输入框', async () => {
    mockGateway({
      'daily.review.preview': preview({
        review: {
          day: DAY,
          best: '按计划入场',
          worst: '追单',
          next: '只做 A 级 setup',
          createdAt: 1,
          updatedAt: 2,
        },
      }),
      'daily.review.list': reviewList(),
    });
    render(<DailyReviewCard date={DAY} onSelectDay={() => {}} />);

    expect(await screen.findByDisplayValue('按计划入场')).toBeInTheDocument();
    expect(screen.getByDisplayValue('追单')).toBeInTheDocument();
    expect(screen.getByText(/已保存/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '保存总结' })).toBeDisabled();
  });

  it('修改后保存并刷新历史', async () => {
    const user = userEvent.setup();
    const spy = mockGateway({
      'daily.review.preview': preview(),
      'daily.review.list': reviewList(),
      'daily.review.save': {
        day: DAY,
        review: {
          day: DAY,
          best: '等了 A 级',
          worst: '',
          next: '',
          createdAt: 1,
          updatedAt: 2,
        },
      },
    });
    render(<DailyReviewCard date={DAY} onSelectDay={() => {}} />);
    await screen.findByText('4 笔 · 75%');

    const input = screen.getAllByRole('textbox')[0];
    await user.type(input, '等了 A 级');
    await user.click(screen.getByRole('button', { name: '保存总结' }));

    await waitFor(() =>
      expect(spy).toHaveBeenCalledWith('daily.review.save', {
        date: DAY,
        best: '等了 A 级',
        worst: '',
        next: '',
      }),
    );
    expect(useApp.getState().toast?.text).toBe('盘后总结已保存');
    expect(spy).toHaveBeenCalledWith('daily.review.list', { days: 7 });
  });

  it('生成 AI 草稿并展示', async () => {
    const user = userEvent.setup();
    const spy = mockGateway({
      'daily.review.preview': preview(),
      'daily.review.list': reviewList(),
      'ai.review': { text: '今天执行不错，明天少做一笔。' },
    });
    render(<DailyReviewCard date={DAY} onSelectDay={() => {}} />);
    await screen.findByText('4 笔 · 75%');

    await user.click(screen.getByRole('button', { name: '生成 AI 草稿' }));

    expect(
      await screen.findByText('今天执行不错，明天少做一笔。'),
    ).toBeInTheDocument();
    expect(spy).toHaveBeenCalledWith('ai.review', { kind: 'day', date: DAY });
  });

  it('超过补写窗口时只读', async () => {
    mockGateway({
      'daily.review.preview': preview({ day: '2026-11-01', editable: false }),
      'daily.review.list': reviewList(),
    });
    render(<DailyReviewCard date="2026-11-01" onSelectDay={() => {}} />);

    expect(await screen.findByText(/只读/)).toBeInTheDocument();
    for (const input of screen.getAllByRole('textbox')) {
      expect(input).toBeDisabled();
    }
    expect(screen.getByRole('button', { name: '保存总结' })).toBeDisabled();
  });

  it('点击历史条目切换日期', async () => {
    const user = userEvent.setup();
    const onSelectDay = vi.fn();
    mockGateway({
      'daily.review.preview': preview(),
      'daily.review.list': reviewList([
        {
          day: '2026-11-29',
          best: 'a',
          worst: 'b',
          next: '早点睡',
          createdAt: 1,
          updatedAt: 2,
        },
      ]),
    });
    render(<DailyReviewCard date={DAY} onSelectDay={onSelectDay} />);

    await user.click(await screen.findByRole('button', { name: /11-29/ }));
    expect(onSelectDay).toHaveBeenCalledWith('2026-11-29');
  });
});
