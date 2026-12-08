import { describe, expect, it } from 'vitest';
import {
  autoSessionSpec,
  enumerateSessions,
  nextSessionStart,
  nyToUtc,
  nyWall,
  sessionLabel,
  sessionStartFor,
  tradingDayKey,
  type SessionSpec,
} from './sessionTime';

const at = (year: number, month: number, day: number, hour: number, minute = 0) =>
  Date.UTC(year, month - 1, day, hour, minute) / 1000;

const FUTURES: SessionSpec = { tz: 'NY', boundaryHour: 18 };
const FX: SessionSpec = { tz: 'NY', boundaryHour: 17 };
const CRYPTO: SessionSpec = { tz: 'UTC', boundaryHour: 0 };

describe('autoSessionSpec', () => {
  it('maps symbol types to exchange sessions', () => {
    expect(autoSessionSpec('forex')).toEqual({ tz: 'NY', boundaryHour: 17 });
    expect(autoSessionSpec('index')).toEqual({ tz: 'NY', boundaryHour: 18 });
    expect(autoSessionSpec('commodity')).toEqual({ tz: 'NY', boundaryHour: 18 });
    expect(autoSessionSpec('crypto')).toEqual({ tz: 'UTC', boundaryHour: 0 });
    expect(autoSessionSpec('unknown')).toEqual({ tz: 'NY', boundaryHour: 18 });
  });
});

describe('sessionStartFor', () => {
  it('splits a New York trading day at 18:00', () => {
    // 2026-12-08 19:00 UTC = 14:00 EST -> still in the session that started Dec 7
    expect(sessionStartFor(at(2026, 12, 8, 19), FUTURES, 0)).toBe(at(2026, 12, 7, 23));
    // 2026-12-09 00:00 UTC = 19:00 EST -> new session started Dec 8 18:00
    expect(sessionStartFor(at(2026, 12, 9, 0), FUTURES, 0)).toBe(at(2026, 12, 8, 23));
  });

  it('uses 17:00 for forex', () => {
    expect(sessionStartFor(at(2026, 12, 8, 22), FX, 0)).toBe(at(2026, 12, 8, 22));
    expect(sessionStartFor(at(2026, 12, 8, 21, 59), FX, 0)).toBe(at(2026, 12, 7, 22));
  });

  it('subtracts the broker server offset before converting', () => {
    const offset = 7_200;
    const chartTime = at(2026, 12, 8, 19) + offset;
    expect(sessionStartFor(chartTime, FUTURES, offset)).toBe(at(2026, 12, 7, 23) + offset);
  });

  it('splits crypto at UTC midnight', () => {
    expect(sessionStartFor(at(2026, 12, 8, 5), CRYPTO, 0)).toBe(at(2026, 12, 8, 0));
    expect(sessionStartFor(at(2026, 12, 8, 0), CRYPTO, 0)).toBe(at(2026, 12, 8, 0));
  });
});

describe('nextSessionStart', () => {
  it('handles 23-hour sessions on the spring DST change', () => {
    // US DST starts 2026-03-08: 18:00 New York moves from 23:00 UTC to 22:00 UTC.
    expect(nyToUtc(2026, 3, 7, 18 * 60)).toBe(at(2026, 3, 7, 23));
    expect(nyToUtc(2026, 3, 8, 18 * 60)).toBe(at(2026, 3, 8, 22));
    expect(nextSessionStart(at(2026, 3, 7, 23), FUTURES, 0)).toBe(at(2026, 3, 8, 22));
  });

  it('handles 25-hour sessions on the autumn DST change', () => {
    // US DST ends 2026-11-01.
    expect(nextSessionStart(at(2026, 10, 31, 22), FUTURES, 0)).toBe(at(2026, 11, 1, 23));
  });

  it('advances a UTC session by one day', () => {
    expect(nextSessionStart(at(2026, 12, 8, 0), CRYPTO, 0)).toBe(at(2026, 12, 9, 0));
  });
});

describe('labels and trading day keys', () => {
  it('labels the session by its start date in the session timezone', () => {
    expect(sessionLabel(at(2026, 12, 7, 23), FUTURES, 0)).toBe('12-07');
    expect(sessionLabel(at(2026, 12, 8, 0), CRYPTO, 0)).toBe('12-08');
  });

  it('keeps the existing trading day key semantics', () => {
    const wall = nyWall(at(2026, 12, 8, 19));
    expect(tradingDayKey(wall, 18)).toBe('2026-12-07');
  });
});

describe('enumerateSessions', () => {
  it('returns the most recent sessions intersecting the range', () => {
    const windows = enumerateSessions(
      at(2026, 12, 5, 12),
      at(2026, 12, 8, 12),
      FUTURES,
      0,
      3,
    );
    expect(windows).toHaveLength(3);
    expect(windows.map((window) => window.start)).toEqual([
      at(2026, 12, 5, 23),
      at(2026, 12, 6, 23),
      at(2026, 12, 7, 23),
    ]);
    expect(windows[2].end).toBe(at(2026, 12, 8, 23));
    expect(windows[2].label).toBe('12-07');
  });

  it('returns nothing for an empty range', () => {
    expect(enumerateSessions(10, 10, FUTURES, 0, 5)).toEqual([]);
  });
});
