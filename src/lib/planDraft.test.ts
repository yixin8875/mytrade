import { describe, expect, it } from 'vitest';
import { GOLD_INFO } from '../replay/testUtils';
import type { Position, PositionPlan, PositionPlanStep } from '../gateway/types';
import {
  buildPlanDraft,
  isPlanDraftCrossed,
  planDraftLots,
  planDraftProblem,
} from './planDraft';

function makePosition(overrides: Partial<Position> = {}): Position {
  return {
    ticket: 1,
    identifier: 1,
    symbol: 'XAUUSD',
    side: 'buy',
    volume: 0.1,
    openPrice: 2000,
    sl: 1990,
    tp: 2040,
    profit: 0,
    swap: 0,
    commission: 0,
    magic: 0,
    comment: '',
    openTime: 0,
    ...overrides,
  };
}

function makeStep(overrides: Partial<PositionPlanStep> = {}): PositionPlanStep {
  return {
    id: 'a',
    price: 2010,
    closePercent: 50,
    moveBreakeven: false,
    done: false,
    skipped: false,
    atR: 1,
    ...overrides,
  };
}

function makePlan(steps: PositionPlanStep[], overrides: Partial<PositionPlan> = {}): PositionPlan {
  return {
    entry: 2000,
    risk: 10,
    side: 'buy',
    initialVolume: 0.1,
    volumeBase: 'initial',
    steps,
    source: 'manual',
    ...overrides,
  };
}

describe('buildPlanDraft', () => {
  it('单击按 R 位跳过已完成档，比例只分剩余预算', () => {
    const plan = makePlan([makeStep({ id: 'done-1r', price: 2010, done: true })]);
    const result = buildPlanDraft(makePosition({ plan }), GOLD_INFO, plan, {
      currentPrice: 2005,
    });

    expect(result).toEqual({
      draft: { ticket: 1, price: 2020, percent: '25' },
    });
  });

  it('已有未完成档位时，新档只拿剩余预算且不改动旧档', () => {
    const plan = makePlan([makeStep({ id: 'live', price: 2010, closePercent: 50 })]);
    const result = buildPlanDraft(makePosition({ plan }), GOLD_INFO, plan, {
      currentPrice: 2005,
    });

    expect(result).toEqual({
      draft: { ticket: 1, price: 2020, percent: '25' },
    });
  });

  it('拖拽落点按 tick 对齐，比例仍用剩余预算', () => {
    const result = buildPlanDraft(makePosition(), GOLD_INFO, null, {
      price: 2007.4,
      currentPrice: 2001,
    });

    expect(result).toEqual({
      draft: { ticket: 1, price: 2007.4, percent: '50' },
    });
  });

  it('拖到最终止盈之后直接拒绝', () => {
    const result = buildPlanDraft(makePosition(), GOLD_INFO, null, {
      price: 2040,
      currentPrice: 2001,
    });

    expect(result).toEqual({ error: '该档在最终止盈之后，不会触发' });
  });

  it('拖到开仓价反方向直接拒绝', () => {
    const result = buildPlanDraft(makePosition(), GOLD_INFO, null, {
      price: 1998,
      currentPrice: 2001,
    });

    expect(result).toEqual({ error: '多单的分批价必须高于开仓价' });
  });

  it('已完成的价位不能再放新档', () => {
    const plan = makePlan([makeStep({ id: 'done-1r', price: 2010, done: true })]);
    const result = buildPlanDraft(makePosition({ plan }), GOLD_INFO, plan, {
      price: 2010,
      currentPrice: 2001,
    });

    expect(result).toEqual({ error: '已有一档在这个价位' });
  });

  it('剩余预算不足 1% 时不再生成草稿', () => {
    const plan = makePlan([makeStep({ id: 'done', done: true, closePercent: 99 })]);
    const result = buildPlanDraft(makePosition({ plan }), GOLD_INFO, plan, {
      currentPrice: 2001,
    });

    expect(result).toEqual({ error: '剩余比例不足，无法再加一档' });
  });

  it('超过档数上限时拒绝', () => {
    const steps = Array.from({ length: 8 }, (_, index) =>
      makeStep({ id: `s${index}`, price: 2010 + index * 2, closePercent: 1 }),
    );
    const plan = makePlan(steps);
    const result = buildPlanDraft(makePosition({ plan }), GOLD_INFO, plan);

    expect(result).toEqual({ error: '最多添加 8 档分批止盈' });
  });
});

describe('只移保本草稿', () => {
  it('不要求比例，也不受仓位最小手数与剩余预算限制', () => {
    const plan = makePlan([makeStep({ id: 'done', done: true, closePercent: 99 })]);
    const result = buildPlanDraft(makePosition({ volume: 0.01, plan }), GOLD_INFO, plan, {
      currentPrice: 2001,
      moveOnly: true,
    });

    expect(result).toEqual({
      draft: { ticket: 1, price: 2020, percent: '', moveOnly: true },
    });
  });

  it('校验只查价位；手数预览返回 null', () => {
    const draft = { ticket: 1, price: 2030, percent: '', moveOnly: true };
    const position = makePosition({ volume: 0.01 });

    expect(planDraftProblem(position, draft, GOLD_INFO)).toBeNull();
    expect(planDraftLots(position, draft, GOLD_INFO)).toBeNull();
  });
});

describe('planDraftProblem', () => {
  it('按用户输入的比例校验，超出剩余预算时拒绝', () => {
    const plan = makePlan([makeStep({ id: 'a', price: 2010, closePercent: 80 })]);
    const position = makePosition({ plan });

    expect(
      planDraftProblem(position, { ticket: 1, price: 2030, percent: '20' }, GOLD_INFO),
    ).toBeNull();
    expect(
      planDraftProblem(position, { ticket: 1, price: 2030, percent: '30' }, GOLD_INFO),
    ).toBe('各档合计不能超过 100%');
  });

  it('手数拆不开时拒绝', () => {
    const position = makePosition({ volume: 0.01, tp: 2040 });
    const problem = planDraftProblem(
      position,
      { ticket: 1, price: 2030, percent: '50' },
      GOLD_INFO,
    );

    expect(problem).toBe('这一档按当前手数拆不开');
  });
});

describe('planDraftLots', () => {
  it('按开仓手数估算这一档能平多少', () => {
    const row = planDraftLots(
      makePosition(),
      { ticket: 1, price: 2020, percent: '50' },
      GOLD_INFO,
    );

    expect(row).toMatchObject({ id: '__draft__', lots: 0.05, skipped: false });
  });

  it('按用户输入的比例估算，不受均分影响', () => {
    const plan = makePlan([makeStep({ id: 'live', price: 2010, closePercent: 50 })]);
    const row = planDraftLots(
      makePosition({ plan }),
      { ticket: 1, price: 2020, percent: '20' },
      GOLD_INFO,
    );

    expect(row).toMatchObject({ id: '__draft__', lots: 0.02, skipped: false });
  });
});

describe('isPlanDraftCrossed', () => {
  it('多单现价到达或越过草稿价时提示立即触发', () => {
    const position = makePosition();
    const draft = { ticket: 1, price: 2020, percent: '25' };

    expect(isPlanDraftCrossed(position, draft, 2020, GOLD_INFO)).toBe(true);
    expect(isPlanDraftCrossed(position, draft, 2019.99, GOLD_INFO)).toBe(false);
  });

  it('空单现价到达或越过草稿价时提示立即触发', () => {
    const position = makePosition({ side: 'sell', openPrice: 2000, sl: 2010, tp: 1960 });
    const draft = { ticket: 1, price: 1980, percent: '25' };

    expect(isPlanDraftCrossed(position, draft, 1980, GOLD_INFO)).toBe(true);
    expect(isPlanDraftCrossed(position, draft, 1980.01, GOLD_INFO)).toBe(false);
  });
});
