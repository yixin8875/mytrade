import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  LibrarySymbolInfo,
  ResolutionString,
} from '../../../public/charting_library/charting_library';

/**
 * 断线重连（睡眠/切网/网关重启）后，网关数据源必须：
 * 1. 重发 bars.subscribe，否则网关侧订阅丢失就再也收不到推送；
 * 2. 调用图表库的 onResetCacheNeededCallback，否则已打开的图会停在断线前那根 K 线上，
 *    只有手动切周期才会恢复（现象：5 分钟图不动、切到别的周期正常）。
 */
const h = vi.hoisted(() => {
  const stateHandlers = new Set<(state: string) => void>();
  const barHandlers = new Set<(data: unknown) => void>();
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const gateway = {
    state: 'open' as string,
    call(method: string, params: Record<string, unknown> = {}) {
      calls.push({ method, params });
      return Promise.resolve({});
    },
    on(event: string, handler: (data: unknown) => void) {
      if (event === 'bar') barHandlers.add(handler);
      return () => barHandlers.delete(handler);
    },
    onState(handler: (state: string) => void) {
      stateHandlers.add(handler);
      handler(gateway.state);
      return () => stateHandlers.delete(handler);
    },
  };
  return { gateway, stateHandlers, barHandlers, calls };
});

vi.mock('../../gateway/client', () => ({ gateway: h.gateway }));

import { GatewayDatafeed } from './datafeed';

const INFO = { name: 'EURUSD' } as LibrarySymbolInfo;
const RES = '5' as ResolutionString;

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function setState(state: string): void {
  // 与 GatewayClient 一致：只在状态真正变化时通知订阅者
  if (h.gateway.state === state) return;
  h.gateway.state = state;
  for (const handler of [...h.stateHandlers]) handler(state);
}

function subscribe(feed: GatewayDatafeed, onReset: () => void = () => {}) {
  const ticks: unknown[] = [];
  // 显式标注参数：CI 用 scripts/stub-charting-library.mjs 的 any 占位类型，
  // SubscribeBarsCallback 不再提供上下文类型，strict 下会报隐式 any
  feed.subscribeBars(INFO, RES, (bar: unknown) => ticks.push(bar), 'guid-1', onReset);
  return ticks;
}

describe('GatewayDatafeed 断线重连', () => {
  beforeEach(() => {
    h.calls.length = 0;
    h.stateHandlers.clear();
    h.barHandlers.clear();
    h.gateway.state = 'open';
  });

  it('订阅带上数据源身份，推送的秒级时间转成毫秒', () => {
    const feed = new GatewayDatafeed();
    const ticks = subscribe(feed);

    expect(h.calls[0].method).toBe('bars.subscribe');
    expect(h.calls[0].params).toMatchObject({ symbol: 'EURUSD', resolution: '5' });
    expect(typeof h.calls[0].params.subscriber).toBe('string');

    const pushed = {
      symbol: 'EURUSD',
      resolution: '5',
      bar: { time: 60, open: 1, high: 1.2, low: 0.9, close: 1.1, volume: 3 },
    };
    for (const handler of [...h.barHandlers]) handler(pushed);
    expect(ticks).toEqual([
      { time: 60_000, open: 1, high: 1.2, low: 0.9, close: 1.1, volume: 3 },
    ]);
    feed.dispose();
  });

  it('重连后重发同一身份的订阅，并通知图表库丢弃旧序列', async () => {
    const feed = new GatewayDatafeed();
    const onReset = vi.fn();
    subscribe(feed, onReset);
    const subscriber = h.calls[0].params.subscriber;

    setState('closed');
    setState('open');
    await flush();

    const resubscribed = h.calls.filter((call) => call.method === 'bars.subscribe');
    expect(resubscribed).toHaveLength(2);
    expect(resubscribed[1].params).toEqual({
      symbol: 'EURUSD',
      resolution: '5',
      subscriber,
    });
    expect(onReset).toHaveBeenCalledTimes(1);
    feed.dispose();
  });

  it('建图时网关已连接不触发重取，避免多取一次历史', async () => {
    const feed = new GatewayDatafeed();
    const onReset = vi.fn();
    subscribe(feed, onReset);

    await flush();

    expect(onReset).not.toHaveBeenCalled();
    expect(h.calls.filter((call) => call.method === 'bars.subscribe')).toHaveLength(1);
    feed.dispose();
  });

  it('退订和销毁都只退自己的订阅', () => {
    const feed = new GatewayDatafeed();
    subscribe(feed);
    const subscriber = h.calls[0].params.subscriber;

    feed.unsubscribeBars('guid-1');
    expect(h.calls.at(-1)).toEqual({
      method: 'bars.unsubscribe',
      params: { symbol: 'EURUSD', resolution: '5', subscriber },
    });

    feed.subscribeBars(INFO, RES, () => {}, 'guid-2', () => {});
    feed.dispose();
    expect(h.calls.at(-1)).toEqual({
      method: 'bars.unsubscribe',
      params: { symbol: 'EURUSD', resolution: '5', subscriber },
    });
    // 销毁后不再监听网关状态，避免重连时给已销毁的图重发订阅
    expect(h.stateHandlers.size).toBe(0);
    expect(h.barHandlers.size).toBe(0);
  });
});
