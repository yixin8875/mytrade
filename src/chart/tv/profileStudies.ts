import type { CustomIndicator } from '../../../public/charting_library/charting_library';

/**
 * 会话成交量分布 / 会话 TPO 的「控制面」指标。
 *
 * Charting Library 的自定义指标画不了按价格行填充的直方图，所以这两个指标
 * 本身只占一个隐藏的折线 plot：设置、图例、显示/隐藏、模板保存都交给库，
 * 真正的绘制由 profileOverlay.ts 用画布覆盖层完成。覆盖层每秒读取这里的
 * 输入值，指标被删除/隐藏时随之清除。
 */

export interface ProfileInput {
  id: string;
  name: string;
  defval: boolean | number;
  type: 'bool' | 'integer';
  min?: number;
  max?: number;
}

export interface ProfileSettings {
  showLevels: boolean;
  placement: 'right' | 'left';
  rows: number;
  vaPercent: number;
  showSessionLabel: boolean;
  periodMinutes: number;
}

export const SVP_DESCRIPTION = 'MT 会话成交量分布';
export const TPO_DESCRIPTION = 'MT 会话 TPO';

const SHARED_INPUTS: ProfileInput[] = [
  { id: 'in_0', name: '显示 POC / 价值区', defval: true, type: 'bool' },
  { id: 'in_1', name: '分布放在右侧', defval: true, type: 'bool' },
  { id: 'in_2', name: '价格行数', defval: 60, type: 'integer', min: 12, max: 200 },
  { id: 'in_3', name: '价值区占比 %', defval: 70, type: 'integer', min: 10, max: 100 },
  { id: 'in_4', name: '显示会话日期', defval: true, type: 'bool' },
];

const SVP_INPUTS: ProfileInput[] = SHARED_INPUTS;

const TPO_INPUTS: ProfileInput[] = [
  ...SHARED_INPUTS.map((input) => {
    // TPO 默认放左侧：同时开 SVP 时两个分布不叠在一起
    if (input.id === 'in_1') return { ...input, defval: false };
    if (input.id === 'in_2') return { ...input, defval: 40 };
    return input;
  }),
  { id: 'in_5', name: '每个字母的时间块（分钟）', defval: 30, type: 'integer', min: 5, max: 240 },
];

function readBool(value: unknown, fallback: boolean): boolean {
  if (value == null) return fallback;
  return value === true || value === 'true' || value === 1 || value === '1';
}

function readInt(value: unknown, fallback: number, min: number, max: number): number {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, Math.round(number)));
}

/** 指标输入 -> 覆盖层设置；缺省值/非法值都退回安全范围 */
export function readProfileSettings(
  values: Record<string, unknown>,
  kind: 'svp' | 'tpo',
): ProfileSettings {
  return {
    showLevels: readBool(values.in_0, true),
    // 与指标默认值一致：SVP 在右、TPO 在左，同时开启时互不遮挡
    placement: readBool(values.in_1, kind !== 'tpo') ? 'right' : 'left',
    rows: readInt(values.in_2, kind === 'tpo' ? 40 : 60, 12, 200),
    vaPercent: readInt(values.in_3, 70, 10, 100),
    showSessionLabel: readBool(values.in_4, true),
    periodMinutes: readInt(values.in_5, 30, 5, 240),
  };
}

interface StudySpec {
  description: string;
  shortDescription: string;
  id: string;
  scriptId: string;
  inputs: ProfileInput[];
}

function createProfileStudy(spec: StudySpec): CustomIndicator {
  const defaults: Record<string, boolean | number> = {};
  for (const input of spec.inputs) defaults[input.id] = input.defval;

  return {
    name: spec.description,
    metainfo: {
      _metainfoVersion: 53,
      id: spec.id,
      scriptId: spec.scriptId,
      name: spec.scriptId,
      description: spec.description,
      shortDescription: spec.shortDescription,
      is_price_study: true,
      isCustomIndicator: true,
      is_hidden_study: false,
      format: { type: 'inherit' },
      plots: [{ id: 'plot_0', type: 'line' }],
      // 样式页必须给每个 plot 一个 title，否则设置对话框打不开
      styles: {
        plot_0: { title: '占位（覆盖层绘制）', isHidden: true },
      },
      defaults: {
        styles: {
          plot_0: {
            plottype: 2,
            linestyle: 0,
            linewidth: 1,
            trackprice: false,
            transparency: 100,
            visible: false,
            color: '#000000',
          },
        },
        inputs: defaults,
        showLabelsOnPriceScale: false,
        showLegendValues: false,
      },
      inputs: spec.inputs,
    } as never,
    constructor: function (this: Record<string, unknown>) {
      // 覆盖层负责绘制；指标主体只返回 NaN，不参与价格轴缩放
      this.init = function () {
        /* noop */
      };
      this.main = function () {
        return [Number.NaN];
      };
    } as never,
  };
}

export function profileIndicators(): CustomIndicator[] {
  return [
    createProfileStudy({
      description: SVP_DESCRIPTION,
      shortDescription: '会话成交量',
      id: 'mt-session-volume-profile@tv-basicstudies-1',
      scriptId: 'mt-session-volume-profile',
      inputs: SVP_INPUTS,
    }),
    createProfileStudy({
      description: TPO_DESCRIPTION,
      shortDescription: '会话 TPO',
      id: 'mt-session-tpo@tv-basicstudies-1',
      scriptId: 'mt-session-tpo',
      inputs: TPO_INPUTS,
    }),
  ];
}
