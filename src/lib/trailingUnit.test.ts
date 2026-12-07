import { describe, expect, it } from 'vitest';
import type { SymbolInfo } from '../gateway/types';
import {
  POINT_UNIT,
  formatDistanceInput,
  formatDistanceValue,
  formatPoints,
  formatUnitValue,
  fromDistancePoints,
  isFxSymbol,
  isIndexSymbol,
  isMetalSymbol,
  naturalDistanceUnit,
  parseDistanceInput,
  toDistancePoints,
  trailingFloorPoints,
  trailingRisk,
  trailingStopPrice,
  valuePerPriceUnit,
} from './trailingUnit';

function info(overrides: Partial<SymbolInfo> = {}): SymbolInfo {
  return {
    name: 'USTEC',
    description: 'US 100 Index Cash',
    digits: 2,
    point: 0.01,
    tickSize: 0.01,
    tickValue: 0.01,
    contractSize: 1,
    minVolume: 0.01,
    maxVolume: 100,
    volumeStep: 0.01,
    stopsLevelPoints: 5,
    freezeLevelPoints: 0,
    spreadPoints: 173,
    tradeMode: 4,
    fillingMode: 2,
    visible: true,
    currency: 'USD',
    marginMode: 'hedging',
    ...overrides,
  };
}

describe('trailingUnit', () => {
  it('识别外汇、黄金和指数', () => {
    expect(isFxSymbol('EURUSD')).toBe(true);
    expect(isFxSymbol('EURUSD.a')).toBe(true);
    expect(isFxSymbol('USDJPY')).toBe(true);
    expect(isFxSymbol('XAUUSD')).toBe(false);
    expect(isFxSymbol('BTCUSD')).toBe(false);
    expect(isMetalSymbol('XAUUSD', 'Gold vs US Dollar')).toBe(true);
    expect(isIndexSymbol('USTEC', 'US 100 Index Cash')).toBe(true);
    expect(isIndexSymbol('NAS100', '')).toBe(true);
    expect(isIndexSymbol('EURUSD', 'Euro vs US Dollar')).toBe(false);
  });

  it('USTEC 用指数点，100 = 10,000 symbol point', () => {
    const spec = naturalDistanceUnit(info());
    expect(spec.unit).toBe('index');
    expect(spec.label).toBe('指数点');
    expect(spec.pointsPerUnit).toBe(100);
    expect(spec.defaultValue).toBe(100);
    expect(toDistancePoints(100, spec)).toBe(10_000);
    expect(fromDistancePoints(10_000, spec)).toBe(100);
    expect(formatUnitValue(100, spec)).toBe('100 指数点');
  });

  it('5 位外汇用 pip，20 pip = 200 点', () => {
    const spec = naturalDistanceUnit(
      info({ name: 'EURUSD', description: 'Euro vs US Dollar', digits: 5, point: 0.00001, tickSize: 0.00001, tickValue: 0.0001, spreadPoints: 10 }),
    );
    expect(spec.unit).toBe('pip');
    expect(spec.pointsPerUnit).toBe(10);
    expect(spec.defaultValue).toBe(20);
    expect(toDistancePoints(20, spec)).toBe(200);
    expect(fromDistancePoints(200, spec)).toBe(20);
  });

  it('3 位日元也用 pip，1 pip = 10 点', () => {
    const spec = naturalDistanceUnit(
      info({ name: 'USDJPY', description: 'US Dollar vs Japanese Yen', digits: 3, point: 0.001, tickSize: 0.001, tickValue: 0.01, spreadPoints: 15 }),
    );
    expect(spec.unit).toBe('pip');
    expect(spec.pointsPerUnit).toBe(10);
    expect(toDistancePoints(20, spec)).toBe(200);
  });

  it('黄金用美元，2 美元 = 200 点', () => {
    const spec = naturalDistanceUnit(
      info({ name: 'XAUUSD', description: 'Gold vs US Dollar', digits: 2, point: 0.01, tickSize: 0.01, tickValue: 1, spreadPoints: 25 }),
    );
    expect(spec.unit).toBe('usd');
    expect(spec.label).toBe('美元');
    expect(spec.pointsPerUnit).toBe(100);
    expect(spec.defaultValue).toBe(2);
    expect(toDistancePoints(2, spec)).toBe(200);
  });

  it('point=0.1 的指数也能正确换算', () => {
    const spec = naturalDistanceUnit(
      info({ name: 'US30', description: 'US 30 Index', digits: 1, point: 0.1, tickSize: 0.1, tickValue: 0.1, spreadPoints: 20 }),
    );
    expect(spec.unit).toBe('index');
    expect(spec.pointsPerUnit).toBe(10);
    expect(toDistancePoints(100, spec)).toBe(1000);
  });

  it('拿不到品种信息时退回 point', () => {
    expect(naturalDistanceUnit(undefined)).toBe(POINT_UNIT);
    expect(naturalDistanceUnit(info({ point: 0 }))).toBe(POINT_UNIT);
    expect(naturalDistanceUnit(info({ name: 'CUSTOM', description: '', spreadPoints: 0 })).unit).toBe('price');
  });

  it('输入允许千分位，输出不带千分位', () => {
    expect(parseDistanceInput('10,000')).toBe(10_000);
    expect(parseDistanceInput(' 100 ， 5 ')).toBe(1005);
    expect(formatDistanceInput(100, naturalDistanceUnit(info()))).toBe('100');
    expect(formatDistanceInput(2.5, naturalDistanceUnit(info({ name: 'XAUUSD', description: 'Gold' })))).toBe('2.5');
    expect(formatDistanceInput(10_000, POINT_UNIT)).toBe('10000');
  });

  it('展示值带千分位和单位', () => {
    expect(formatPoints(10_000)).toBe('10,000');
    expect(formatDistanceValue(12_345.6, POINT_UNIT)).toBe('12,345.6');
    expect(formatUnitValue(10_000, POINT_UNIT)).toBe('10,000 点');
    expect(formatUnitValue(20, naturalDistanceUnit(info({ name: 'EURUSD', description: '', digits: 5, point: 0.00001 })))).toBe('20 pip');
  });

  it('券商下限与网关一致', () => {
    expect(trailingFloorPoints(undefined)).toBe(1);
    expect(trailingFloorPoints(info({ stopsLevelPoints: 0, freezeLevelPoints: 0 }))).toBe(3);
    expect(trailingFloorPoints(info({ stopsLevelPoints: 15, freezeLevelPoints: 0 }))).toBe(17);
    expect(trailingFloorPoints(info({ stopsLevelPoints: 0, freezeLevelPoints: 20 }))).toBe(22);
  });

  it('按方向计算初始止损价和风险', () => {
    expect(trailingStopPrice('buy', 26_730, 100)).toBe(26_630);
    expect(trailingStopPrice('sell', 26_730, 100)).toBe(26_830);

    const ustec = info();
    expect(valuePerPriceUnit(ustec)).toBe(1);
    expect(
      trailingRisk({ side: 'sell', openPrice: 26_713, volume: 0.5 }, 26_831.78, ustec),
    ).toBeCloseTo(-59.39, 2);
    expect(
      trailingRisk({ side: 'buy', openPrice: 26_713, volume: 0.5 }, 26_813, ustec),
    ).toBeCloseTo(50, 2);

    const fallback = info({ tickValue: 0, tickSize: 0, contractSize: 100 });
    expect(valuePerPriceUnit(fallback)).toBe(100);
  });

  it('换算结果按 0.1 点取整', () => {
    const spec = naturalDistanceUnit(info());
    expect(toDistancePoints(0.005, spec)).toBe(0.5);
    expect(toDistancePoints(0.004, spec)).toBe(0.4);
    expect(toDistancePoints(0, spec)).toBe(0);
    expect(toDistancePoints(-1, spec)).toBe(0);
  });
});
