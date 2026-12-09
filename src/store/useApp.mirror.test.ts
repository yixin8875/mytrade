import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * 模板的网关副本：localStorage 被 WebView2 重建后，启动时靠网关这份数据回填。
 * 这个文件不静态 import useApp：store 在模块求值时就读 localStorage。
 */
vi.mock('../gateway/client', () => ({
  gateway: { call: vi.fn(async () => ({})) },
}));

async function boot() {
  const { gateway } = await import('../gateway/client');
  const { useApp } = await import('./useApp');
  return { useApp, call: vi.mocked(gateway.call) };
}

beforeEach(() => {
  window.localStorage.clear();
  vi.resetModules();
});

describe('模板的网关副本', () => {
  it('保存模板时同步一份到网关', async () => {
    const { useApp, call } = await boot();

    useApp.getState().addTemplate();

    expect(call).toHaveBeenCalledWith(
      'ui.templates.set',
      expect.objectContaining({ list: expect.any(Array) }),
    );
  });

  it('启动时没读到模板：连上网关后从副本回填并落回本地', async () => {
    const { useApp, call } = await boot();
    expect(useApp.getState().settingsRecovery.templates).toBe(true);

    call.mockImplementation(async (method: string) => {
      if (method === 'ui.templates.get') {
        return {
          activeId: 'r1',
          list: [{ id: 'r1', name: '恢复的模板', riskPercent: 1, rewardR: 3, steps: [] }],
        };
      }
      return {};
    });

    const restored = await useApp.getState().syncTemplatesWithGateway();

    expect(restored).toBe(true);
    expect(useApp.getState().templates.map((item) => item.name)).toEqual(['恢复的模板']);
    expect(useApp.getState().settingsRecovery.templates).toBe(false);
    const saved = JSON.parse(window.localStorage.getItem('mytrade.templates') || '{}');
    expect(saved.activeId).toBe('r1');
  });

  it('本地存档健康时把当前模板镜像到网关，不回拉覆盖', async () => {
    window.localStorage.setItem(
      'mytrade.templates',
      JSON.stringify({
        activeId: 'a',
        list: [{ id: 'a', name: 'A', riskPercent: 1, rewardR: 2, steps: [] }],
      }),
    );
    const { useApp, call } = await boot();
    expect(useApp.getState().settingsRecovery.templates).toBe(false);

    await useApp.getState().syncTemplatesWithGateway();

    expect(call).not.toHaveBeenCalledWith('ui.templates.get', expect.anything());
    expect(call).toHaveBeenCalledWith(
      'ui.templates.set',
      expect.objectContaining({ activeId: 'a' }),
    );
  });

  it('网关也没有副本时保留默认模板并上行', async () => {
    const { useApp, call } = await boot();
    call.mockImplementation(async (method: string) =>
      method === 'ui.templates.get' ? { activeId: '', list: [] } : {},
    );

    const restored = await useApp.getState().syncTemplatesWithGateway();

    expect(restored).toBe(false);
    expect(useApp.getState().templates).toHaveLength(1);
    expect(useApp.getState().settingsRecovery.templates).toBe(false);
    expect(call).toHaveBeenCalledWith(
      'ui.templates.set',
      expect.objectContaining({ activeId: useApp.getState().activeTemplateId }),
    );
  });
});
