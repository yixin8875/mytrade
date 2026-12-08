import { describe, expect, it } from 'vitest';
import {
  profileIndicators,
  readProfileSettings,
  SVP_DESCRIPTION,
  TPO_DESCRIPTION,
} from './profileStudies';

interface MetaShape {
  description: string;
  styles: Record<string, { title?: string }>;
  defaults: {
    inputs: Record<string, unknown>;
    styles: Record<string, { visible?: boolean }>;
  };
  inputs: { id: string; defval: unknown; min?: number; max?: number }[];
}

const metaOf = (index: number) =>
  profileIndicators()[index].metainfo as unknown as MetaShape;

describe('readProfileSettings', () => {
  it('returns defaults for empty inputs', () => {
    expect(readProfileSettings({}, 'svp')).toEqual({
      showLevels: true,
      placement: 'right',
      rows: 60,
      vaPercent: 70,
      showSessionLabel: true,
      periodMinutes: 30,
    });
    expect(readProfileSettings({}, 'tpo')).toMatchObject({ rows: 40, placement: 'left' });
  });

  it('maps placement, booleans and numeric strings', () => {
    const settings = readProfileSettings(
      { in_0: false, in_1: false, in_2: '80', in_3: '55', in_4: false, in_5: '15' },
      'tpo',
    );
    expect(settings).toEqual({
      showLevels: false,
      placement: 'left',
      rows: 80,
      vaPercent: 55,
      showSessionLabel: false,
      periodMinutes: 15,
    });
  });

  it('clamps values to safe ranges', () => {
    expect(readProfileSettings({ in_2: 1, in_3: 999, in_5: 1 }, 'tpo')).toMatchObject({
      rows: 12,
      vaPercent: 100,
      periodMinutes: 5,
    });
    expect(readProfileSettings({ in_2: 999, in_5: 999 }, 'tpo')).toMatchObject({
      rows: 200,
      periodMinutes: 240,
    });
  });
});

describe('profileIndicators', () => {
  it('declares both studies with titled plots and default inputs', () => {
    const indicators = profileIndicators();
    expect(indicators.map((indicator) => (indicator.metainfo as unknown as MetaShape).description)).toEqual([
      SVP_DESCRIPTION,
      TPO_DESCRIPTION,
    ]);

    for (let index = 0; index < indicators.length; index += 1) {
      const meta = metaOf(index);
      expect(meta.styles.plot_0.title).toBeTruthy();
      expect(meta.defaults.inputs.in_0).toBe(true);
      expect(meta.defaults.styles.plot_0.visible).toBe(false);
    }
  });

  it('adds the TPO period input only to the TPO study', () => {
    const svp = metaOf(0);
    const tpo = metaOf(1);
    expect(svp.inputs.some((input) => input.id === 'in_5')).toBe(false);
    expect(tpo.inputs.find((input) => input.id === 'in_5')).toMatchObject({
      defval: 30,
      min: 5,
      max: 240,
    });
  });
});
