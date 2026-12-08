import { describe, expect, it } from 'vitest';
import { SessionProfileData, type HistoryFetcher } from './profileData';
import type { ProfileBar } from './profileMath';

const START = 1_800_000_000;
const WIN = { start: START, end: START + 3600 };

function barAt(time: number, volume = 1): ProfileBar {
  return { time, open: 100, high: 101, low: 99, close: 100.5, volume };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('SessionProfileData', () => {
  it('fetches 1m bars and clips them to the session window', async () => {
    const calls: { resolution: string; from: number; to: number; count: number }[] = [];
    const fetcher: HistoryFetcher = async (_symbol, resolution, from, to, count) => {
      calls.push({ resolution, from, to, count });
      return [barAt(from - 60), barAt(from), barAt(to - 60), barAt(to)];
    };
    const data = new SessionProfileData({ fetcher, now: () => 0 });

    const bars = await data.get('USTEC', WIN);

    expect(bars.map((bar) => bar.time)).toEqual([START, WIN.end - 60]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      resolution: '1',
      from: WIN.start,
      to: WIN.end,
      count: 64,
    });
  });

  it('falls back to 5m when 1m is rejected', async () => {
    const resolutions: string[] = [];
    const fetcher: HistoryFetcher = async (_symbol, resolution, from) => {
      resolutions.push(resolution);
      if (resolution === '1') throw new Error('no m1');
      return [barAt(from + 60)];
    };
    const data = new SessionProfileData({ fetcher, now: () => 0 });

    const bars = await data.get('AUDCAD', WIN);

    expect(resolutions).toEqual(['1', '5']);
    expect(bars).toHaveLength(1);
  });

  it('falls back to 5m when 1m is empty', async () => {
    const fetcher: HistoryFetcher = async (_symbol, resolution, from) => {
      if (resolution === '1') return [];
      return [barAt(from - 60), barAt(from + 60)];
    };
    const data = new SessionProfileData({ fetcher, now: () => 0 });

    const bars = await data.get('BTCUSD', WIN);

    expect(bars.map((bar) => bar.time)).toEqual([START + 60]);
  });

  it('caches a historical session by symbol and window', async () => {
    let calls = 0;
    const fetcher: HistoryFetcher = async (_symbol, _resolution, from) => {
      calls += 1;
      return [barAt(from + 60)];
    };
    const data = new SessionProfileData({ fetcher, now: () => 0 });

    await data.get('X', WIN);
    await data.get('X', WIN);
    expect(calls).toBe(1);

    await data.get('Y', WIN);
    expect(calls).toBe(2);

    await data.get('X', { start: WIN.start + 3600, end: WIN.end + 3600 });
    expect(calls).toBe(3);
  });

  it('refreshes a live session after the TTL but keeps history cached', async () => {
    let now = 0;
    let calls = 0;
    const fetcher: HistoryFetcher = async (_symbol, _resolution, from) => {
      calls += 1;
      return [barAt(from + 60)];
    };
    const data = new SessionProfileData({ fetcher, now: () => now, liveTtlMs: 1000 });

    await data.get('X', WIN, true);
    now = 500;
    await data.get('X', WIN, true);
    expect(calls).toBe(1);

    now = 1500;
    await data.get('X', WIN, true);
    expect(calls).toBe(2);
  });

  it('backs off before retrying an empty session', async () => {
    let now = 0;
    let calls = 0;
    const fetcher: HistoryFetcher = async () => {
      calls += 1;
      return [];
    };
    const data = new SessionProfileData({ fetcher, now: () => now, retryMs: 1000 });

    expect(await data.get('X', WIN)).toEqual([]);
    expect(calls).toBe(2); // 1m then 5m

    await data.get('X', WIN);
    expect(calls).toBe(2);

    now = 1001;
    await data.get('X', WIN);
    expect(calls).toBe(4);
  });

  it('dedupes concurrent requests for the same session', async () => {
    let calls = 0;
    let release: ((bars: ProfileBar[]) => void) | null = null;
    const fetcher: HistoryFetcher = () => {
      calls += 1;
      return new Promise<ProfileBar[]>((resolve) => {
        release = resolve;
      });
    };
    const data = new SessionProfileData({ fetcher, now: () => 0 });

    const first = data.get('X', WIN);
    const second = data.get('X', WIN);
    expect(calls).toBe(1);

    release!([barAt(START + 60)]);
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual(b);
    expect(a).toHaveLength(1);
  });

  it('limits concurrent gateway requests and queues the rest', async () => {
    let active = 0;
    let maxActive = 0;
    let calls = 0;
    const gates: (() => void)[] = [];
    const fetcher: HistoryFetcher = async (_symbol, _resolution, from) => {
      calls += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => {
        gates.push(() => {
          active -= 1;
          resolve();
        });
      });
      return [barAt(from + 60)];
    };
    const data = new SessionProfileData({ fetcher, now: () => 0, concurrency: 2 });
    const windows = [0, 1, 2, 3].map((index) => ({
      start: START + index * 3600,
      end: START + (index + 1) * 3600,
    }));

    const pending = windows.map((window) => data.get('X', window));
    await flush();
    expect(calls).toBe(2);
    expect(active).toBe(2);

    gates.shift()!();
    await flush();
    expect(calls).toBe(3);
    expect(active).toBe(2);

    gates.shift()!();
    await flush();
    expect(calls).toBe(4);

    while (gates.length > 0) gates.shift()!();
    await Promise.all(pending);
    expect(maxActive).toBeLessThanOrEqual(2);
  });

  it('evicts the least recently used session', async () => {
    let calls = 0;
    const fetcher: HistoryFetcher = async (_symbol, _resolution, from) => {
      calls += 1;
      return [barAt(from + 60)];
    };
    const data = new SessionProfileData({ fetcher, now: () => 0, maxEntries: 2 });

    await data.get('X', { start: START, end: START + 3600 });
    await data.get('X', { start: START + 3600, end: START + 7200 });
    await data.get('X', { start: START + 7200, end: START + 10800 });
    expect(calls).toBe(3);

    await data.get('X', { start: START, end: START + 3600 });
    expect(calls).toBe(4);
  });

  it('returns empty after dispose and does not start queued work', async () => {
    let calls = 0;
    const gates: (() => void)[] = [];
    const fetcher: HistoryFetcher = async (_symbol, _resolution, from) => {
      calls += 1;
      await new Promise<void>((resolve) => gates.push(resolve));
      return [barAt(from + 60)];
    };
    const data = new SessionProfileData({ fetcher, concurrency: 1, now: () => 0 });

    const first = data.get('X', { start: START, end: START + 3600 });
    const second = data.get('X', { start: START + 7200, end: START + 10800 });
    expect(calls).toBe(1);

    data.dispose();
    expect(await second).toEqual([]);

    gates.shift()!();
    expect(await first).toEqual([]);
    expect(calls).toBe(1);
  });
});
