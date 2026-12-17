import { describe, expect, it } from 'vitest';
import type { ChallengeStatus, ChallengeView, RiskStatus } from '../gateway/types';
import { challengeNotice, riskNotices } from './notices';

function risk(overrides: Partial<RiskStatus> = {}): RiskStatus {
  return {
    dayStartBalance: 10_000,
    dayPnl: 0,
    dailyLoss: 0,
    dailyLossLimit: 400,
    remaining: 400,
    tradesToday: 0,
    maxTrades: 0,
    consecutiveLosses: 0,
    maxConsecutiveLosses: 0,
    cooldownUntil: 0,
    cooldownRemainingSec: 0,
    halted: false,
    haltReason: '',
    canTrade: true,
    blockReason: '',
    ...overrides,
  };
}

function challenge(status: ChallengeStatus, overrides: Partial<ChallengeView> = {}): ChallengeView {
  return {
    today: '2026-11-30',
    config: {
      enabled: true,
      name: '10% 挑战',
      startDay: '2026-11-01',
      startBalance: 10_000,
      profitTargetPct: 8,
      maxDailyLossPct: 4,
      maxTotalLossPct: 8,
      minTradingDays: 5,
      durationDays: 30,
      riskPerTradePct: 0.5,
    },
    progress: {
      status,
      asOf: 1_764_500_000,
      startDay: '2026-11-01',
      endDay: '2026-11-30',
      startBalance: 10_000,
      balance: 10_840,
      equity: 10_840,
      currency: 'USD',
      profit: 840,
      profitPct: 8.4,
      targetAmount: 800,
      targetRemaining: 0,
      targetProgress: 1.05,
      paceDelta: 400,
      onPace: true,
      dailyLimit: 400,
      dailyLoss: 120,
      dailyRemaining: 280,
      dailyUsed: 0.3,
      totalLimit: 800,
      totalDrawdown: 0,
      totalRemaining: 800,
      totalUsed: 0,
      tradingDays: 6,
      minTradingDays: 5,
      daysElapsed: 30,
      daysLeft: 1,
      durationDays: 30,
      expired: false,
      riskAmount: 54.2,
      riskBudgetTrades: 5,
    },
    account: { login: 1, currency: 'USD', balance: 10_840, equity: 10_840 },
    ...overrides,
  };
}

describe('riskNotices', () => {
  it('首次快照不提醒', () => {
    expect(riskNotices(null, risk({ halted: true }))).toEqual([]);
  });

  it('停机与恢复各提醒一次', () => {
    const halted = riskNotices(risk(), risk({ halted: true, haltReason: '当日亏损上限' }));
    expect(halted).toEqual([
      expect.objectContaining({ kind: 'error', desktop: true, text: '风控已停机：当日亏损上限' }),
    ]);
    expect(riskNotices(risk({ halted: true }), risk())).toEqual([
      expect.objectContaining({ kind: 'success', text: '风控已解除停机' }),
    ]);
  });

  it('80% 与用尽额度只在跨线时提醒', () => {
    const warning = riskNotices(risk({ dailyLoss: 300 }), risk({ dailyLoss: 320 }));
    expect(warning).toEqual([
      expect.objectContaining({ kind: 'warning', text: '今日亏损已达额度 80%' }),
    ]);
    // 已经在 80% 以上不重复提醒
    expect(riskNotices(risk({ dailyLoss: 320 }), risk({ dailyLoss: 360 }))).toEqual([]);

    const usedUp = riskNotices(risk({ dailyLoss: 360 }), risk({ dailyLoss: 400 }));
    expect(usedUp).toEqual([
      expect.objectContaining({ kind: 'error', text: expect.stringContaining('已用尽额度') }),
    ]);
  });

  it('不可开仓时提示原因', () => {
    expect(
      riskNotices(risk(), risk({ canTrade: false, blockReason: '连亏 3 笔，冷却 15 分钟' })),
    ).toEqual([
      expect.objectContaining({ kind: 'info', text: '暂不可开仓：连亏 3 笔，冷却 15 分钟' }),
    ]);
  });

  it('发现裸持仓或裸挂单时提醒一次', () => {
    expect(
      riskNotices(
        risk(),
        risk({ canTrade: false, nakedPositions: 1, nakedOrders: 1 }),
      ),
    ).toEqual([
      expect.objectContaining({
        kind: 'error',
        desktop: true,
        text: '发现未设置止损的持仓 1 个、挂单 1 个，已禁止开新仓',
      }),
    ]);
    expect(riskNotices(risk({ nakedPositions: 1 }), risk({ nakedPositions: 2 }))).toEqual([
      expect.objectContaining({
        kind: 'error',
        desktop: true,
        text: '发现未设置止损的持仓 2 个，已禁止开新仓',
      }),
    ]);
  });

  it('亏损降档触发、生效、延长与恢复各提醒一次', () => {
    const start = 1_767_225_600;
    const until = 1_767_484_800;
    const pending = risk({
      sizeCutPending: true,
      sizeCutFactor: 0.5,
      sizeCutStart: start,
      sizeCutUntil: until,
    });
    const active = risk({
      sizeCutActive: true,
      sizeCutFactor: 0.5,
      sizeCutStart: start,
      sizeCutUntil: until,
    });

    const triggered = riskNotices(risk(), pending);
    expect(triggered).toEqual([
      expect.objectContaining({
        kind: 'warning',
        desktop: true,
        text: expect.stringContaining('已触发大额亏损'),
      }),
    ]);
    expect(triggered[0].text).toContain('仓位降档');
    expect(triggered[0].text).toContain('至 1/4 恢复');

    expect(riskNotices(pending, active)).toEqual([
      expect.objectContaining({
        kind: 'warning',
        text: expect.stringContaining('亏损降档已生效'),
      }),
    ]);
    expect(riskNotices(risk(), active)).toEqual([
      expect.objectContaining({
        kind: 'warning',
        desktop: true,
        text: '亏损降档中：单笔上限 ×0.5，至 1/4 恢复',
      }),
    ]);

    const extended = risk({ ...active, sizeCutUntil: until + 86_400 });
    expect(riskNotices(active, extended)).toEqual([
      expect.objectContaining({
        kind: 'warning',
        desktop: true,
        text: '再次触发大额亏损，亏损降档延长至 1/5',
      }),
    ]);
    expect(riskNotices(extended, risk())).toEqual([
      expect.objectContaining({ kind: 'success', text: '亏损降档已结束，仓位上限恢复' }),
    ]);
  });
});

describe('challengeNotice', () => {
  it('首次采样与状态不变时不提醒', () => {
    expect(challengeNotice(null, challenge('active'))).toBeNull();
    expect(challengeNotice('active', challenge('active'))).toBeNull();
  });

  it('触发上限、达标与到期分别给出提醒', () => {
    expect(challengeNotice('active', challenge('daily_loss'))).toEqual(
      expect.objectContaining({ kind: 'error', text: '10% 挑战：触发单日亏损上限' }),
    );
    expect(challengeNotice('active', challenge('total_loss'))).toEqual(
      expect.objectContaining({ kind: 'error', text: '10% 挑战：触发总回撤上限' }),
    );
    expect(challengeNotice('active', challenge('passed'))).toEqual(
      expect.objectContaining({ kind: 'success', text: '10% 挑战：目标已达成（+8.40%）' }),
    );
    expect(challengeNotice('active', challenge('expired'))).toEqual(
      expect.objectContaining({ kind: 'info', text: '10% 挑战：挑战已到期' }),
    );
  });
});
