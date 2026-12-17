import type { ChallengeStatus, ChallengeView, RiskStatus } from '../gateway/types';
import { fmtMoney, fmtServerDay } from './format';

/** 通知中心里的一条待发布提醒；desktop = 同时弹系统通知 */
export type NoticeKind = 'info' | 'success' | 'error' | 'warning';

export interface NoticeDraft {
  kind: NoticeKind;
  text: string;
  desktop?: boolean;
}

function dailyUsage(risk: RiskStatus): number | null {
  if (!(risk.dailyLossLimit > 0)) return null;
  return risk.dailyLoss / risk.dailyLossLimit;
}

/**
 * 比较相邻两次风控快照，返回需要提醒的变化。
 * 首次快照（prev 为空）不提醒，避免启动时把当前停机状态当成新事件。
 */
export function riskNotices(prev: RiskStatus | null, next: RiskStatus | null): NoticeDraft[] {
  if (!prev || !next) return [];
  const out: NoticeDraft[] = [];

  if (!prev.halted && next.halted) {
    out.push({
      kind: 'error',
      text: `风控已停机：${next.haltReason || '已禁止开仓'}`,
      desktop: true,
    });
  } else if (prev.halted && !next.halted) {
    out.push({ kind: 'success', text: '风控已解除停机' });
  }

  const prevThrottled = !!(prev.sizeCutActive || prev.sizeCutPending);
  const nextThrottled = !!(next.sizeCutActive || next.sizeCutPending);
  const prevUntil = prev.sizeCutUntil ?? 0;
  const nextUntil = next.sizeCutUntil ?? 0;
  const factor = next.sizeCutFactor ?? 1;
  const untilText = nextUntil ? fmtServerDay(nextUntil) : '';
  if (!prevThrottled && nextThrottled) {
    out.push({
      kind: 'warning',
      text: next.sizeCutPending
        ? `已触发大额亏损，${fmtServerDay(next.sizeCutStart)} 起仓位降档：单笔上限 ×${factor}，至 ${untilText} 恢复`
        : `亏损降档中：单笔上限 ×${factor}，至 ${untilText} 恢复`,
      desktop: true,
    });
  } else if (prevThrottled && !nextThrottled) {
    out.push({ kind: 'success', text: '亏损降档已结束，仓位上限恢复' });
  } else if (nextThrottled && nextUntil > prevUntil) {
    out.push({
      kind: 'warning',
      text: `再次触发大额亏损，亏损降档延长至 ${untilText}`,
      desktop: true,
    });
  } else if (prev.sizeCutPending && next.sizeCutActive) {
    out.push({
      kind: 'warning',
      text: `亏损降档已生效：单笔上限 ×${factor}，至 ${untilText} 恢复`,
    });
  }

  const before = dailyUsage(prev);
  const after = dailyUsage(next);
  if (before != null && after != null) {
    if (before < 1 && after >= 1) {
      out.push({
        kind: 'error',
        text: `今日亏损已用尽额度 ${fmtMoney(next.dailyLoss)} / ${fmtMoney(next.dailyLossLimit)}`,
        desktop: true,
      });
    } else if (before < 0.8 && after >= 0.8) {
      out.push({
        kind: 'warning',
        text: `今日亏损已达额度 ${Math.round(after * 100)}%`,
        desktop: true,
      });
    }
  }

  if (!next.halted && prev.canTrade && !next.canTrade && next.blockReason) {
    out.push({ kind: 'info', text: `暂不可开仓：${next.blockReason}` });
  }

  const prevNaked = (prev.nakedPositions ?? 0) + (prev.nakedOrders ?? 0);
  const nextNaked = (next.nakedPositions ?? 0) + (next.nakedOrders ?? 0);
  if (nextNaked > prevNaked) {
    const bits: string[] = [];
    if (next.nakedPositions) bits.push(`持仓 ${next.nakedPositions} 个`);
    if (next.nakedOrders) bits.push(`挂单 ${next.nakedOrders} 个`);
    out.push({
      kind: 'error',
      text: `发现未设置止损的${bits.join('、')}，已禁止开新仓`,
      desktop: true,
    });
  }

  return out;
}

/**
 * 挑战状态变化提醒。首次采样（prev 为空）只用于建立基线，不提醒；
 * 状态没变时也返回 null，轮询不会重复弹。
 */
export function challengeNotice(
  prev: ChallengeStatus | null,
  view: ChallengeView | null,
): NoticeDraft | null {
  const next = view?.progress?.status ?? null;
  if (!prev || !next || prev === next) return null;
  const name = view?.config?.name || '挑战';

  switch (next) {
    case 'daily_loss':
      return { kind: 'error', text: `${name}：触发单日亏损上限`, desktop: true };
    case 'total_loss':
      return { kind: 'error', text: `${name}：触发总回撤上限`, desktop: true };
    case 'passed': {
      const pct = view?.progress?.profitPct;
      const suffix = pct == null ? '' : `（${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%）`;
      return { kind: 'success', text: `${name}：目标已达成${suffix}`, desktop: true };
    }
    case 'expired':
      return { kind: 'info', text: `${name}：挑战已到期` };
    default:
      return null;
  }
}
