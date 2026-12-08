import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  EntityId,
  IChartingLibraryWidget,
  IChartWidgetApi,
} from '../../../public/charting_library/charting_library';

const h = vi.hoisted(() => {
  const barHandlers = new Set<(data: unknown) => void>();
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let historyBars: Array<{ time: number }> = [];
  const gateway = {
    call: vi.fn((method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      if (method === 'history.get') return Promise.resolve({ bars: historyBars });
      return Promise.resolve({});
    }),
    on: vi.fn((event: string, handler: (data: unknown) => void) => {
      if (event === 'bar') barHandlers.add(handler);
      return () => barHandlers.delete(handler);
    }),
  };
  return {
    gateway,
    barHandlers,
    calls,
    setHistoryBars: (bars: Array<{ time: number }>) => {
      historyBars = bars;
    },
    emitBar: (data: unknown) => {
      for (const handler of [...barHandlers]) handler(data);
    },
    reset: () => {
      barHandlers.clear();
      calls.length = 0;
      historyBars = [];
    },
  };
});

vi.mock('../../gateway/client', () => ({ gateway: h.gateway }));

import { AnchoredVolumeProfileManager } from './anchoredVp';

interface FakeShape {
  id: string;
  name: string;
  points: Array<{ time: number; price: number }>;
  /** 模拟库的异步生效：setPoints 先暂存，getPoints 回读为空，等重绘后才落到 points */
  asyncApply?: boolean;
  staged?: Array<{ time: number; price: number }> | null;
}

function fakeChart(symbol = 'AUDCAD', resolution = '5') {
  const shapes = new Map<string, FakeShape>();
  const symbolHandlers = new Set<() => void>();
  const intervalHandlers = new Set<() => void>();

  const chart = {
    symbol: () => symbol,
    resolution: () => resolution,
    onSymbolChanged: () => ({
      subscribe: (_obj: unknown, cb: () => void) => symbolHandlers.add(cb),
      unsubscribe: (_obj: unknown, cb: () => void) => symbolHandlers.delete(cb),
    }),
    onIntervalChanged: () => ({
      subscribe: (_obj: unknown, cb: () => void) => intervalHandlers.add(cb),
      unsubscribe: (_obj: unknown, cb: () => void) => intervalHandlers.delete(cb),
    }),
    getAllShapes: () =>
      [...shapes.values()].map((shape) => ({ id: shape.id as EntityId, name: shape.name })),
    getShapeById: (id: EntityId) => {
      const shape = shapes.get(String(id));
      if (!shape) return null;
      return {
        getPoints: () => {
          if (shape.asyncApply && shape.staged) return [];
          return shape.points.map((point) => ({ ...point }));
        },
        setPoints: (points: Array<{ time: number; price: number }>) => {
          const copy = points.map((point) => ({ ...point }));
          if (shape.asyncApply) {
            shape.staged = copy;
            return;
          }
          shape.points = copy;
        },
      };
    },
  };

  const widget = { activeChart: () => chart };

  function addProfile(id: string, left: number, right: number, price = 1): FakeShape {
    const shape: FakeShape = {
      id,
      name: 'fixed_range_volume_profile',
      points: [
        { time: left, price },
        { time: right, price: price + 0.1 },
      ],
    };
    shapes.set(id, shape);
    return shape;
  }

  return { chart, widget, shapes, addProfile, symbolHandlers, intervalHandlers };
}

const flush = async () => {
  for (let index = 0; index < 6; index += 1) await Promise.resolve();
};

function registry(slot: string): Record<string, number[]> {
  const raw = window.localStorage.getItem(`mytrade.anchoredVp:${slot}`);
  return raw ? (JSON.parse(raw) as Record<string, number[]>) : {};
}

function profileId(): EntityId {
  return 'p1' as EntityId;
}

const managers: AnchoredVolumeProfileManager[] = [];

function startManager(widget: ReturnType<typeof fakeChart>['widget'], slot: string) {
  const manager = new AnchoredVolumeProfileManager(
    widget as unknown as IChartingLibraryWidget,
    slot,
  );
  managers.push(manager);
  manager.start();
  return manager;
}

beforeEach(() => {
  window.localStorage.clear();
  h.reset();
  h.setHistoryBars([{ time: 1000 }]);
  vi.useFakeTimers();
});

afterEach(() => {
  for (const manager of managers.splice(0)) manager.dispose();
  vi.useRealTimers();
});

describe('AnchoredVolumeProfileManager', () => {
  it('打开锚定时把右边界吸到最新 K 线并登记左锚点', async () => {
    const { widget, addProfile } = fakeChart();
    const shape = addProfile('p1', 500, 900);
    const manager = startManager(widget, 'main');
    await flush();

    await expect(manager.toggle(profileId())).resolves.toBe(true);

    expect(shape.points[1].time).toBe(1000);
    expect(manager.isAnchored(profileId())).toBe(true);
    expect(registry('main')).toEqual({ AUDCAD: [500] });
  });

  it('新 K 线到达后把右边界推到新 K 线', async () => {
    const { widget, addProfile } = fakeChart();
    const shape = addProfile('p1', 500, 900);
    const manager = startManager(widget, 'main');
    await flush();
    await manager.toggle(profileId());

    h.emitBar({ symbol: 'AUDCAD', bar: { time: 1300 } });
    vi.advanceTimersByTime(250);

    expect(shape.points[1].time).toBe(1300);
    expect(manager.isAnchored(profileId())).toBe(true);
  });

  it('库异步应用 setPoints（回读为空）时不会被当成用户拖动', async () => {
    const { widget, addProfile } = fakeChart();
    const shape = addProfile('p1', 500, 900);
    shape.asyncApply = true;
    const manager = startManager(widget, 'main');
    await flush();

    await expect(manager.toggle(profileId())).resolves.toBe(true);
    // 库还没重绘，紧跟着回读是空的，但锚定不能被自己写的这一次取消
    expect(manager.isAnchored(profileId())).toBe(true);

    // 下一次重绘后新点才出现
    if (shape.staged) shape.points = shape.staged;
    shape.staged = null;

    vi.advanceTimersByTime(300);
    vi.advanceTimersByTime(1000);

    expect(manager.isAnchored(profileId())).toBe(true);
    expect(shape.points[1].time).toBe(1000);
    expect(registry('main')).toEqual({ AUDCAD: [500] });
  });

  it('没打开锚定的固定范围 VP 不跟随新 K 线', async () => {
    const { widget, addProfile } = fakeChart();
    const shape = addProfile('p1', 500, 900);
    startManager(widget, 'main');
    await flush();

    h.emitBar({ symbol: 'AUDCAD', bar: { time: 1300 } });
    vi.advanceTimersByTime(1000);

    expect(shape.points[1].time).toBe(900);
  });

  it('用户手动拖右边界后自动取消锚定，不再跟用户抢', async () => {
    const { widget, addProfile } = fakeChart();
    const shape = addProfile('p1', 500, 900);
    const manager = startManager(widget, 'main');
    await flush();
    await manager.toggle(profileId());

    shape.points[1] = { ...shape.points[1], time: 950 };

    h.emitBar({ symbol: 'AUDCAD', bar: { time: 1300 } });
    vi.advanceTimersByTime(250);

    expect(shape.points[1].time).toBe(950);
    expect(manager.isAnchored(profileId())).toBe(false);
    expect(registry('main')).toEqual({});
  });

  it('拖动左边界时锚点登记跟着更新', async () => {
    const { widget, addProfile } = fakeChart();
    const shape = addProfile('p1', 500, 1000);
    const manager = startManager(widget, 'main');
    await flush();
    await manager.toggle(profileId());

    shape.points[0] = { ...shape.points[0], time: 520 };
    h.emitBar({ symbol: 'AUDCAD', bar: { time: 1300 } });
    vi.advanceTimersByTime(250);

    expect(shape.points[1].time).toBe(1300);
    expect(registry('main')).toEqual({ AUDCAD: [520] });
  });

  it('重启后按左锚点时间重新认领并延长到最新 K 线', async () => {
    window.localStorage.setItem('mytrade.anchoredVp:main', JSON.stringify({ AUDCAD: [500] }));
    const { widget, addProfile } = fakeChart();
    const shape = addProfile('p1', 500, 900);
    const manager = startManager(widget, 'main');
    await flush();

    expect(manager.isAnchored(profileId())).toBe(true);
    expect(shape.points[1].time).toBe(1000);
  });

  it('画线被删掉后清理登记', async () => {
    const { widget, shapes, addProfile } = fakeChart();
    addProfile('p1', 500, 900);
    const manager = startManager(widget, 'main');
    await flush();
    await manager.toggle(profileId());

    shapes.delete('p1');
    vi.advanceTimersByTime(1000);

    expect(manager.isAnchored(profileId())).toBe(false);
    expect(registry('main')).toEqual({});
  });

  it('非固定范围成交量分布不能锚定', async () => {
    const { chart, widget } = fakeChart();
    chart.getAllShapes = () => [{ id: 'r1' as EntityId, name: 'rectangle' }];
    (chart as unknown as { getShapeById: unknown }).getShapeById = () => null;
    const manager = startManager(widget, 'main');
    await flush();

    await expect(manager.toggle('r1' as EntityId)).resolves.toBeNull();
  });

  it('dispose 后不再监听 K 线', async () => {
    const { widget, addProfile } = fakeChart();
    const shape = addProfile('p1', 500, 900);
    const manager = startManager(widget, 'main');
    await flush();
    await manager.toggle(profileId());

    manager.dispose();
    h.emitBar({ symbol: 'AUDCAD', bar: { time: 1300 } });
    vi.advanceTimersByTime(1000);

    expect(shape.points[1].time).toBe(1000);
    expect(h.barHandlers.size).toBe(0);
  });
});
