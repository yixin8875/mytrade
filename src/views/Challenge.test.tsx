import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { gateway } from '../gateway/client';
import { useApp } from '../store/useApp';
import type { ChallengeConfig, ChallengeView } from '../gateway/types';
import { ChallengeCard } from './Challenge';

const CONFIG: ChallengeConfig = {
  enabled: true,
  name: '10% 挑战',
  startDay: '2026-11-01',
  startBalance: 10000,
  profitTargetPct: 8,
  maxDailyLossPct: 4,
  maxTotalLossPct: 8,
  minTradingDays: 5,
  durationDays: 30,
  riskPerTradePct: 0.5,
};

function view(overrides: Partial<ChallengeView> = {}): ChallengeView {
  return {
    today: '2026-11-30',
    config: CONFIG,
    progress: {
      status: 'active',
      asOf: 1764500000,
      startDay: '2026-11-01',
      endDay: '2026-11-30',
      startBalance: 10000,
      balance: 10320,
      equity: 10320,
      currency: 'USD',
      profit: 320,
      profitPct: 3.2,
      targetAmount: 800,
      targetRemaining: 480,
      targetProgress: 0.4,
      paceDelta: 240,
      onPace: true,
      dailyLimit: 400,
      dailyLoss: 120,
      dailyRemaining: 280,
      dailyUsed: 0.3,
      totalLimit: 800,
      totalDrawdown: 0,
      totalRemaining: 800,
      totalUsed: 0,
      tradingDays: 4,
      minTradingDays: 5,
      daysElapsed: 30,
      daysLeft: 1,
      durationDays: 30,
      expired: false,
      riskAmount: 51.6,
      riskBudgetTrades: 5,
    },
    account: { login: 1, currency: 'USD', balance: 10320, equity: 10320 },
    ...overrides,
  };
}

function resetApp() {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  useApp.setState({ conn: 'open', toast: null, account: { login: 1 } as never });
}

function mockGateway(values: Record<string, unknown>) {
  return vi
    .spyOn(gateway, 'call')
    .mockImplementation(((method: string) =>
      Promise.resolve(method in values ? values[method] : null)) as typeof gateway.call);
}

describe('ChallengeCard', () => {
  beforeEach(resetApp);

  it('未设置时显示引导，点击打开编辑框', async () => {
    const user = userEvent.setup();
    mockGateway({
      'challenge.get': view({ config: null, progress: null }),
    });
    render(<ChallengeCard />);

    expect(
      await screen.findByText(/把一次评估或自设挑战的目标/),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '设置挑战' }));
    expect(await screen.findByText('挑战规则')).toBeInTheDocument();
    expect(screen.getByDisplayValue('挑战')).toBeInTheDocument();
  });

  it('展示目标进度、今日预算与交易日', async () => {
    const spy = mockGateway({ 'challenge.get': view() });
    render(<ChallengeCard />);

    expect(await screen.findByText('进行中')).toBeInTheDocument();
    expect(screen.getByText('+3.20% / 8%')).toBeInTheDocument();
    expect(screen.getByText('剩 280.00 / 400.00')).toBeInTheDocument();
    expect(screen.getByText('4 / 5 天')).toBeInTheDocument();
    expect(screen.getByText('51.60')).toBeInTheDocument();
    expect(screen.getByText('5')).toBeInTheDocument();
    expect(spy).toHaveBeenCalledWith('challenge.get', {});
  });

  it('编辑目标并保存后重新读取', async () => {
    const user = userEvent.setup();
    const getCalls: number[] = [];
    const spy = vi
      .spyOn(gateway, 'call')
      .mockImplementation(((method: string) => {
        if (method === 'challenge.get') {
          getCalls.push(1);
          return Promise.resolve(view());
        }
        if (method === 'challenge.save') {
          return Promise.resolve({ config: { ...CONFIG, profitTargetPct: 10 } });
        }
        return Promise.resolve(null);
      }) as typeof gateway.call);
    render(<ChallengeCard />);
    await screen.findByText('进行中');

    await user.click(screen.getByRole('button', { name: '调整规则' }));
    const target = screen.getAllByRole('spinbutton')[1];
    await user.clear(target);
    await user.type(target, '10');
    await user.click(screen.getByRole('button', { name: '保存' }));

    await waitFor(() =>
      expect(spy).toHaveBeenCalledWith(
        'challenge.save',
        expect.objectContaining({
          config: expect.objectContaining({ profitTargetPct: 10 }),
        }),
      ),
    );
    expect(useApp.getState().toast?.text).toBe('挑战规则已保存');
    await waitFor(() => expect(getCalls.length).toBeGreaterThan(1));
  });

  it('已触发单日上限时显示对应状态', async () => {
    mockGateway({
      'challenge.get': view({
        progress: { ...view().progress!, status: 'daily_loss', dailyRemaining: 0 },
      }),
    });
    render(<ChallengeCard />);

    expect(await screen.findByText('触发单日上限')).toBeInTheDocument();
    expect(screen.getByText('剩 0.00 / 400.00')).toBeInTheDocument();
  });
});
