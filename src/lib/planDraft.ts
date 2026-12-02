import type {
  Position,
  PositionPlan,
  PositionPlanStep,
  SymbolInfo,
} from '../gateway/types';
import {
  MAX_PLAN_STEPS,
  estimateStepLots,
  halfTick,
  nextStepPrice,
  planRebalance,
  roundToTick,
  suggestedStepPercent,
  validatePlanStep,
  type PlanLotEstimate,
} from './plan';

/**
 * 图上/托盘共用的「加一档」草稿：确认前不写网关。
 * 这里只做纯计算，提交动作由调用方执行。
 */
export interface PlanDraft {
  ticket: number;
  price: number;
  percent: string;
}

/** 草稿档在预估手数时使用的临时 step（不会被提交） */
export function draftStep(draft: PlanDraft): PositionPlanStep {
  return {
    id: '__draft__',
    price: draft.price,
    closePercent: Number(draft.percent),
    moveBreakeven: false,
    done: false,
    skipped: false,
    atR: null,
  };
}

/**
 * 计算一份新档草稿。price 为空时按 R 位挑一个安全默认价；
 * 传入 price 时（图上的拖拽落点）只按该价校验。
 */
export function buildPlanDraft(
  position: Position,
  info: SymbolInfo | undefined,
  plan: PositionPlan | null | undefined,
  options: { price?: number; currentPrice?: number | null } = {},
): { draft: PlanDraft } | { error: string } {
  if ((plan?.steps.length ?? 0) >= MAX_PLAN_STEPS) {
    return { error: `最多添加 ${MAX_PLAN_STEPS} 档分批止盈` };
  }
  if (position.volume <= (info?.minVolume ?? 0.01) + 1e-9) {
    return { error: '仓位已是最小手数，无法分批' };
  }
  const rebalance = planRebalance(position, plan, 1);
  const percent = rebalance?.perStep ?? suggestedStepPercent(position, plan);
  if (percent < 1) {
    return {
      error: rebalance
        ? '剩余比例不足，无法再加一档'
        : '剩余可分配比例已用满，请先调整或删除现有档位',
    };
  }
  const price =
    options.price != null && Number.isFinite(options.price)
      ? roundToTick(options.price, info)
      : nextStepPrice(position, plan, info, options.currentPrice);
  const problem = validatePlanStep(
    { price, closePercent: percent },
    position,
    plan,
    info,
    undefined,
    { rebalance: rebalance != null },
  );
  if (problem) return { error: problem };
  return { draft: { ticket: position.ticket, price, percent: String(percent) } };
}

/** 预览里的手数：把草稿档和其它档位一起估算，只读不提交 */
export function planDraftLots(
  position: Position,
  draft: PlanDraft,
  info?: SymbolInfo,
): PlanLotEstimate | null {
  if (draft.ticket !== position.ticket) return null;
  const target = planRebalance(position, position.plan ?? null, 1);
  const percent = target ? target.perStep : Number(draft.percent);
  if (!Number.isFinite(percent) || percent <= 0) return null;
  const effective = { ...draft, percent: String(percent) };
  const { rows } = estimateStepLots(
    position.volume,
    [...(position.plan?.steps ?? []), draftStep(effective)],
    info,
    position.side,
    position.plan ?? null,
  );
  return rows.find((row) => row.id === '__draft__') ?? null;
}

/** 确认前的完整校验：价格/比例规则 + 当前手数能不能拆开 */
export function planDraftProblem(
  position: Position,
  draft: PlanDraft,
  info?: SymbolInfo,
): string | null {
  if (draft.ticket !== position.ticket) return '找不到对应的持仓';
  const target = planRebalance(position, position.plan ?? null, 1);
  const percent = target ? target.perStep : Number(draft.percent);
  if (target && percent < 1) return '剩余比例不足，无法再加一档';
  const problem = validatePlanStep(
    { price: draft.price, closePercent: percent },
    position,
    position.plan ?? null,
    info,
    undefined,
    { rebalance: target != null },
  );
  if (problem) return problem;
  const preview = planDraftLots(
    position,
    { ...draft, percent: String(percent) },
    info,
  );
  if (!preview || preview.skipped || preview.lots <= 0) return '这一档按当前手数拆不开';
  return null;
}

/**
 * 拖出来的价位是否已经被现价越过：确认后会立刻触发。
 * 只用于提示，不当成错误——用户可能就是想在现价附近减仓。
 */
export function isPlanDraftCrossed(
  position: Position,
  draft: PlanDraft,
  currentPrice: number | null | undefined,
  info?: SymbolInfo,
): boolean {
  if (currentPrice == null || !Number.isFinite(currentPrice)) return false;
  const half = halfTick(info);
  return position.side === 'buy'
    ? currentPrice >= draft.price - half
    : currentPrice <= draft.price + half;
}
