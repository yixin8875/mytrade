import { describe, expect, it } from 'vitest';
import { createPositionEventGate, tradeEventText, tradeSoundKind } from './tradeEvents';
import type { PositionEvent } from '../gateway/types';

function opened(overrides: Partial<PositionEvent> = {}): PositionEvent {
  return {
    type: 'opened',
    ticket: 101,
    symbol: 'XAUUSD',
    side: 'buy',
    volume: 0.1,
    price: 3980.5,
    partial: false,
    at: 1_700_000_000,
    ...overrides,
  };
}

function closed(overrides: Partial<PositionEvent> = {}): PositionEvent {
  return {
    type: 'closed',
    ticket: 101,
    symbol: 'XAUUSD',
    side: 'buy',
    volume: 0.1,
    price: 3995,
    partial: false,
    at: 1_700_000_000,
    reason: 'tp',
    profit: 11.4,
    ...overrides,
  };
}

describe('tradeSoundKind', () => {
  it('成交用成交音', () => {
    expect(tradeSoundKind(opened())).toBe('fill');
  });

  it('止盈、止损、强平各有归属', () => {
    expect(tradeSoundKind(closed({ reason: 'tp' }))).toBe('tp');
    expect(tradeSoundKind(closed({ reason: 'sl' }))).toBe('sl');
    expect(tradeSoundKind(closed({ reason: 'so' }))).toBe('sl');
  });

  it('手动/其它平仓用普通平仓音', () => {
    expect(tradeSoundKind(closed({ reason: 'manual' }))).toBe('close');
    expect(tradeSoundKind(closed({ reason: 'other' }))).toBe('close');
  });
});

describe('tradeEventText', () => {
  it('成交文案带方向、手数与成交价', () => {
    expect(tradeEventText(opened())).toBe('成交：XAUUSD 买入 0.1 手 @ 3980.5');
    expect(tradeEventText(opened({ side: 'sell', price: null }))).toBe(
      '成交：XAUUSD 卖出 0.1 手',
    );
  });

  it('止盈/止损/强平/普通平仓文案可区分', () => {
    expect(tradeEventText(closed({ reason: 'tp' }))).toBe(
      '止盈平仓：XAUUSD 0.1 手，盈亏 +11.40',
    );
    expect(tradeEventText(closed({ reason: 'sl', profit: -5.2 }))).toBe(
      '止损平仓：XAUUSD 0.1 手，盈亏 -5.20',
    );
    expect(tradeEventText(closed({ reason: 'so' }))).toContain('强制平仓');
    expect(tradeEventText(closed({ reason: 'manual' }))).toContain('平仓：');
  });

  it('部分平仓标注且隐私模式下遮掉金额', () => {
    const text = tradeEventText(closed({ reason: 'tp', partial: true }), true);
    expect(text).toBe('止盈平仓：XAUUSD 0.1 手（部分），盈亏 ••••');
  });

  it('没有盈亏数据时不拼金额', () => {
    expect(tradeEventText(closed({ reason: 'other', profit: null }))).toBe(
      '平仓：XAUUSD 0.1 手',
    );
  });
});

describe('createPositionEventGate', () => {
  it('同一事件在 TTL 内只放行一次', () => {
    const accept = createPositionEventGate(5000);
    expect(accept(opened(), 1000)).toBe(true);
    expect(accept(opened(), 2000)).toBe(false);
    expect(accept(opened(), 7000)).toBe(true);
  });

  it('不同事件各自放行', () => {
    const accept = createPositionEventGate();
    expect(accept(opened(), 1000)).toBe(true);
    expect(accept(closed(), 1000)).toBe(true);
    expect(accept(opened({ ticket: 102 }), 1000)).toBe(true);
  });

  it('超出容量时丢最旧条目，不无限增长', () => {
    const accept = createPositionEventGate(60_000);
    for (let index = 0; index < 80; index += 1) {
      expect(accept(opened({ ticket: index }), 1000)).toBe(true);
    }
    // 最早的事件已经被挤出缓存，可以再次放行
    expect(accept(opened({ ticket: 0 }), 1000)).toBe(true);
  });
});
