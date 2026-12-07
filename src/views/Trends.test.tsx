import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import type { TrendSeries, TrendTrade } from '../gateway/types';
import { useApp } from '../store/useApp';
import { TrendsSection } from './Trends';

function trade(overrides: Partial<TrendTrade>): TrendTrade {
  return {
    positionId: 1,
    symbol: 'EURUSD',
    side: 'buy',
    volume: 1,
    openTime: 0,
    closeTime: 0,
    profit: 10,
    r: 1,
    risk: 10,
    durationSec: 3600,
    mfe: null,
    mae: null,
    tag: null,
    day: '2026-11-14',
    ...overrides,
  };
}

function makeSeries(): TrendSeries {
  return {
    days: 30,
    start: '2026-11-01',
    end: '2026-11-30',
    timezoneOffsetMin: 0,
    trades: Array.from({ length: 30 }, (_, index) =>
      trade({
        positionId: index + 1,
        side: index % 2 === 0 ? 'buy' : 'sell',
        profit: index % 3 === 0 ? -20 : 15,
        r: index % 3 === 0 ? -1 : 1.5,
        durationSec: (index + 1) * 600,
      }),
    ),
  };
}

function renderTrends() {
  return render(<TrendsSection series={makeSeries()} loading={false} days={30} />);
}

beforeEach(() => {
  window.localStorage.clear();
  useApp.setState({ account: null, page: 'insights' });
});

describe('TrendsSection 图表表达', () => {
  it('滚动曲线保持中性色，末端点按正负着色', () => {
    const { container } = renderTrends();

    const lines = [...container.querySelectorAll('svg polyline')];
    expect(lines).toHaveLength(3);
    expect(lines.every((line) => line.getAttribute('stroke') === 'var(--brand)')).toBe(true);

    const endDots = [...container.querySelectorAll('svg circle')];
    expect(endDots).toHaveLength(3);
    expect(
      endDots.some((dot) => dot.getAttribute('fill') === 'var(--success-foreground)'),
    ).toBe(true);
  });

  it('散点是可聚焦按钮，分位切换会暴露 aria-pressed', async () => {
    const user = userEvent.setup();
    renderTrends();

    const points = screen.getAllByRole('button', { name: /^(盈利|亏损)交易/ });
    expect(points).toHaveLength(30);
    expect(points[0]).toHaveAttribute('aria-pressed', 'false');

    await user.click(points[0]);
    expect(points[0]).toHaveAttribute('aria-pressed', 'true');

    const p95 = screen.getByRole('button', { name: '95%' });
    const all = screen.getByRole('button', { name: '全部' });
    expect(p95).toHaveAttribute('aria-pressed', 'true');
    expect(all).toHaveAttribute('aria-pressed', 'false');

    await user.click(all);
    expect(all).toHaveAttribute('aria-pressed', 'true');
    expect(p95).toHaveAttribute('aria-pressed', 'false');
  });
});
