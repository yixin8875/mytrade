/**
 * 成交/平仓事件的文案与音型选择。
 *
 * 网关把持仓快照差异发布成 `positionEvent`；这里只做纯映射，
 * 方便单测覆盖「成交 / 止盈 / 止损 / 普通平仓」四种听觉区分。
 */

import type { BeepKind } from './alert';
import type { PositionEvent } from '../gateway/types';

/** 同一个事件该用哪种提示音；返回 null 表示不响 */
export function tradeSoundKind(event: PositionEvent): BeepKind | null {
  if (event.type === 'opened') return 'fill';
  if (event.reason === 'tp') return 'tp';
  // 爆仓/强平听感和止损一样是坏消息，用同一组下行音
  if (event.reason === 'sl' || event.reason === 'so') return 'sl';
  return 'close';
}

function trimNumber(value: number, digits: number): string {
  if (!Number.isFinite(value)) return '—';
  return String(Number(value.toFixed(digits)));
}

/** 事件对应的 toast 文案；masked 为真时不显示盈亏金额 */
export function tradeEventText(event: PositionEvent, masked = false): string {
  const side = event.side === 'buy' ? '买入' : '卖出';
  const volume = trimNumber(event.volume, 2);
  const partial = event.partial ? '（部分）' : '';
  if (event.type === 'opened') {
    const price =
      event.price == null || !Number.isFinite(event.price)
        ? ''
        : ` @ ${trimNumber(event.price, 5)}`;
    return `成交：${event.symbol} ${side} ${volume} 手${price}`;
  }
  const label =
    event.reason === 'tp'
      ? '止盈平仓'
      : event.reason === 'sl'
        ? '止损平仓'
        : event.reason === 'so'
          ? '强制平仓'
          : '平仓';
  const profit =
    event.profit == null || !Number.isFinite(event.profit)
      ? ''
      : masked
        ? '，盈亏 ••••'
        : `，盈亏 ${event.profit >= 0 ? '+' : ''}${event.profit.toFixed(2)}`;
  return `${label}：${event.symbol} ${volume} 手${partial}${profit}`;
}

/**
 * 同一事件在 TTL 内只放行一次：网关重发或 handler 重复注册时不会叠着响。
 * 以事件内容做键，重连后的历史事件不会进入这里（网关只在差异出现时发布）。
 */
export function createPositionEventGate(
  ttlMs = 5000,
): (event: PositionEvent, now?: number) => boolean {
  const seen = new Map<string, number>();
  return (event, now = Date.now()) => {
    const key = JSON.stringify([
      event.type,
      event.ticket,
      event.volume,
      event.price,
      event.reason ?? '',
      event.partial,
    ]);
    const last = seen.get(key);
    if (last != null && now - last < ttlMs) return false;
    seen.set(key, now);
    if (seen.size > 64) {
      for (const [item, at] of seen) {
        if (now - at >= ttlMs) seen.delete(item);
      }
      while (seen.size > 64) {
        const oldest = seen.keys().next().value;
        if (oldest == null) break;
        seen.delete(oldest);
      }
    }
    return true;
  };
}
