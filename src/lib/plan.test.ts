import { describe, expect, it } from 'vitest';
import { GOLD_INFO } from '../replay/testUtils';
import type { Position, PositionPlan, PositionPlanStep } from '../gateway/types';
import {
  MAX_PLAN_STEPS,
  equalSharePercent,
  equalizePercent,
  estimateStepLots,
  nextStepPrice,
  planRebalance,
  planRebalanceAfterRemove,
  planRebalanceDetail,
  planSummary,
  remainingPlanBudget,
  stepAtR,
  suggestedStepPercent,
  usedPlanPercent,
  validatePlanStep,
} from './plan';

function makePosition(overrides: Partial<Position> = {}): Position {
  return {
    ticket: 1,
    identifier: 1,
    symbol: 'XAUUSD',
    side: 'buy',
    volume: 1,
    openPrice: 100,
    sl: 90,
    tp: 130,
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
    price: 110,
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
    entry: 100,
    risk: 10,
    side: 'buy',
    steps,
    source: 'manual',
    ...overrides,
  };
}

describe('MAX_PLAN_STEPS', () => {
  it('与模板阶段、网关共用 8 档上限', () => {
    expect(MAX_PLAN_STEPS).toBe(8);
  });
});

describe('nextStepPrice', () => {
  it('没有档位时放在 1R', () => {
    expect(nextStepPrice(makePosition(), null, GOLD_INFO)).toBe(110);
  });

  it('跳过已占用的 R', () => {
    const plan = makePlan([makeStep()]);
    expect(nextStepPrice(makePosition(), plan, GOLD_INFO)).toBe(120);
  });

  it('不超过最终止盈', () => {
    const position = makePosition({ tp: 115 });
    expect(nextStepPrice(position, makePlan([]), GOLD_INFO)).toBe(110);
  });

  it('空单向下取 R', () => {
    const position = makePosition({ side: 'sell', sl: 110, tp: 70 });
    expect(nextStepPrice(position, makePlan([], { side: 'sell' }), GOLD_INFO)).toBe(90);
  });

  it('已完成档位仍然算占用，不会把新档放回走过的位置', () => {
    const plan = makePlan([makeStep({ done: true })]);
    expect(nextStepPrice(makePosition(), plan, GOLD_INFO)).toBe(120);
  });

  it('跳过现价已经越过的 R 位', () => {
    // 现价 125 已越过 1R(110)、2R(120)，下一档应落在 3R(130)
    expect(
      nextStepPrice(makePosition({ tp: 200 }), null, GOLD_INFO, 125),
    ).toBe(130);
  });

  it('没有可用 R 位时退到现价前方，避免一加就触发', () => {
    // 1R–8R(110–180) 全被现价 185 越过后，退回开仓价与止盈的中点(200)
    const price = nextStepPrice(makePosition({ tp: 300 }), null, GOLD_INFO, 185);
    expect(price).toBe(200);
    expect(price).toBeGreaterThan(185);
  });
});

describe('validatePlanStep', () => {
  it('多单低于开仓价时拒绝', () => {
    expect(
      validatePlanStep({ price: 95, closePercent: 50 }, makePosition(), null, GOLD_INFO),
    ).toBe('多单的分批价必须高于开仓价');
  });

  it('空单高于开仓价时拒绝', () => {
    const position = makePosition({ side: 'sell', sl: 110 });
    expect(
      validatePlanStep(
        { price: 105, closePercent: 50 },
        position,
        makePlan([], { side: 'sell' }),
        GOLD_INFO,
      ),
    ).toBe('空单的分批价必须低于开仓价');
  });

  it('超出最终止盈时拒绝', () => {
    expect(
      validatePlanStep({ price: 130, closePercent: 50 }, makePosition(), null, GOLD_INFO),
    ).toBe('该档在最终止盈之后，不会触发');
  });

  it('与其它档同价时拒绝', () => {
    expect(
      validatePlanStep(
        { price: 110, closePercent: 50 },
        makePosition(),
        makePlan([makeStep()]),
        GOLD_INFO,
      ),
    ).toBe('已有一档在这个价位');
  });

  it('与已完成档位同价时也拒绝', () => {
    expect(
      validatePlanStep(
        { price: 110, closePercent: 20 },
        makePosition(),
        makePlan([makeStep({ done: true })]),
        GOLD_INFO,
      ),
    ).toBe('已有一档在这个价位');
  });

  it('修改自身时可以保持原价', () => {
    expect(
      validatePlanStep(
        { price: 110, closePercent: 60 },
        makePosition(),
        makePlan([makeStep()]),
        GOLD_INFO,
        'a',
      ),
    ).toBeNull();
  });

  it('比例必须在 1–99 之间', () => {
    expect(
      validatePlanStep({ price: 110, closePercent: 0 }, makePosition(), null, GOLD_INFO),
    ).toBe('平仓比例需在 1–99% 之间');
    expect(
      validatePlanStep({ price: 110, closePercent: 100 }, makePosition(), null, GOLD_INFO),
    ).toBe('平仓比例需在 1–99% 之间');
  });

  it('新口径下各档合计不能超过 100%', () => {
    const plan = makePlan([makeStep({ closePercent: 60 })], {
      volumeBase: 'initial',
      initialVolume: 1,
    });
    expect(
      validatePlanStep({ price: 120, closePercent: 50 }, makePosition(), plan, GOLD_INFO),
    ).toBe('各档合计不能超过 100%');
  });

  it('已完成档位的比例也计入合计', () => {
    const plan = makePlan([makeStep({ done: true, closePercent: 60 })], {
      volumeBase: 'initial',
      initialVolume: 1,
    });
    expect(
      validatePlanStep({ price: 120, closePercent: 50 }, makePosition(), plan, GOLD_INFO),
    ).toBe('各档合计不能超过 100%');
  });

  it('旧计划不受合计限制', () => {
    const plan = makePlan([makeStep({ closePercent: 60 })], { volumeBase: 'remaining' });
    expect(
      validatePlanStep({ price: 120, closePercent: 50 }, makePosition(), plan, GOLD_INFO),
    ).toBeNull();
  });
});

describe('equalSharePercent', () => {
  it('两档 + 最终止盈按三份均分', () => {
    expect(equalSharePercent(3)).toBe(33.33);
    expect(equalSharePercent(4)).toBe(25);
  });
});

describe('remainingPlanBudget / suggestedStepPercent / equalizePercent', () => {
  it('已完成档位消耗预算，skipped 不占', () => {
    const plan = makePlan(
      [
        makeStep({ id: 'done', done: true, closePercent: 50 }),
        makeStep({ id: 'skip', price: 120, skipped: true, closePercent: 20 }),
        makeStep({ id: 'live', price: 130, closePercent: 30 }),
      ],
      { volumeBase: 'initial', initialVolume: 1 },
    );
    expect(usedPlanPercent(plan)).toBe(50);
    expect(remainingPlanBudget(plan)).toBe(20);
  });

  it('没有计划时按整仓分配默认比例', () => {
    expect(suggestedStepPercent(makePosition({ tp: null }), null)).toBe(99);
    expect(suggestedStepPercent(makePosition(), null)).toBe(50);
  });

  it('已完成一半后，新档只拿剩余预算', () => {
    const plan = makePlan([makeStep({ done: true, closePercent: 50 })], {
      volumeBase: 'initial',
      initialVolume: 1,
    });
    // 没有最终止盈：剩余 50% 全给新档
    expect(suggestedStepPercent(makePosition({ tp: null }), plan)).toBe(50);
    // 有最终止盈：新档与止盈平分剩余 50%
    expect(suggestedStepPercent(makePosition(), plan)).toBe(25);
  });

  it('剩余预算不足 1% 时返回 0，调用方应禁用加档', () => {
    const plan = makePlan([makeStep({ id: 'done', done: true, closePercent: 99 })], {
      volumeBase: 'initial',
      initialVolume: 1,
    });
    expect(remainingPlanBudget(plan)).toBe(1);
    expect(suggestedStepPercent(makePosition(), plan)).toBe(0);
  });

  it('加第二档时已有档位和最终止盈一起均分', () => {
    const plan = makePlan([makeStep({ id: 'a', price: 110, closePercent: 50 })], {
      volumeBase: 'initial',
      initialVolume: 1,
    });
    // 新档 + 已有 1 档 + 最终止盈 = 3 份
    expect(suggestedStepPercent(makePosition(), plan)).toBe(33.33);
    // 「均分」只处理已有档位：1 档 + 最终止盈 = 2 份
    expect(equalizePercent(makePosition(), plan)).toBe(50);
  });

  it('均分按剩余预算算，不再按 100% 算', () => {
    const plan = makePlan(
      [
        makeStep({ id: 'done', done: true, closePercent: 50 }),
        makeStep({ id: 'live', price: 120, closePercent: 50 }),
      ],
      { volumeBase: 'initial', initialVolume: 1 },
    );
    // 剩 50% 预算，未完成 1 档 + 最终止盈 1 份 = 各 25%
    expect(equalizePercent(makePosition(), plan)).toBe(25);
  });
});

describe('planRebalance', () => {
  it('第二档把已有档位和最终止盈一起均分', () => {
    const plan = makePlan([makeStep({ id: 'a', price: 110, closePercent: 50 })], {
      volumeBase: 'initial',
      initialVolume: 1,
    });
    const target = planRebalance(makePosition(), plan, 1);

    expect(target).toMatchObject({
      perStep: 33.33,
      stepShares: 2,
      tpPercent: 33.34,
      tail: 0,
      budget: 100,
      hasTp: true,
    });
    expect(target?.entries).toEqual([
      { stepId: 'a', oldPercent: 50, newPercent: 33.33 },
    ]);
  });

  it('已完成档位先扣预算，剩余部分再均分', () => {
    const plan = makePlan(
      [
        makeStep({ id: 'done', done: true, closePercent: 50 }),
        makeStep({ id: 'live', price: 120, closePercent: 25 }),
      ],
      { volumeBase: 'initial', initialVolume: 1 },
    );
    const target = planRebalance(makePosition(), plan, 1);

    expect(target?.budget).toBe(50);
    expect(target?.stepShares).toBe(2);
    expect(target?.perStep).toBe(16.66);
    expect(target?.tpPercent).toBe(16.68);
  });

  it('没有最终止盈时把零头给最后一档', () => {
    const plan = makePlan(
      [
        makeStep({ id: 'a', price: 110, closePercent: 30 }),
        makeStep({ id: 'b', price: 120, closePercent: 30 }),
      ],
      { volumeBase: 'initial', initialVolume: 1 },
    );
    const target = planRebalance(makePosition({ tp: null }), plan, 1);

    expect(target?.perStep).toBe(33.33);
    expect(target?.stepShares).toBe(3);
    expect(target?.tail).toBe(0.01);
    expect(target?.tpPercent).toBe(0);
  });

  it('只移保本的档位不占份数', () => {
    const plan = makePlan(
      [
        makeStep({ id: 'move', price: 110, closePercent: null, moveBreakeven: true }),
        makeStep({ id: 'live', price: 120, closePercent: 50 }),
      ],
      { volumeBase: 'initial', initialVolume: 1 },
    );
    const target = planRebalance(makePosition(), plan, 1);

    expect(target?.stepShares).toBe(2);
    expect(target?.perStep).toBe(33.33);
    expect(target?.entries.map((entry) => entry.stepId)).toEqual(['live']);
  });

  it('旧口径不重排', () => {
    const plan = makePlan([makeStep({ closePercent: 50 })], {
      volumeBase: 'remaining',
    });
    expect(planRebalance(makePosition(), plan, 1)).toBeNull();
  });
});

describe('planRebalanceAfterRemove', () => {
  const threeWayPlan = () =>
    makePlan(
      [
        makeStep({ id: 'a', price: 110, closePercent: 25 }),
        makeStep({ id: 'b', price: 120, closePercent: 25 }),
        makeStep({ id: 'c', price: 125, closePercent: 25 }),
      ],
      { volumeBase: 'initial', initialVolume: 1 },
    );

  it('删掉一档后把剩余两档和最终止盈按三份均分', () => {
    const target = planRebalanceAfterRemove(makePosition(), threeWayPlan(), 'b');

    expect(target).toMatchObject({
      perStep: 33.33,
      stepShares: 2,
      tpPercent: 33.34,
      hasTp: true,
    });
    expect(target?.entries).toEqual([
      { stepId: 'a', oldPercent: 25, newPercent: 33.33 },
      { stepId: 'c', oldPercent: 25, newPercent: 33.33 },
    ]);
  });

  it('删掉一档后没有最终止盈时两档各 50%', () => {
    const target = planRebalanceAfterRemove(
      makePosition({ tp: null }),
      threeWayPlan(),
      'b',
    );

    expect(target).toMatchObject({
      perStep: 50,
      stepShares: 2,
      tail: 0,
      tpPercent: 0,
    });
  });

  it('已完成档位仍占预算', () => {
    const plan = makePlan(
      [
        makeStep({ id: 'done', done: true, closePercent: 20 }),
        makeStep({ id: 'a', price: 110, closePercent: 30 }),
        makeStep({ id: 'b', price: 120, closePercent: 30 }),
        makeStep({ id: 'c', price: 125, closePercent: 20 }),
      ],
      { volumeBase: 'initial', initialVolume: 1 },
    );
    const target = planRebalanceAfterRemove(makePosition(), plan, 'b');

    expect(target?.budget).toBe(80);
    expect(target?.perStep).toBe(26.66);
    expect(target?.tpPercent).toBe(26.68);
  });

  it('已完成、已跳过、只移保本或最后一档不重排', () => {
    const done = makePlan([makeStep({ id: 'done', done: true, closePercent: 50 })], {
      volumeBase: 'initial',
      initialVolume: 1,
    });
    expect(planRebalanceAfterRemove(makePosition(), done, 'done')).toBeNull();
    const skipped = makePlan([makeStep({ id: 'skip', skipped: true, closePercent: 50 })], {
      volumeBase: 'initial',
      initialVolume: 1,
    });
    expect(planRebalanceAfterRemove(makePosition(), skipped, 'skip')).toBeNull();
    const move = makePlan(
      [makeStep({ id: 'move', closePercent: null, moveBreakeven: true })],
      { volumeBase: 'initial', initialVolume: 1 },
    );
    expect(planRebalanceAfterRemove(makePosition(), move, 'move')).toBeNull();
    const last = makePlan([makeStep({ id: 'only', closePercent: 50 })], {
      volumeBase: 'initial',
      initialVolume: 1,
    });
    expect(planRebalanceAfterRemove(makePosition(), last, 'only')).toBeNull();
    expect(planRebalanceAfterRemove(makePosition(), threeWayPlan(), 'missing')).toBeNull();
  });

  it('旧口径不重排', () => {
    const plan = makePlan([makeStep({ id: 'a', closePercent: 50 })], {
      volumeBase: 'remaining',
    });
    expect(planRebalanceAfterRemove(makePosition(), plan, 'a')).toBeNull();
  });
});

describe('planRebalanceDetail', () => {
  it('有最终止盈时显示止盈比例', () => {
    expect(
      planRebalanceDetail({
        perStep: 33.33,
        stepShares: 2,
        tpPercent: 33.34,
        tail: 0,
        unallocated: 0,
        remainder: 33.34,
        budget: 100,
        hasTp: true,
        entries: [],
      }),
    ).toBe('，最终止盈 33.34%');
  });

  it('没有最终止盈时说明零头或留仓', () => {
    expect(
      planRebalanceDetail({
        perStep: 50,
        stepShares: 2,
        tpPercent: 0,
        tail: 0,
        unallocated: 0,
        remainder: 0,
        budget: 100,
        hasTp: false,
        entries: [],
      }),
    ).toBe('');
    expect(
      planRebalanceDetail({
        perStep: 33.33,
        stepShares: 3,
        tpPercent: 0,
        tail: 0.01,
        unallocated: 0,
        remainder: 0.01,
        budget: 100,
        hasTp: false,
        entries: [],
      }),
    ).toBe('，最后一档补 0.01%');
    expect(
      planRebalanceDetail({
        perStep: 99,
        stepShares: 1,
        tpPercent: 0,
        tail: 0,
        unallocated: 1,
        remainder: 1,
        budget: 100,
        hasTp: false,
        entries: [],
      }),
    ).toBe('，余 1% 留仓');
  });
});

describe('estimateStepLots', () => {
  it('按当时剩余仓位逐档取整，剩最后 0.35 手', () => {
    const steps = [
      makeStep({ id: 'b', price: 120, atR: 2, closePercent: 30 }),
      makeStep({ id: 'a', price: 110, atR: 1, closePercent: 50 }),
    ];
    const { rows, remaining } = estimateStepLots(1, steps, GOLD_INFO);

    expect(rows.map((row) => [row.id, row.lots])).toEqual([
      ['a', 0.5],
      ['b', 0.15],
    ]);
    expect(remaining).toBeCloseTo(0.35, 6);
  });

  it('仓位拆不开时标记 skipped 且不扣减', () => {
    const steps = [makeStep({ closePercent: 50 })];
    const { rows, remaining } = estimateStepLots(0.01, steps, GOLD_INFO);

    expect(rows[0].skipped).toBe(true);
    expect(rows[0].lots).toBe(0);
    expect(remaining).toBe(0.01);
  });

  it('已完成/跳过的档位不消耗仓位', () => {
    const steps = [
      makeStep({ id: 'done', done: true, closePercent: 50 }),
      makeStep({ id: 'live', price: 120 }),
    ];
    const { rows, remaining } = estimateStepLots(1, steps, GOLD_INFO);

    expect(rows[0].lots).toBe(0);
    expect(rows[1].lots).toBe(0.5);
    expect(remaining).toBe(0.5);
  });

  it('新口径按开仓手数均分：1 手两档各 0.33', () => {
    const plan = makePlan(
      [
        makeStep({ id: 'a', price: 110, closePercent: 33.33 }),
        makeStep({ id: 'b', price: 120, closePercent: 33.33 }),
      ],
      { volumeBase: 'initial', initialVolume: 1 },
    );

    const { rows, remaining } = estimateStepLots(1, plan.steps, GOLD_INFO, 'buy', plan);

    expect(rows.map((row) => [row.id, row.lots])).toEqual([
      ['a', 0.33],
      ['b', 0.33],
    ]);
    expect(remaining).toBeCloseTo(0.34, 6);
  });

  it('手动减过仓后按剩余封顶', () => {
    const plan = makePlan([makeStep({ closePercent: 50 })], {
      volumeBase: 'initial',
      initialVolume: 1,
    });

    const { rows, remaining } = estimateStepLots(0.2, plan.steps, GOLD_INFO, 'buy', plan);

    expect(rows[0].lots).toBeCloseTo(0.2, 6);
    expect(remaining).toBe(0);
  });
});

describe('stepAtR / planSummary', () => {
  it('没有 atR 时按价格与 1R 折算', () => {
    const position = makePosition();
    const plan = makePlan([makeStep({ atR: null, price: 125 })]);
    expect(stepAtR(plan.steps[0], position, plan)).toBeCloseTo(2.5, 6);
  });

  it('摘要只列未完成的档位', () => {
    const position = makePosition();
    const plan = makePlan([
      makeStep({ id: 'a', atR: 1, closePercent: 50 }),
      makeStep({ id: 'b', atR: 2, price: 120, closePercent: 30 }),
      makeStep({ id: 'c', atR: 3, price: 130, done: true }),
    ]);
    expect(planSummary(position, plan)).toBe('1.0R 平50% · 2.0R 平30%');
  });
});
