import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gateway } from '../gateway/client';
import {
  claimUiRestoreReload,
  restoreMissingUiSnapshot,
  startUiSnapshotSync,
} from './uiSnapshot';

vi.mock('../gateway/client', () => ({
  gateway: { call: vi.fn(async () => ({})) },
}));

describe('界面设置快照同步', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.mocked(gateway.call).mockClear();
    vi.mocked(gateway.call).mockResolvedValue({});
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('localStorage 没有模板键时不推空快照', () => {
    window.localStorage.setItem('mytrade.theme', '"light"');
    const stop = startUiSnapshotSync(1000);

    vi.advanceTimersByTime(3000);

    expect(gateway.call).not.toHaveBeenCalled();
    stop();
  });

  it('立即推送模板在内的设置，内容没变不重复推送', async () => {
    window.localStorage.setItem('mytrade.templates', '{"activeId":"a","list":[]}');
    const stop = startUiSnapshotSync(1000);
    await vi.advanceTimersByTimeAsync(0);

    expect(gateway.call).toHaveBeenCalledTimes(1);
    const [method, params] = vi.mocked(gateway.call).mock.calls[0];
    expect(method).toBe('ui.snapshot.set');
    expect(
      (params as { snapshot: Record<string, string> }).snapshot['mytrade.templates'],
    ).toBe('{"activeId":"a","list":[]}');

    await vi.advanceTimersByTimeAsync(3000);
    expect(gateway.call).toHaveBeenCalledTimes(1);
    stop();
  });

  it('已知网关有图表配置时，不拿缺少 chartStates 的快照覆盖它', async () => {
    window.localStorage.setItem('mytrade.templates', '{"activeId":"a","list":[]}');
    const stop = startUiSnapshotSync(1000, { protectChartStates: true });

    await vi.advanceTimersByTimeAsync(3000);

    expect(gateway.call).not.toHaveBeenCalled();
    stop();
  });
});

describe('启动时回填缺失的界面设置', () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.mocked(gateway.call).mockClear();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('本地缺 chartStates 时从网关回填缺失项，保留本地已有的值', async () => {
    window.localStorage.setItem('mytrade.templates', 'local-templates');
    vi.mocked(gateway.call).mockImplementation(async (method: string) => {
      if (method !== 'ui.snapshot.get') return {};
      return {
        'mytrade.templates': 'remote-templates',
        'mytrade.chartStates': '{"main":{"state":{},"savedAt":1}}',
        'mytrade.layout': '"1"',
        other: 'x',
      };
    });

    const result = await restoreMissingUiSnapshot();

    expect(result).toEqual({ restored: 2, remoteHadChartStates: true });
    expect(window.localStorage.getItem('mytrade.templates')).toBe('local-templates');
    expect(window.localStorage.getItem('mytrade.chartStates')).toBe(
      '{"main":{"state":{},"savedAt":1}}',
    );
    expect(window.localStorage.getItem('mytrade.layout')).toBe('"1"');
    expect(window.localStorage.getItem('other')).toBeNull();
  });

  it('本地 chartStates 完好时不请求网关，也不覆盖', async () => {
    const localState = '{"main":{"state":{},"savedAt":1}}';
    window.localStorage.setItem('mytrade.chartStates', localState);

    const result = await restoreMissingUiSnapshot();

    expect(result).toEqual({ restored: 0, remoteHadChartStates: false });
    expect(gateway.call).not.toHaveBeenCalled();
    expect(window.localStorage.getItem('mytrade.chartStates')).toBe(localState);
  });

  it('本地 chartStates 是坏 JSON 时用网关副本替换', async () => {
    const remoteState = '{"main":{"state":{},"savedAt":2}}';
    window.localStorage.setItem('mytrade.chartStates', '{broken');
    vi.mocked(gateway.call).mockResolvedValue({ 'mytrade.chartStates': remoteState });

    const result = await restoreMissingUiSnapshot();

    expect(result).toEqual({ restored: 1, remoteHadChartStates: true });
    expect(window.localStorage.getItem('mytrade.chartStates')).toBe(remoteState);
  });

  it('网关副本也没有 chartStates 时只回填其它缺失项', async () => {
    vi.mocked(gateway.call).mockResolvedValue({ 'mytrade.templates': 'remote-templates' });

    const result = await restoreMissingUiSnapshot();

    expect(result).toEqual({ restored: 1, remoteHadChartStates: false });
    expect(window.localStorage.getItem('mytrade.templates')).toBe('remote-templates');
  });

  it('网关调用失败时安静地按默认值启动', async () => {
    vi.mocked(gateway.call).mockRejectedValue(new Error('offline'));

    const result = await restoreMissingUiSnapshot();

    expect(result).toEqual({ restored: 0, remoteHadChartStates: false });
  });

  it('同一次会话只允许回填后刷新一次，避免循环', () => {
    expect(claimUiRestoreReload()).toBe(true);
    expect(claimUiRestoreReload()).toBe(false);
  });
});
