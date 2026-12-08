import { describe, expect, it } from 'vitest';
import {
  buildRowGrid,
  buildTpoProfile,
  buildVolumeProfile,
  layoutSvp,
  layoutTpo,
  peakIndex,
  tpoLetter,
  valueAreaIndexes,
  type ProfileBar,
  type VolumeProfile,
} from './profileMath';
import type { SessionWindow } from './sessionTime';

const bar = (
  time: number,
  open: number,
  high: number,
  low: number,
  close: number,
  volume: number,
): ProfileBar => ({ time, open, high, low, close, volume });

const SESSION: SessionWindow = { key: '0', start: 0, end: 3600, label: '12-08' };

/** 100 -> 250px，101 -> 50px；时间 0 -> 100px，3600 -> 300px */
function viewport() {
  return {
    width: 400,
    height: 300,
    timeToX: (time: number) => (time <= 0 ? 100 : 100 + (time / 3600) * 200),
    priceToY: (price: number) => 250 - (price - 100) * 200,
  };
}

/** TPO 的测试区间到 102，用更小的价格比例让它整段可见 */
function tpoViewport() {
  return {
    width: 400,
    height: 300,
    timeToX: (time: number) => (time <= 0 ? 100 : 100 + (time / 3600) * 200),
    priceToY: (price: number) => 250 - (price - 100) * 100,
  };
}

describe('tpoLetter', () => {
  it('cycles A-Z then a-z', () => {
    expect(tpoLetter(0)).toBe('A');
    expect(tpoLetter(25)).toBe('Z');
    expect(tpoLetter(26)).toBe('a');
    expect(tpoLetter(51)).toBe('z');
    expect(tpoLetter(52)).toBe('A');
    expect(tpoLetter(-1)).toBe('?');
  });
});

describe('buildRowGrid', () => {
  it('splits the range into equal rows', () => {
    const grid = buildRowGrid(100, 101, 3, 0);
    expect(grid).not.toBeNull();
    expect(grid?.count).toBe(3);
    expect(grid?.rowHeight).toBeCloseTo(1 / 3);
  });

  it('never makes rows thinner than a tick', () => {
    const grid = buildRowGrid(100, 100.0000001, 400, 0.01);
    expect(grid?.rowHeight).toBeCloseTo(0.01);
    expect(grid?.count).toBe(1);
  });

  it('rejects an empty range', () => {
    expect(buildRowGrid(100, 100, 10, 0.01)).toBeNull();
  });
});

describe('peakIndex', () => {
  it('picks the largest weight', () => {
    expect(peakIndex([1, 5, 3])).toBe(1);
  });

  it('breaks ties toward the middle', () => {
    expect(peakIndex([10, 5, 10, 5, 5])).toBe(2);
    expect(peakIndex([5, 10, 5, 10])).toBe(1);
  });
});

describe('valueAreaIndexes', () => {
  it('expands toward the larger neighbour', () => {
    const area = valueAreaIndexes([10, 40, 20, 5, 5], 1, 70);
    expect(area.low).toBe(1);
    expect(area.high).toBe(2);
    expect(area.sum).toBeCloseTo(60);
  });

  it('adds both sides when they tie', () => {
    const area = valueAreaIndexes([20, 30, 20], 1, 70);
    expect(area.low).toBe(0);
    expect(area.high).toBe(2);
    expect(area.sum).toBeCloseTo(70);
  });

  it('returns the POC row for all-zero weights', () => {
    expect(valueAreaIndexes([0, 0, 0], 1, 70)).toEqual({ low: 1, high: 1, sum: 0 });
  });
});

describe('buildVolumeProfile', () => {
  const bars = [
    bar(0, 100, 101, 100, 101, 100),
    bar(60, 101, 101, 100, 100, 100),
  ];

  it('bins volume by touched price row and splits up/down', () => {
    const profile = buildVolumeProfile(bars, 3, 0.01)!;
    expect(profile.count).toBe(3);
    expect(profile.total).toBeCloseTo(200);
    // 两根 M1 都覆盖 100-101 的全部 3 行，每行各分到 200/3
    expect(profile.bins[1].total).toBeCloseTo(200 / 3);
    expect(profile.bins[1].up).toBeCloseTo(100 / 3);
    expect(profile.bins[1].down).toBeCloseTo(100 / 3);
  });

  it('uses the value area and POC of the volume rows', () => {
    const profile = buildVolumeProfile(bars, 3, 0.01)!;
    expect(profile.pocIndex).toBe(1);
    expect(profile.pocPrice).toBeCloseTo(100.5);
    expect(profile.vaLowIndex).toBe(0);
    expect(profile.vaHighIndex).toBe(2);
    expect(profile.vaLow).toBeCloseTo(100);
    expect(profile.vaHigh).toBeCloseTo(101);
  });

  it('returns null when there is no volume', () => {
    expect(buildVolumeProfile([bar(0, 100, 101, 100, 101, 0)], 3, 0.01)).toBeNull();
    expect(buildVolumeProfile([], 3, 0.01)).toBeNull();
  });
});

describe('buildTpoProfile', () => {
  const bars = [
    bar(0, 100, 101, 100, 100.5, 10),
    bar(1800, 101, 102, 101, 101.5, 10),
  ];

  it('counts one letter per period that touches a row', () => {
    const profile = buildTpoProfile(bars, 0, 30, 4, 0.1)!;
    expect(profile.count).toBe(4);
    expect(profile.periods.map((period) => period.letter)).toEqual(['A', 'B']);
    expect(profile.counts).toEqual([1, 1, 2, 1]);
    expect(profile.total).toBe(5);
  });

  it('marks POC and value area by time counts', () => {
    const profile = buildTpoProfile(bars, 0, 30, 4, 0.1)!;
    expect(profile.pocIndex).toBe(2);
    expect(profile.pocPrice).toBeCloseTo(101.25);
    expect(profile.vaLowIndex).toBe(1);
    expect(profile.vaHighIndex).toBe(3);
  });

  it('ignores bars from before the session', () => {
    const profile = buildTpoProfile([bar(-60, 90, 99, 90, 95, 1), ...bars], 0, 30, 4, 0.1)!;
    expect(profile.low).toBe(100);
    expect(profile.periods).toHaveLength(2);
  });

  it('returns null without bars', () => {
    expect(buildTpoProfile([], 0, 30, 4, 0.1)).toBeNull();
  });
});

describe('layoutSvp', () => {
  const profile: VolumeProfile = buildVolumeProfile(
    [bar(0, 100, 101, 100, 101, 100), bar(60, 101, 101, 100, 100, 100)],
    3,
    0.01,
  )!;
  const options = {
    placement: 'right' as const,
    showLevels: true,
    showSessionLabel: true,
    formatPrice: (price: number) => price.toFixed(2),
  };

  it('anchors the profile to the session end', () => {
    const layout = layoutSvp(profile, SESSION, viewport(), options)!;
    expect(layout.xStart).toBe(100);
    expect(layout.xEnd).toBe(300);
    expect(layout.bars).toHaveLength(3);
    const widest = Math.max(...layout.bars.map((item) => item.width));
    expect(widest).toBeCloseTo(84); // 200 * 0.42
    for (const item of layout.bars) {
      expect(item.x).toBeGreaterThanOrEqual(300 - widest - 3);
      expect(item.x + item.width).toBeLessThanOrEqual(297);
    }
  });

  it('draws POC/VAH/VAL lines and labels', () => {
    const layout = layoutSvp(profile, SESSION, viewport(), options)!;
    expect(layout.lines.map((line) => line.kind)).toEqual(['poc', 'vah', 'val']);
    expect(layout.lines[0].y).toBeCloseTo(150);
    expect(layout.labels.map((label) => label.kind)).toEqual(['poc', 'vah', 'val', 'session']);
    expect(layout.labels[0].text).toBe('POC 100.50');
    expect(layout.labels[3]).toMatchObject({ text: '12-08', x: 103, align: 'left' });
  });

  it('mirrors the profile when placed on the left', () => {
    const layout = layoutSvp(profile, SESSION, viewport(), { ...options, placement: 'left' })!;
    expect(layout.bars.every((item) => item.x >= 103)).toBe(true);
    expect(layout.labels[0].align).toBe('left');
  });

  it('returns null when the session is too narrow', () => {
    const narrow = { ...viewport(), timeToX: (time: number) => (time <= 0 ? 100 : 130) };
    expect(layoutSvp(profile, SESSION, narrow, options)).toBeNull();
  });
});

describe('layoutTpo', () => {
  const profile = buildTpoProfile(
    [bar(0, 100, 101, 100, 100.5, 10), bar(1800, 101, 102, 101, 101.5, 10)],
    0,
    30,
    4,
    0.1,
  )!;
  const options = {
    placement: 'right' as const,
    showLevels: true,
    showSessionLabel: false,
    formatPrice: (price: number) => price.toFixed(2),
  };

  it('draws a letter per period row when they fit, aligned to time', () => {
    const layout = layoutTpo(profile, SESSION, tpoViewport(), options)!;
    expect(layout.dense).toBe(false);
    expect(layout.letters).toHaveLength(5);
    expect(layout.letters.filter((letter) => letter.poc)).toHaveLength(2);
    // 两个 30 分钟周期各占 100px：A 在 0 点，B 在 0:30
    expect(layout.cellWidth).toBeCloseTo(100);
    expect(layout.gridLeft).toBeCloseTo(100);
    expect(layout.gridLeft + layout.gridWidth).toBeCloseTo(300);
    const firstA = layout.letters.find((letter) => letter.text === 'A');
    const firstB = layout.letters.find((letter) => letter.text === 'B');
    expect(firstA?.x).toBeCloseTo(100);
    expect(firstB?.x).toBeCloseTo(200);
  });

  it('only draws periods that intersect the visible range', () => {
    const zoomed = {
      ...tpoViewport(),
      timeToX: (time: number) => (time <= 0 ? -100 : -100 + (time / 3600) * 600),
    };
    const layout = layoutTpo(profile, SESSION, zoomed, options)!;
    expect(layout.letters.map((letter) => letter.text)).toEqual(['A', 'A', 'A', 'B', 'B']);
    // 第二段周期从 1800s 开始：-100 + 0.5 * 600 = 200
    const firstB = layout.letters.find((letter) => letter.text === 'B');
    expect(firstB?.x).toBeCloseTo(200);
  });

  it('marks the value area and POC bands', () => {
    const layout = layoutTpo(profile, SESSION, tpoViewport(), options)!;
    expect(layout.vaBand).not.toBeNull();
    expect(layout.vaBand?.x).toBeCloseTo(layout.gridLeft);
    expect(layout.vaBand?.width).toBeCloseTo(layout.gridWidth);
    expect(layout.vaBand?.height).toBeCloseTo(150);
    expect(layout.pocBand?.height).toBeCloseTo(50);
    expect(layout.lines.map((line) => line.kind)).toEqual(['poc', 'vah', 'val']);
  });

  it('falls back to count bars when rows get thin', () => {
    const flat = {
      width: 400,
      height: 300,
      timeToX: (time: number) => (time <= 0 ? 100 : 100 + (time / 3600) * 200),
      priceToY: (price: number) => 250 - (price - 100) * 5,
    };
    const layout = layoutTpo(profile, SESSION, flat, options)!;
    expect(layout.dense).toBe(true);
    expect(layout.letters).toHaveLength(0);
    expect(layout.blocks).toHaveLength(4);
  });

  it('returns null when the session is too narrow', () => {
    const narrow = { ...viewport(), timeToX: (time: number) => (time <= 0 ? 100 : 140) };
    expect(layoutTpo(profile, SESSION, narrow, options)).toBeNull();
  });
});
