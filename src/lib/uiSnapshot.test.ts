import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gateway } from '../gateway/client';
import { startUiSnapshotSync } from './uiSnapshot';

vi.mock('../gateway/client', () => ({
  gateway: { call: vi.fn(async () => ({})) },
}));

describe('界面设置快照同步', () => {
  beforeEach(() => {
    window.localStorage.clear();
    vi.mocked(gateway.call).mockClear();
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
});
