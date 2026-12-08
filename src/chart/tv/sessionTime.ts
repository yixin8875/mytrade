/**
 * 交易日 / 会话时间计算。
 *
 * 图表里的 bar 时间是「券商服务器时间当成 UTC」交给图表库的（见 datafeed.ts），
 * 所以换算纽约墙钟要先减去 serverOffset。会话分界按交易所习惯用纽约时间：
 * 外汇 17:00、期货/指数 18:00；加密 24x7，按 UTC 0 点切日。
 *
 * 这里只放纯函数，不依赖 store / 图表库，便于单测。
 */

export interface NyWall {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

export type SessionTimezone = 'NY' | 'UTC';

export interface SessionSpec {
  tz: SessionTimezone;
  /** 纽约时（或 UTC）的分界小时，0-23 */
  boundaryHour: number;
}

export interface SessionWindow {
  /** chart 时间戳（秒），同时用作缓存 key */
  key: string;
  start: number;
  end: number;
  label: string;
}

const DAY_SEC = 86_400;
/** 探到下一会话用的跨度：覆盖夏令时 23/25 小时的会话 */
const NEXT_PROBE_SEC = 25 * 3_600;

const NY_FORMAT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

/** 真正的 UTC 秒 -> 纽约墙上时间（自动处理夏令时） */
export function nyWall(epochSec: number): NyWall {
  const parts = NY_FORMAT.formatToParts(new Date(epochSec * 1000));
  const wall: NyWall = { year: 1970, month: 1, day: 1, hour: 0, minute: 0 };
  for (const part of parts) {
    if (part.type === 'year') wall.year = Number(part.value);
    else if (part.type === 'month') wall.month = Number(part.value);
    else if (part.type === 'day') wall.day = Number(part.value);
    else if (part.type === 'hour') wall.hour = Number(part.value) % 24;
    else if (part.type === 'minute') wall.minute = Number(part.value);
  }
  return wall;
}

/** 纽约日历日（关键开盘位按它重置） */
export function calendarKey(wall: NyWall): string {
  return `${wall.year}-${wall.month}-${wall.day}`;
}

/** 交易日：以纽约时间 boundary 点为分界（期货 18 点、外汇 17 点） */
export function tradingDayKey(wall: NyWall, boundary: number): string {
  const local = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute);
  return new Date(local - boundary * 3_600_000).toISOString().slice(0, 10);
}

function shiftDay(year: number, month: number, day: number, delta: number): NyWall {
  const date = new Date(Date.UTC(year, month - 1, day + delta));
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    hour: 0,
    minute: 0,
  };
}

/**
 * 纽约墙上时间 -> 真正的 UTC 时间戳（秒）。用 nyWall 反推，自动处理夏令时；
 * minutes 可以是 1440（表示次日 00:00）。
 */
export function nyToUtc(year: number, month: number, day: number, minutes: number): number {
  const targetMinutes = Date.UTC(year, month - 1, day, 0, 0) / 60_000 + minutes;
  let guess = targetMinutes * 60;
  for (let index = 0; index < 3; index += 1) {
    const wall = nyWall(guess);
    const wallMinutes =
      Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute) / 60_000;
    const diff = targetMinutes - wallMinutes;
    if (diff === 0) break;
    guess += diff * 60;
  }
  return guess;
}

function clampHour(hour: number): number {
  if (!Number.isFinite(hour)) return 18;
  return Math.max(0, Math.min(23, Math.round(hour)));
}

export function normalizeSpec(spec: SessionSpec): SessionSpec {
  return { tz: spec.tz === 'UTC' ? 'UTC' : 'NY', boundaryHour: clampHour(spec.boundaryHour) };
}

/**
 * 按品种类型给默认会话：
 *  - 外汇：17:00 纽约
 *  - 商品/指数：18:00 纽约（CME 日维护 17:00-18:00）
 *  - 加密：UTC 00:00
 */
export function autoSessionSpec(symbolType: string): SessionSpec {
  if (symbolType === 'crypto') return { tz: 'UTC', boundaryHour: 0 };
  if (symbolType === 'forex') return { tz: 'NY', boundaryHour: 17 };
  return { tz: 'NY', boundaryHour: 18 };
}

/** chart 时间 -> 所在会话的起点 chart 时间 */
export function sessionStartFor(
  chartTime: number,
  rawSpec: SessionSpec,
  serverOffset: number,
): number {
  const spec = normalizeSpec(rawSpec);
  const utc = chartTime - serverOffset;
  const boundarySec = spec.boundaryHour * 3_600;

  if (spec.tz === 'UTC') {
    const startUtc = Math.floor((utc - boundarySec) / DAY_SEC) * DAY_SEC + boundarySec;
    return startUtc + serverOffset;
  }

  const wall = nyWall(utc);
  const minutes = wall.hour * 60 + wall.minute;
  let date = wall;
  if (minutes < spec.boundaryHour * 60) {
    date = shiftDay(wall.year, wall.month, wall.day, -1);
  }
  return nyToUtc(date.year, date.month, date.day, spec.boundaryHour * 60) + serverOffset;
}

/**
 * 下一个会话的起点。
 * 加 25 小时保证落进下一会话；再交给 sessionStartFor 归一到分界点，
 * 夏令时 23/25 小时的会话也能算对。
 */
export function nextSessionStart(
  start: number,
  spec: SessionSpec,
  serverOffset: number,
): number {
  return sessionStartFor(start + NEXT_PROBE_SEC, spec, serverOffset);
}

/** 会话标签：会话开始那天的 MM-DD（纽约或 UTC） */
export function sessionLabel(
  start: number,
  rawSpec: SessionSpec,
  serverOffset: number,
): string {
  const spec = normalizeSpec(rawSpec);
  const utc = start - serverOffset;
  if (spec.tz === 'UTC') {
    const date = new Date(utc * 1000);
    return `${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
  }
  const wall = nyWall(utc);
  return `${String(wall.month).padStart(2, '0')}-${String(wall.day).padStart(2, '0')}`;
}

/**
 * 列出与 [from, to] 相交的会话窗口，最多 max 个，按时间从早到晚。
 * 从 to 所在会话往回走，避免可见范围跨几年时从头循环。
 */
export function enumerateSessions(
  from: number,
  to: number,
  rawSpec: SessionSpec,
  serverOffset: number,
  max: number,
): SessionWindow[] {
  if (!(to > from) || max <= 0) return [];
  const spec = normalizeSpec(rawSpec);
  const windows: SessionWindow[] = [];
  let start = sessionStartFor(to, spec, serverOffset);
  let guard = 0;
  while (windows.length < max && guard < 4000) {
    guard += 1;
    const end = nextSessionStart(start, spec, serverOffset);
    if (!(end > start) || end <= from) break;
    windows.push({
      key: String(start),
      start,
      end,
      label: sessionLabel(start, spec, serverOffset),
    });
    const previous = sessionStartFor(start - 1, spec, serverOffset);
    if (!(previous < start)) break;
    start = previous;
  }
  return windows.reverse();
}
