import type {
  Position,
  PositionPlan,
  PositionPlanStep,
  Side,
  SymbolInfo,
} from '../gateway/types';
import { MAX_STEP_COUNT, isValidPlanPercent } from './planStep';

/**
 * 分批止盈的纯函数：默认价、校验、手数预估。
 * 不依赖图表和网关，服务端仍会再校验一遍。
 */

/** 与模板阶段、服务端共用 8 档上限 */
export const MAX_PLAN_STEPS = MAX_STEP_COUNT;

export interface PlanStepInput {
  price: number;
  closePercent: number | null;
}

export interface PlanLotEstimate {
  id: string;
  /** 预计平掉的手数；拆不开时为 0 */
  lots: number;
  /** 这一档之后剩余手数 */
  remaining: number;
  /** 仓位小到拆不开 */
  skipped: boolean;
}

function tickOf(info?: SymbolInfo): number {
  const tick = info?.tickSize || info?.point || 0;
  return tick > 0 ? tick : 0.00001;
}

export function roundToTick(value: number, info?: SymbolInfo): number {
  const tick = tickOf(info);
  const digits = Math.max(0, Math.min(8, info?.digits ?? 5));
  return Number((Math.round(value / tick) * tick).toFixed(digits));
}

export function halfTick(info?: SymbolInfo): number {
  return tickOf(info) / 2;
}

/** 未完成、未跳过的档位，才是图上要画的 */
export function activeSteps(plan: PositionPlan | null | undefined): PositionPlanStep[] {
  return (plan?.steps ?? []).filter((step) => !step.done && !step.skipped);
}

/** 未完成、未跳过、且有平仓比例的档位；只移保本的档位不算一份 */
export function activeCloseSteps(plan?: PositionPlan | null): PositionPlanStep[] {
  return (plan?.steps ?? []).filter(
    (step) => !step.done && !step.skipped && step.closePercent != null,
  );
}

/** 已完成档位实际消耗的比例；skipped 没有平掉，不占预算。 */
export function usedPlanPercent(plan?: PositionPlan | null): number {
  return (plan?.steps ?? [])
    .filter((step) => step.done && step.closePercent != null)
    .reduce((sum, step) => sum + (step.closePercent ?? 0), 0);
}

/**
 * 新口径下还能分配的比例：100 − 已完成档位 − 未完成档位。
 * 旧口径按当时剩余仓位计算，没有总额概念，返回 null。
 */
export function remainingPlanBudget(plan?: PositionPlan | null): number | null {
  if (plan?.volumeBase === 'remaining') return null;
  const allocated = (plan?.steps ?? [])
    .filter((step) => !step.skipped && step.closePercent != null)
    .reduce((sum, step) => sum + (step.closePercent ?? 0), 0);
  return Math.max(0, 100 - allocated);
}

export interface PlanRebalanceEntry {
  stepId: string;
  oldPercent: number;
  newPercent: number;
}

export interface PlanRebalanceResult {
  /** 每个平仓档的目标比例（向下取到 2 位） */
  perStep: number;
  /** 参与均分的平仓档数：已有未完成档 + 新增档 */
  stepShares: number;
  /** 有最终止盈时它拿的比例；没有最终止盈时为 0 */
  tpPercent: number;
  /** 无最终止盈时最后一档要补的余数；其它情况为 0 */
  tail: number;
  /** 无最终止盈且只有一档时，99% 上限外留下的比例 */
  unallocated: number;
  /** 均分后的零头（不向上取整） */
  remainder: number;
  /** 可分配预算：100 − 已完成档比例 */
  budget: number;
  hasTp: boolean;
  entries: PlanRebalanceEntry[];
}

/**
 * 加档重排：把「100 − 已完成档位」在未完成平仓档 + 新增档 + 最终止盈之间均分。
 * 旧口径按当时剩余仓位执行，没有总额概念，返回 null。
 */
export function planRebalance(
  position: Position,
  plan?: PositionPlan | null,
  extraSteps = 1,
): PlanRebalanceResult | null {
  if (remainingPlanBudget(plan) == null) return null;
  const extra = Math.max(0, Math.floor(extraSteps));
  const active = activeCloseSteps(plan);
  const stepShares = active.length + extra;
  if (stepShares <= 0) return null;

  const budget = Math.max(0, 100 - usedPlanPercent(plan));
  const hasTp = position.tp != null;
  const totalShares = stepShares + (hasTp ? 1 : 0);
  const perStep = Math.min(99, Math.floor((budget / totalShares) * 100) / 100);
  const entries = active.map((step) => ({
    stepId: step.id,
    oldPercent: step.closePercent ?? 0,
    newPercent: perStep,
  }));
  if (perStep < 1) {
    return {
      perStep: 0,
      stepShares,
      tpPercent: 0,
      tail: 0,
      unallocated: 0,
      remainder: 0,
      budget,
      hasTp,
      entries,
    };
  }

  const remainder = Math.max(
    0,
    Number((budget - perStep * stepShares).toFixed(2)),
  );
  return {
    perStep,
    stepShares,
    tpPercent: hasTp ? remainder : 0,
    tail: !hasTp && stepShares > 1 ? remainder : 0,
    unallocated: !hasTp && stepShares <= 1 ? remainder : 0,
    remainder,
    budget,
    hasTp,
    entries,
  };
}

/**
 * 删除一档后的重排：把被删档位从计划里拿掉，再按剩余未完成平仓档 + 最终止盈均分。
 * 删除已完成/已跳过/只移保本的档位，或旧口径计划，返回 null（不重排）。
 */
export function planRebalanceAfterRemove(
  position: Position,
  plan?: PositionPlan | null,
  removedStepId?: string,
): PlanRebalanceResult | null {
  if (!plan || !removedStepId) return null;
  const removed = plan.steps.find((step) => step.id === removedStepId);
  if (!removed || removed.done || removed.skipped || removed.closePercent == null) {
    return null;
  }
  const nextPlan: PositionPlan = {
    ...plan,
    steps: plan.steps.filter((step) => step.id !== removedStepId),
  };
  return planRebalance(position, nextPlan, 0);
}

/** 均分后最终止盈/零头/留仓的简短说明，删除和加档提示共用。 */
export function planRebalanceDetail(target: PlanRebalanceResult): string {
  if (target.hasTp) return `，最终止盈 ${target.tpPercent}%`;
  if (target.stepShares > 1) {
    return target.tail > 0 ? `，最后一档补 ${target.tail}%` : '';
  }
  return `，余 ${target.unallocated}% 留仓`;
}

/**
 * 新增一档的默认比例：把剩余预算按「已有未完成平仓档 + 新档 + 最终止盈」均分，
 * 加档后已有档位会一起改成这个比例；预算不足 1% 时返回 0，调用方应禁用加档。
 */
export function suggestedStepPercent(
  position: Position,
  plan?: PositionPlan | null,
): number {
  const rebalance = planRebalance(position, plan, 1);
  if (rebalance) return rebalance.perStep;
  const shares = activeSteps(plan).length + 1 + (position.tp != null ? 1 : 0);
  return Math.min(99, equalSharePercent(shares));
}

/**
 * 「均分」按钮的目标比例：新口径把「100 − 已完成档位」在未完成平仓档与最终止盈之间均分；
 * 旧口径沿用按剩余仓位的份数均分。
 */
export function equalizePercent(
  position: Position,
  plan?: PositionPlan | null,
): number {
  if (remainingPlanBudget(plan) == null) {
    const shares = activeSteps(plan).length + (position.tp != null ? 1 : 0);
    return shares > 0 ? Math.min(99, equalSharePercent(shares)) : 0;
  }
  return planRebalance(position, plan, 0)?.perStep ?? 0;
}

export function planSide(position: Position, plan?: PositionPlan | null): Side {
  return plan?.side ?? position.side;
}

/** 1R 的价格距离：优先计划里存下的，其次当前止损 */
export function planRisk(position: Position, plan?: PositionPlan | null): number {
  if (plan && plan.risk > 0) return plan.risk;
  if (position.sl != null) return Math.abs(position.openPrice - position.sl);
  return 0;
}

export function stepAtR(
  step: PositionPlanStep,
  position: Position,
  plan?: PositionPlan | null,
): number | null {
  if (step.atR != null) return step.atR;
  const risk = planRisk(position, plan);
  if (risk <= 0) return null;
  return Math.abs(step.price - position.openPrice) / risk;
}

function beforeTp(price: number, position: Position, side: Side, info?: SymbolInfo): boolean {
  if (position.tp == null) return true;
  const half = halfTick(info);
  return side === 'buy' ? price < position.tp - half : price > position.tp + half;
}

/**
 * 新增一档的默认价：从 1R、2R… 里挑第一个没被占用且早于最终止盈的价位；
 * 没有风险基准时退回到「开仓价与止盈的中点」，没有止盈就放 0.2%。
 */
export function nextStepPrice(
  position: Position,
  plan: PositionPlan | null | undefined,
  info?: SymbolInfo,
  currentPrice?: number | null,
): number {
  const tick = tickOf(info);
  const half = halfTick(info);
  const side = planSide(position, plan);
  const entry = plan?.entry ?? position.openPrice;
  const risk = planRisk(position, plan);
  // 已完成/已跳过的价位也算占用：不能让新档再落回已经走过的位置
  const used = new Set(
    (plan?.steps ?? []).map((step) => Math.round(step.price / tick)),
  );
  const ahead = (price: number) =>
    currentPrice == null ||
    !Number.isFinite(currentPrice) ||
    (side === 'buy' ? price > currentPrice + half : price < currentPrice - half);

  if (risk > 0) {
    for (let index = 1; index <= 8; index++) {
      const raw = side === 'buy' ? entry + risk * index : entry - risk * index;
      const price = roundToTick(raw, info);
      if (used.has(Math.round(price / tick))) continue;
      if (!beforeTp(price, position, side, info)) break;
      // 现价已经越过的档位放上去会立即触发，继续找更远的一档
      if (!ahead(price)) continue;
      return price;
    }
  }

  const raw = position.tp != null
    ? (entry + position.tp) / 2
    : side === 'buy'
      ? entry * 1.002
      : entry * 0.998;
  const fallback = roundToTick(raw, info);
  if (ahead(fallback)) return fallback;
  if (currentPrice != null && Number.isFinite(currentPrice)) {
    // 可用 R 位都在现价后方时，退回现价前方 0.2%，避免一加就触发
    return roundToTick(
      side === 'buy' ? currentPrice * 1.002 : currentPrice * 0.998,
      info,
    );
  }
  return fallback;
}

export interface PlanStepValidationOptions {
  /** 加档会自动重排已有档位时，跳过“当前合计 ≤100”，由网关校验重排后的结果 */
  rebalance?: boolean;
}

/**
 * 添加/修改一档时的本地校验，规则与服务端一致：
 * 盈利方向、早于最终止盈、不与其它档同价、比例 1–99。
 */
export function validatePlanStep(
  input: PlanStepInput,
  position: Position,
  plan: PositionPlan | null | undefined,
  info?: SymbolInfo,
  excludeStepId?: string,
  options: PlanStepValidationOptions = {},
): string | null {
  if (!Number.isFinite(input.price) || input.price <= 0) return '触发价无效';
  const percent = input.closePercent;
  if (percent == null || !isValidPlanPercent(percent)) {
    return '平仓比例需在 1–99% 之间';
  }
  const side = planSide(position, plan);
  const entry = plan?.entry ?? position.openPrice;
  const half = halfTick(info);
  if (side === 'buy' && input.price < entry + half) return '多单的分批价必须高于开仓价';
  if (side === 'sell' && input.price > entry - half) return '空单的分批价必须低于开仓价';
  if (!beforeTp(input.price, position, side, info)) {
    return '该档在最终止盈之后，不会触发';
  }
  // 新口径按开仓手数计比例：已完成档位已经消耗预算，skipped 没有实际平仓
  // 自动重排时已有档位会被一起改小，不能按“当前合计”提前拒绝
  if (!options.rebalance && plan?.volumeBase !== 'remaining') {
    const used = (plan?.steps ?? [])
      .filter(
        (step) =>
          step.id !== excludeStepId &&
          !step.skipped &&
          step.closePercent != null,
      )
      .reduce((sum, step) => sum + (step.closePercent ?? 0), 0);
    if (used + percent > 100.0001) return '各档合计不能超过 100%';
  }
  // 已完成/已跳过的价位也算占用：新档不能再放在走过的位置上
  const duplicate = (plan?.steps ?? []).some(
    (step) =>
      step.id !== excludeStepId &&
      Math.abs(step.price - input.price) < Math.max(half, tickOf(info) * 1e-6),
  );
  if (duplicate) return '已有一档在这个价位';
  return null;
}

/** N 份等分的每份比例；有最终止盈时份数要把它算进去 */
export function equalSharePercent(shares: number): number {
  return Number((100 / Math.max(1, Math.floor(shares))).toFixed(2));
}

/**
 * 按执行顺序演示每一档的手数与剩余。
 * 新计划的比例占开仓手数（plan 传入时），旧计划仍按当时剩余仓位推进。
 */
export function estimateStepLots(
  volume: number,
  steps: PositionPlanStep[],
  info?: SymbolInfo,
  side: Side = 'buy',
  plan?: PositionPlan | null,
): { rows: PlanLotEstimate[]; remaining: number } {
  const step = info?.volumeStep && info.volumeStep > 0 ? info.volumeStep : 0.01;
  const min = Math.max(info?.minVolume ?? 0, step);
  const decimals = step >= 1 ? 0 : step >= 0.1 ? 1 : step >= 0.01 ? 2 : 3;
  const round = (value: number) => Number(value.toFixed(decimals));
  const initial =
    plan?.volumeBase === 'initial' && plan.initialVolume != null && plan.initialVolume > 0
      ? plan.initialVolume
      : null;

  // 多单从低价档先触发，空单从高价档先触发
  const ordered = [...steps].sort((a, b) => (side === 'sell' ? b.price - a.price : a.price - b.price));
  let remaining = volume;
  const rows = ordered.map((item) => {
    if (item.done || item.skipped || item.closePercent == null) {
      return { id: item.id, lots: 0, remaining, skipped: !!item.skipped };
    }
    const basis = initial ?? remaining;
    const raw = Math.min(
      Math.floor((basis * item.closePercent) / 100 / step + 1e-9) * step,
      remaining,
    );
    let lots = round(raw);
    if (lots < min - 1e-9) {
      return { id: item.id, lots: 0, remaining, skipped: true };
    }
    // 新口径下剩下的不足最小手数时，这一档把余量一起平掉；旧口径保持「平不干净就不平」
    if (remaining - lots < min - 1e-9) {
      if (initial == null) return { id: item.id, lots: 0, remaining, skipped: true };
      lots = round(remaining);
    }
    remaining = round(remaining - lots);
    return { id: item.id, lots, remaining, skipped: false };
  });
  return { rows, remaining };
}

/** 一句话摘要，例如 `1.0R 平50% · 2.0R 平30%` */
export function planSummary(
  position: Position,
  plan: PositionPlan | null | undefined,
): string {
  const steps = activeSteps(plan);
  if (steps.length === 0) return '—';
  return steps
    .map((step) => {
      const r = stepAtR(step, position, plan);
      const where = r != null ? `${r.toFixed(1)}R` : String(step.price);
      return step.closePercent != null ? `${where} 平${step.closePercent}%` : `${where} 移保本`;
    })
    .join(' · ');
}
