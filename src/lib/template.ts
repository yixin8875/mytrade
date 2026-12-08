import type { RiskSettings, Side, TemplateStep, TradeTemplate } from '../gateway/types';
import { MAX_STEP_COUNT, normalizeClosePercent } from './planStep';

/** 模板最多带多少个阶段，与网关和持仓分批共用同一个上限 */
export const MAX_TEMPLATE_STEPS = MAX_STEP_COUNT;

/** 全新安装的默认模板：0.5% 风险 + 2R 止盈 + 1R 移到保本 */
export const DEFAULT_TEMPLATE: TradeTemplate = {
  id: 'default',
  name: '默认模板',
  riskMode: 'percent',
  riskPercent: 0.5,
  riskAmount: 100,
  rewardR: 2,
  steps: [{ atR: 1, closePercent: null, moveBreakeven: true }],
  autoApply: false,
};

/** 模板里的数字显示：2 → "2"，0.50 → "0.5" */
export function fmtNum(value: number): string {
  return `${Number(value.toFixed(2))}`;
}

/** 单个阶段：1R 平50%→保本 */
export function stepSummary(step: TemplateStep): string {
  return `${fmtNum(step.atR)}R${
    step.closePercent != null ? ` 平${fmtNum(step.closePercent)}%` : ''
  }${step.moveBreakeven ? '→保本' : ''}`;
}

/** 阶段一行摘要：1R 平50%→保本 · 2R→保本；没有阶段时说明成交后不管理 */
export function templateStepsSummary(template: TradeTemplate): string {
  if (!template.steps.length) return '成交后不管理';
  return template.steps.map(stepSummary).join(' · ');
}

/** 模板的风险口径换算成下单票的风险设置；模板一律强制自动手数 */
export function templateRisk(template: TradeTemplate): RiskSettings {
  return template.riskMode === 'amount'
    ? { mode: 'amount', value: template.riskAmount, auto: true }
    : { mode: 'percent', value: template.riskPercent, auto: true };
}

/** 模板风险文案：0.5% / 固定 100（可带账户货币） */
export function templateRiskLabel(template: TradeTemplate, currency = ''): string {
  if (template.riskMode !== 'amount') return `${fmtNum(template.riskPercent)}%`;
  const unit = currency ? ` ${currency}` : '';
  return `固定 ${fmtNum(template.riskAmount)}${unit}`;
}

/** 模板一行摘要：0.5% · 2R · 1R→保本；金额口径可带账户货币 */
export function templateSummary(template: TradeTemplate, currency = ''): string {
  const parts = [templateRiskLabel(template, currency)];
  if (template.rewardR > 0) parts.push(`${fmtNum(template.rewardR)}R`);
  parts.push(templateStepsSummary(template));
  return parts.join(' · ');
}

/**
 * 阶段清洗：R 必须为正、平仓比例留空或 0–100 之间（不含端点）、
 * 按 R 升序、最多 MAX_TEMPLATE_STEPS 条。
 * 存储层和编辑器都走同一份规则，避免设置页与下单票算出不同的结果。
 */
export function normalizeTemplateSteps(raw: unknown): TemplateStep[] {
  if (!Array.isArray(raw)) return [];
  const steps = raw
    .map((item) => {
      const source = (item ?? {}) as Record<string, unknown>;
      const atR = Number(source.atR);
      if (!Number.isFinite(atR) || atR <= 0 || atR > 100) return null;
      const closePercent = normalizeClosePercent(source.closePercent);
      return { atR, closePercent, moveBreakeven: source.moveBreakeven === true };
    })
    .filter((item): item is TemplateStep => item !== null)
    .sort((a, b) => a.atR - b.atR)
    .slice(0, MAX_TEMPLATE_STEPS);
  // 旧模板按「占剩余仓位」配置，合计可能超过 100%；新口径占开仓手数，
  // 按比例缩放到 100%，保留各档的相对份额。
  const total = steps.reduce((sum, step) => sum + (step.closePercent ?? 0), 0);
  if (total > 100) {
    const factor = 100 / total;
    for (const step of steps) {
      if (step.closePercent != null) {
        step.closePercent = Number((step.closePercent * factor).toFixed(2));
      }
    }
  }
  return steps;
}

export interface TpTargetInput {
  side: Side;
  /** 入场价（市价单跟随报价，挂单用委托价） */
  price: number;
  sl: number | null;
  rewardR: number;
  tick: number;
  digits: number;
}

/**
 * 按模板 R 倍数算止盈价：入场到止损的距离记作 1R，按 tick 对齐。
 * 缺入场价/止损、或模板不自动设止盈时返回 null。
 */
export function templateTpTarget({
  side,
  price,
  sl,
  rewardR,
  tick,
  digits,
}: TpTargetInput): number | null {
  if (!(price > 0) || sl == null || !(rewardR > 0)) return null;
  const risk = Math.abs(price - sl);
  if (!(risk > 0)) return null;
  const raw = side === 'buy' ? price + risk * rewardR : price - risk * rewardR;
  return tick > 0 ? Number((Math.round(raw / tick) * tick).toFixed(digits)) : raw;
}

/**
 * 追加一条「只移保本」阶段：到 R 时不平仓，只把止损移到开仓价。
 * 新阶段不占平仓预算，R 默认接在最后一档之后。
 */
export function appendBreakevenStep(steps: TemplateStep[]): TemplateStep[] {
  const last = steps[steps.length - 1];
  return normalizeTemplateSteps([
    ...steps,
    { atR: last ? last.atR + 1 : 1, closePercent: null, moveBreakeven: true },
  ]);
}

/**
 * 新加阶段的默认比例：不改动已有阶段，只把「100 − 已分配」在
 * 新阶段和最终止盈（模板 rewardR > 0 时）之间平分；不足 1% 时留空（只移保本）。
 */
export function nextTemplateStepPercent(template: TradeTemplate): number | null {
  const allocated = template.steps.reduce(
    (sum, step) => sum + (step.closePercent ?? 0),
    0,
  );
  const remaining = Math.max(0, 100 - allocated);
  if (remaining < 1) return null;
  const shares = 1 + (template.rewardR > 0 ? 1 : 0);
  return Math.max(1, Math.min(99, Math.floor((remaining / shares) * 100) / 100));
}

/** 启用模板后风险被改过（换模式、关自动手数、改数值）都算偏离 */
export function isRiskDeviated(template: TradeTemplate, risk: RiskSettings): boolean {
  const target = templateRisk(template);
  return (
    risk.mode !== target.mode ||
    !risk.auto ||
    Math.abs(risk.value - target.value) > 1e-9
  );
}

/** 模板止盈是否被手动改过；半跳以内视为一致 */
export function isTpManual(tpTarget: number | null, tp: number | null, tick: number): boolean {
  if (tpTarget == null || tp == null) return false;
  return Math.abs(tp - tpTarget) > (tick || 1e-9) / 2;
}
