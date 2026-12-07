import type { Position, Side, SymbolInfo } from '../gateway/types';

/** 移动止损输入框可用的距离单位 */
export type DistanceUnit = 'point' | 'pip' | 'index' | 'usd' | 'price';

export interface DistanceUnitSpec {
  unit: DistanceUnit;
  /** 显示在输入框旁的单位名 */
  label: string;
  /** 1 个该单位等于多少个 symbol point */
  pointsPerUnit: number;
  /** 输入/显示保留的小数位 */
  decimals: number;
  /** 没有已保存计划时的默认值（该单位） */
  defaultValue: number;
}

/** 永远可用的兜底单位：MT5 symbol point */
export const POINT_UNIT: DistanceUnitSpec = {
  unit: 'point',
  label: '点',
  pointsPerUnit: 1,
  decimals: 1,
  defaultValue: 20,
};

const FIAT = new Set([
  'USD', 'EUR', 'GBP', 'JPY', 'AUD', 'NZD', 'CAD', 'CHF', 'CNH', 'CNY',
  'HKD', 'SGD', 'SEK', 'NOK', 'DKK', 'PLN', 'CZK', 'HUF', 'TRY', 'ZAR',
  'MXN', 'BRL', 'INR', 'RUB', 'THB', 'KRW', 'ILS', 'CLP', 'PHP', 'MYR',
  'IDR', 'TWD', 'SAR', 'AED',
]);

const INDEX_NAMES = new Set([
  'US30', 'US500', 'USTEC', 'NAS100', 'SPX500', 'GER40', 'GER30', 'UK100',
  'JP225', 'HK50', 'FRA40', 'AUS200', 'EU50', 'SWI20', 'NETH25', 'CHINA50',
  'INDIA50', 'US2000', 'VIX', 'DAX', 'DJI',
]);

/** 6 个字母、前后两段都是法币代码，视为外汇对（支持 EURUSD.a 这类后缀） */
export function isFxSymbol(name: string): boolean {
  const letters = name.toUpperCase().replace(/[^A-Z]/g, '');
  if (letters.length < 6) return false;
  const base = letters.slice(0, 6);
  return FIAT.has(base.slice(0, 3)) && FIAT.has(base.slice(3, 6));
}

export function isMetalSymbol(name: string, description = ''): boolean {
  return (
    /^(XAU|XAG|XPT|XPD)/i.test(name) ||
    /gold|silver|platinum|palladium/i.test(description)
  );
}

export function isIndexSymbol(name: string, description = ''): boolean {
  const normalized = name.toUpperCase().replace(/[^A-Z0-9]/g, '');
  return INDEX_NAMES.has(normalized) || /index/i.test(description);
}

function quoteUnit(
  info: SymbolInfo,
  unit: Extract<DistanceUnit, 'index' | 'usd' | 'price'>,
  label: string,
  defaultValue: number,
): DistanceUnitSpec {
  const point = info.point > 0 ? info.point : 10 ** -Math.max(0, info.digits);
  return {
    unit,
    label,
    pointsPerUnit: point > 0 ? 1 / point : 1,
    decimals: Math.min(4, Math.max(0, info.digits)),
    defaultValue,
  };
}

/**
 * 按品种挑一个最接近交易者直觉的单位：
 * 外汇 -> pip；黄金/白银 -> 美元；指数 -> 指数点；其余 -> 报价单位。
 * 拿不到 symbol 信息时退回 point，保证输入框仍可用。
 */
export function naturalDistanceUnit(info?: SymbolInfo | null): DistanceUnitSpec {
  if (!info || !(info.point > 0)) return POINT_UNIT;
  const name = info.name ?? '';
  const description = info.description ?? '';

  if (isFxSymbol(name)) {
    const pipSize = name.toUpperCase().includes('JPY') ? 0.01 : 0.0001;
    return {
      unit: 'pip',
      label: 'pip',
      pointsPerUnit: Math.max(1, Math.round(pipSize / info.point)),
      decimals: 1,
      defaultValue: 20,
    };
  }
  if (isMetalSymbol(name, description)) {
    return quoteUnit(info, 'usd', '美元', 2);
  }
  if (isIndexSymbol(name, description)) {
    return quoteUnit(info, 'index', '指数点', 100);
  }
  return quoteUnit(info, 'price', '价格', Math.max(1, 3 * info.spreadPoints * info.point));
}

/** 输入框里允许带千分位和空格，输出纯数字 */
export function parseDistanceInput(text: string): number {
  return Number(text.replace(/[,，\s]/g, ''));
}

/** 当前单位 -> symbol point；网关按 0.1 点存，这里同样保留 1 位小数 */
export function toDistancePoints(value: number, spec: DistanceUnitSpec): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (!Number.isFinite(spec.pointsPerUnit) || spec.pointsPerUnit <= 0) return 0;
  return Math.round(value * spec.pointsPerUnit * 10) / 10;
}

/** symbol point -> 当前单位 */
export function fromDistancePoints(points: number, spec: DistanceUnitSpec): number {
  if (!Number.isFinite(points) || points <= 0) return 0;
  if (!Number.isFinite(spec.pointsPerUnit) || spec.pointsPerUnit <= 0) return 0;
  return points / spec.pointsPerUnit;
}

/** 输入框的纯数字字符串，不带千分位 */
export function formatDistanceInput(value: number, spec: DistanceUnitSpec): string {
  if (!Number.isFinite(value)) return '';
  const fixed = value.toFixed(spec.decimals);
  // 只在有小数点时去掉末尾 0，避免把 100 变成 1
  return fixed.includes('.') ? fixed.replace(/0+$/, '').replace(/\.$/, '') : fixed;
}

/** 展示用，带千分位 */
export function formatDistanceValue(value: number, spec: DistanceUnitSpec): string {
  if (!Number.isFinite(value)) return '—';
  return value.toLocaleString('en-US', { maximumFractionDigits: spec.decimals });
}

export function formatUnitValue(value: number, spec: DistanceUnitSpec): string {
  return `${formatDistanceValue(value, spec)} ${spec.label}`;
}

export function formatPoints(points: number): string {
  if (!Number.isFinite(points)) return '—';
  return points.toLocaleString('en-US', { maximumFractionDigits: 1 });
}

/** 与网关 _set_trailing 的下限保持一致：max(stops, freeze, 1) + 2 点 */
export function trailingFloorPoints(info?: SymbolInfo | null): number {
  if (!info) return 1;
  return Math.max(info.stopsLevelPoints ?? 0, info.freezeLevelPoints ?? 0, 1) + 2;
}

/** 1 个报价单位（例如 USTEC 的 1 个指数点、XAUUSD 的 1 美元）对应的账户货币价值，按 1 手算 */
export function valuePerPriceUnit(info: SymbolInfo): number {
  if (info.tickSize > 0 && info.tickValue > 0) return info.tickValue / info.tickSize;
  return info.contractSize > 0 ? info.contractSize : 0;
}

/** 移动止损第一次落下时的止损价：买单在现价下方，卖单在上方 */
export function trailingStopPrice(side: Side, current: number, priceDistance: number): number {
  return side === 'buy' ? current - priceDistance : current + priceDistance;
}

/** 若在 stop 触发，相对开仓价的盈亏（账户货币，不含手续费/隔夜利息） */
export function trailingRisk(
  position: Pick<Position, 'side' | 'openPrice' | 'volume'>,
  stop: number,
  info: SymbolInfo,
): number {
  const diff =
    position.side === 'buy'
      ? stop - position.openPrice
      : position.openPrice - stop;
  return diff * valuePerPriceUnit(info) * position.volume;
}
