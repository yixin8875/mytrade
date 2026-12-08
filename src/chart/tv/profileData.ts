import { gateway } from '../../gateway/client';
import type { Bar } from '../../gateway/types';
import type { ProfileBar } from './profileMath';

/**
 * 会话分布的 M1 数据源。
 *
 * 每张图、每个可见会话单独按 [start, end) 向网关要 1 分钟 K 线，按会话
 * 起点缓存；历史会话不再刷新，正在进行的会话 60 秒后重取。1 分钟拿不到
 * （部分券商/品种不提供）时退到 5 分钟：TPO 每 30 分钟的字母不受影响，
 * SVP 的价格分布会粗一些。
 *
 * 网关在区间无数据时会往更早的区间回溯（为了图表跨周末翻页），所以这里
 * 把返回结果再按 [start, end) 过滤一次，避免把别的会话的数据算进来。
 */

export type HistoryFetcher = (
  symbol: string,
  resolution: string,
  from: number,
  to: number,
  count: number,
) => Promise<ProfileBar[]>;

export interface ProfileDataOptions {
  fetcher?: HistoryFetcher;
  /** 缓存多少个会话（按最近使用淘汰） */
  maxEntries?: number;
  /** 同时最多几个网关请求 */
  concurrency?: number;
  /** 毫秒时间源，便于测试 */
  now?: () => number;
  liveTtlMs?: number;
  retryMs?: number;
}

export interface ProfileWindow {
  start: number;
  end: number;
}

interface CacheEntry {
  bars: ProfileBar[];
  at: number;
  live: boolean;
}

const DEFAULT_LIVE_TTL_MS = 60_000;
const DEFAULT_RETRY_MS = 30_000;
const MAX_RETRY_ENTRIES = 64;

function resolutionSeconds(resolution: string): number {
  if (resolution === '1') return 60;
  if (resolution === '5') return 300;
  const minutes = Number(resolution);
  return Number.isFinite(minutes) && minutes > 0 ? minutes * 60 : 60;
}

function countFor(start: number, end: number, resolution: string): number {
  const span = Math.max(1, end - start);
  return Math.min(5000, Math.max(10, Math.ceil(span / resolutionSeconds(resolution)) + 4));
}

const defaultFetcher: HistoryFetcher = async (symbol, resolution, from, to, count) => {
  const result = await gateway.call<{ bars: Bar[] }>('history.get', {
    symbol,
    resolution,
    from,
    to,
    count,
  });
  return result.bars ?? [];
};

export class SessionProfileData {
  private readonly fetcher: HistoryFetcher;
  private readonly maxEntries: number;
  private readonly concurrency: number;
  private readonly now: () => number;
  private readonly liveTtlMs: number;
  private readonly retryMs: number;

  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<ProfileBar[]>>();
  private readonly retryAt = new Map<string, number>();
  private readonly queue: (() => void)[] = [];
  private active = 0;
  private disposed = false;

  constructor(options: ProfileDataOptions = {}) {
    this.fetcher = options.fetcher ?? defaultFetcher;
    this.maxEntries = Math.max(1, options.maxEntries ?? 24);
    this.concurrency = Math.max(1, options.concurrency ?? 3);
    this.now = options.now ?? (() => Date.now());
    this.liveTtlMs = Math.max(0, options.liveTtlMs ?? DEFAULT_LIVE_TTL_MS);
    this.retryMs = Math.max(0, options.retryMs ?? DEFAULT_RETRY_MS);
  }

  get(symbol: string, window: ProfileWindow, live = false): Promise<ProfileBar[]> {
    if (this.disposed || !symbol || !(window.end > window.start)) return Promise.resolve([]);
    const key = `${symbol}|${window.start}|${window.end}`;
    const now = this.now();

    const cached = this.cache.get(key);
    if (cached) {
      const stale = cached.live && now - cached.at > this.liveTtlMs;
      if (!stale) {
        // LRU：重新插入让它排到最后
        this.cache.delete(key);
        this.cache.set(key, cached);
        return Promise.resolve(cached.bars);
      }
      this.cache.delete(key);
    }

    const retryAt = this.retryAt.get(key);
    if (retryAt != null && now < retryAt) return Promise.resolve([]);

    const pending = this.inflight.get(key);
    if (pending) return pending;

    const task = this.load(symbol, window.start, window.end).then((bars) => {
      this.inflight.delete(key);
      if (this.disposed) return [];
      if (bars.length > 0) {
        this.cache.set(key, { bars, at: this.now(), live });
        this.retryAt.delete(key);
        this.trimCache();
      } else {
        // 空结果也缓存一小段时间，否则覆盖层每帧重试会把网关打满
        this.retryAt.set(key, this.now() + this.retryMs);
        this.trimRetry();
      }
      return bars;
    });
    this.inflight.set(key, task);
    return task;
  }

  clear(): void {
    this.cache.clear();
    this.retryAt.clear();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    // 让排队中的请求立刻结束，避免它们的 Promise 永远悬着
    const queued = this.queue.splice(0);
    for (const start of queued) start();
    this.cache.clear();
    this.inflight.clear();
    this.retryAt.clear();
  }

  private async load(symbol: string, start: number, end: number): Promise<ProfileBar[]> {
    const fetchResolution = async (resolution: string): Promise<ProfileBar[]> => {
      const count = countFor(start, end, resolution);
      const bars = await this.run(() => this.fetcher(symbol, resolution, start, end, count));
      return bars.filter(
        (bar) => Number.isFinite(bar.time) && bar.time >= start && bar.time < end,
      );
    };

    try {
      const bars = await fetchResolution('1');
      if (bars.length > 0) return bars;
    } catch {
      /* 1 分钟不可用，退到 5 分钟 */
    }
    try {
      return await fetchResolution('5');
    } catch {
      return [];
    }
  }

  private run<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      // dispose 之后连 5m 回退也不能再排队：队列已经被清空，不会再有人 drain
      if (this.disposed) {
        reject(new Error('profile data disposed'));
        return;
      }
      const startTask = () => {
        if (this.disposed) {
          reject(new Error('profile data disposed'));
          return;
        }
        this.active += 1;
        let promise: Promise<T>;
        try {
          promise = task();
        } catch (error) {
          this.active -= 1;
          this.drain();
          reject(error);
          return;
        }
        promise.then(
          (value) => {
            this.active -= 1;
            this.drain();
            resolve(value);
          },
          (error) => {
            this.active -= 1;
            this.drain();
            reject(error);
          },
        );
      };

      if (this.active < this.concurrency) startTask();
      else this.queue.push(startTask);
    });
  }

  private drain(): void {
    while (!this.disposed && this.active < this.concurrency && this.queue.length > 0) {
      this.queue.shift()?.();
    }
  }

  private trimCache(): void {
    while (this.cache.size > this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest == null) break;
      this.cache.delete(oldest);
    }
  }

  private trimRetry(): void {
    while (this.retryAt.size > MAX_RETRY_ENTRIES) {
      const oldest = this.retryAt.keys().next().value;
      if (oldest == null) break;
      this.retryAt.delete(oldest);
    }
  }
}
