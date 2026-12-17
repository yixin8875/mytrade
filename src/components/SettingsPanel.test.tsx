import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { gateway } from '../gateway/client';
import type { AiProfile, AiStatus, GatewayHealth } from '../gateway/types';
import { useApp } from '../store/useApp';
import { SettingsPanel } from './SettingsPanel';

type CallImpl = (
  method: string,
  params?: Record<string, unknown>,
  timeoutMs?: number,
) => Promise<unknown>;

function resetApp() {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  useApp.setState({
    page: 'settings',
    conn: 'closed',
    health: null,
    account: null,
    settingsSection: 'appearance',
    settingsReturn: null,
    exportDays: 30,
    toast: null,
  });
}

function mockGateway() {
  const impl: CallImpl = (method) => {
    if (method === 'alerts.channels.list') {
      return Promise.resolve({ channels: [], schema: {} });
    }
    if (method === 'data.backup.list') return Promise.resolve([]);
    if (method === 'data.info') {
      return Promise.resolve({
        dir: 'C:/data',
        exports: 'C:/data/exports',
        backups: 'C:/data/backups',
      });
    }
    if (method === 'data.export') {
      return Promise.resolve({
        kind: 'json',
        name: 'export.json',
        path: 'C:/data/exports/export.json',
        rows: 0,
        bytes: 0,
      });
    }
    return Promise.resolve([]);
  };
  return vi.spyOn(gateway, 'call').mockImplementation(impl as unknown as typeof gateway.call);
}

describe('SettingsPanel', () => {
  beforeEach(resetApp);

  it('左侧显示五个分组标题和全部分区按钮', () => {
    render(<SettingsPanel />);

    for (const group of ['界面', '交易', '账户与通知', '数据', '实验与系统']) {
      expect(screen.getByText(group)).toBeInTheDocument();
    }

    for (const label of [
      '外观',
      '图表',
      '交易模板',
      '交易与风控',
      '开仓纪律',
      'MT5 账户',
      '告警',
      '数据与备份',
      '诊断',
      'Pine 脚本',
      'AI 复盘',
    ]) {
      expect(screen.getByRole('button', { name: label })).toBeInTheDocument();
    }
  });

  it('点击「诊断」后挂载审计面板', async () => {
    const user = userEvent.setup();
    render(<SettingsPanel />);

    await user.click(screen.getByRole('button', { name: '诊断' }));

    expect(useApp.getState().settingsSection).toBe('diagnostics');
    expect(screen.getByRole('button', { name: '立即对账' })).toBeInTheDocument();
    expect(
      screen.getByText('UTC 日期 · JSONL 文件 · 最多返回 300 条'),
    ).toBeInTheDocument();
  });

  it('「告警」分区加载推送通道并显示空状态', async () => {
    const spy = mockGateway();
    const user = userEvent.setup();
    render(<SettingsPanel />);

    await user.click(screen.getByRole('button', { name: '告警' }));

    expect(screen.getByText('推送通道')).toBeInTheDocument();
    await waitFor(() => expect(spy).toHaveBeenCalledWith('alerts.channels.list'));
    expect(
      await screen.findByText('还没有配置推送通道。添加后，价格告警会同时推送到这里。'),
    ).toBeInTheDocument();
  });

  it('「数据与备份」显示五个导出按钮，复盘会话 JSON 调用 data.export', async () => {
    const spy = mockGateway();
    const user = userEvent.setup();
    render(<SettingsPanel />);

    await user.click(screen.getByRole('button', { name: '数据与备份' }));

    for (const label of [
      '交易日志 CSV',
      '执行质量 CSV',
      '审计日志 JSONL',
      '设置 JSON',
      '复盘会话 JSON',
    ]) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }

    await user.click(screen.getByText('复盘会话 JSON'));

    await waitFor(() =>
      expect(spy).toHaveBeenCalledWith(
        'data.export',
        expect.objectContaining({ kind: 'replay' }),
        30_000,
      ),
    );
  });

  it('图表里选了自定义周期后，设置页「默认周期」显示对应标签', () => {
    useApp.setState({ settingsSection: 'chart', resolution: '7' });
    render(<SettingsPanel />);

    expect(screen.getByLabelText('默认周期')).toHaveTextContent('7m');
  });

  it('settingsReturn 为 overview 时「返回」回到概览', async () => {
    const user = userEvent.setup();
    useApp.setState({ settingsReturn: 'overview' });
    render(<SettingsPanel />);

    await user.click(screen.getByRole('button', { name: '返回' }));

    expect(useApp.getState().page).toBe('overview');
  });

  it('导出天数来自 store，setExportDays 后导出使用新值', async () => {
    const spy = mockGateway();
    const user = userEvent.setup();
    useApp.setState({ settingsSection: 'data', exportDays: 30 });
    render(<SettingsPanel />);

    await user.click(screen.getByRole('button', { name: '7 天' }));
    expect(useApp.getState().exportDays).toBe(7);

    await user.click(screen.getByText('交易日志 CSV'));

    await waitFor(() =>
      expect(spy).toHaveBeenCalledWith(
        'data.export',
        expect.objectContaining({ kind: 'journal', days: 7 }),
        30_000,
      ),
    );
  });

  it('风控页展示熔断全平比例、亏损锁定提示并提交修改', async () => {
    const spy = mockGateway();
    spy.mockImplementation((async (method: string) => {
      if (method === 'system.setAccountRisk') {
        return {
          config: RISK_HEALTH.config,
          limits: { ...RISK_HEALTH.limits!, daily_flatten_pct: 90 },
          accountRisk: { daily_flatten_pct: 90 },
        };
      }
      return [];
    }) as unknown as typeof gateway.call);
    const user = userEvent.setup();
    useApp.setState({ settingsSection: 'risk', health: RISK_HEALTH });
    render(<SettingsPanel />);

    expect(screen.getByText(/今日已有亏损 12\.50/)).toBeInTheDocument();
    const input = screen.getByLabelText('熔断全平比例');
    expect(input).toHaveValue(95);

    await user.clear(input);
    await user.type(input, '90');
    await user.click(screen.getByRole('button', { name: /保存风控/ }));
    await user.click(await screen.findByRole('button', { name: '确认保存' }));

    await waitFor(() =>
      expect(spy).toHaveBeenCalledWith('system.setAccountRisk', {
        id: 'a',
        risk: { daily_flatten_pct: 90 },
      }),
    );
  });

  it('当日曾亏损但浮亏归零时仍显示全量锁定提示', () => {
    mockGateway();
    useApp.setState({
      settingsSection: 'risk',
      health: {
        ...RISK_HEALTH,
        risk: {
          ...RISK_HEALTH.risk,
          dailyLoss: 0,
          dayPnl: 0,
          dayHadLoss: true,
        } as GatewayHealth['risk'],
      },
    });
    render(<SettingsPanel />);

    expect(screen.getByText(/今日曾出现亏损，所有风控参数仅允许收紧/)).toBeInTheDocument();
  });

  it('亏损降档时展示降档字段、有效上限与恢复提示', () => {
    mockGateway();
    useApp.setState({
      settingsSection: 'risk',
      health: {
        ...RISK_HEALTH,
        risk: {
          ...RISK_HEALTH.risk,
          sizeCutActive: true,
          sizeCutFactor: 0.5,
          sizeCutStart: 1_767_225_600,
          sizeCutUntil: 1_767_484_800,
          effectiveMaxLot: 0.5,
          effectiveMaxRiskPct: 0.5,
        } as GatewayHealth['risk'],
      },
    });
    render(<SettingsPanel />);

    expect(screen.getByLabelText('亏损降档系数')).toHaveValue(0.5);
    expect(screen.getByLabelText('亏损降档天数')).toHaveValue(3);
    expect(
      screen.getByText(/亏损降档中：单笔上限 0\.50 手 \/ 风险 0\.50%/),
    ).toBeInTheDocument();
    expect(screen.getByText(/降档期间/)).toHaveTextContent(/仅允许收紧/);
    expect(
      screen.getByText(/当前生效：单笔上限 0\.50 手、单笔风险 0\.50%/),
    ).toBeInTheDocument();
  });

  it('可提交亏损降档系数与天数', async () => {
    const spy = mockGateway();
    spy.mockImplementation((async (method: string, params?: Record<string, unknown>) => {
      if (method === 'system.setAccountRisk') {
        return {
          config: RISK_HEALTH.config,
          limits: RISK_HEALTH.limits,
          accountRisk: params?.risk ?? {},
        };
      }
      return [];
    }) as unknown as typeof gateway.call);
    const user = userEvent.setup();
    useApp.setState({ settingsSection: 'risk', health: RISK_HEALTH });
    render(<SettingsPanel />);

    const factor = screen.getByLabelText('亏损降档系数');
    await user.clear(factor);
    await user.type(factor, '0.3');
    const days = screen.getByLabelText('亏损降档天数');
    await user.clear(days);
    await user.type(days, '5');
    await user.click(screen.getByRole('button', { name: /保存风控/ }));
    await user.click(await screen.findByRole('button', { name: '确认保存' }));

    await waitFor(() =>
      expect(spy).toHaveBeenCalledWith('system.setAccountRisk', {
        id: 'a',
        risk: { size_cut_factor: 0.3, size_cut_days: 5 },
      }),
    );
  });

  it('日亏上限可切换为固定金额并提交账户覆盖', async () => {
    const spy = mockGateway();
    spy.mockImplementation((async (method: string) => {
      if (method === 'system.setAccountRisk') {
        return {
          config: RISK_HEALTH.config,
          limits: { ...RISK_HEALTH.limits!, daily_loss_mode: 'amount', daily_loss_amount: 300 },
          accountRisk: { daily_loss_mode: 'amount', daily_loss_amount: 300 },
        };
      }
      return [];
    }) as unknown as typeof gateway.call);
    const user = userEvent.setup();
    useApp.setState({ settingsSection: 'risk', health: RISK_HEALTH });
    render(<SettingsPanel />);

    expect(screen.getByLabelText('当日亏损上限（百分比）')).toHaveValue(2);
    expect(screen.queryByLabelText('当日亏损上限（固定金额）')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '固定金额' }));
    expect(screen.queryByLabelText('当日亏损上限（百分比）')).not.toBeInTheDocument();
    const amountInput = screen.getByLabelText('当日亏损上限（固定金额）');
    await user.clear(amountInput);
    await user.type(amountInput, '300');
    await user.click(screen.getByRole('button', { name: /保存风控/ }));
    await user.click(await screen.findByRole('button', { name: '确认保存' }));

    await waitFor(() =>
      expect(spy).toHaveBeenCalledWith('system.setAccountRisk', {
        id: 'a',
        risk: { daily_loss_mode: 'amount', daily_loss_amount: 300 },
      }),
    );
  });
});

const RISK_HEALTH = {
  config: {
    max_lot: 1,
    max_risk_pct: 1,
    size_cut_factor: 0.5,
    size_cut_days: 3,
    max_spread_points: 0,
    max_positions: 3,
    daily_loss_mode: 'percent',
    daily_loss_pct: 2,
    daily_loss_amount: 0,
    daily_flatten_pct: 95,
    max_trades_per_day: 8,
    max_consecutive_losses: 3,
    cooldown_minutes: 30,
    ignore_loss_under: 5,
    trade_mode: 'demo',
    allow_live: false,
    deviation_points: 20,
    trailing_step_points: 5,
    magic: 1,
    discipline_mode: 'off',
    discipline_playbook: '',
    discipline_require_reason: false,
  },
  limits: {
    max_lot: 1,
    max_risk_pct: 1,
    size_cut_factor: 0.5,
    size_cut_days: 3,
    max_spread_points: 0,
    max_positions: 3,
    daily_loss_mode: 'percent',
    daily_loss_pct: 2,
    daily_loss_amount: 0,
    daily_flatten_pct: 95,
    max_trades_per_day: 8,
    max_consecutive_losses: 3,
    cooldown_minutes: 30,
    ignore_loss_under: 5,
  },
  accountRisk: {},
  activeAccountId: 'a',
  accounts: [
    {
      id: 'a',
      label: '主账户',
      login: 1,
      server: 'Demo',
      terminal_path: 'C:/a.exe',
      risk: {},
      discipline: {},
    },
  ],
  risk: {
    dayStartBalance: 10000,
    dayPnl: -12.5,
    dailyLoss: 12.5,
    dailyLossLimit: 200,
    remaining: 187.5,
    tradesToday: 1,
    maxTrades: 8,
    consecutiveLosses: 1,
    maxConsecutiveLosses: 3,
    cooldownUntil: 0,
    cooldownRemainingSec: 0,
    halted: false,
    haltReason: '',
    canTrade: true,
    blockReason: '',
  },
  tradeMode: 'demo',
} as unknown as GatewayHealth;

const AI_STATUS: AiStatus = {
  version: 4,
  enabled: true,
  hasKey: true,
  provider: 'anthropic',
  model: 'claude-sonnet-5-5',
  baseUrl: '',
  generation: { temperature: 0.4, maxTokens: 900, timeoutSeconds: 60, retries: 2 },
  profiles: [],
  routing: {
    review: 'default',
    chat: 'default',
    rules: 'default',
    market: 'default',
    precheck: 'default',
    position: 'default',
    alert: 'default',
    view: 'default',
    query: 'default',
    tag: 'default',
  },
  prompts: {
    mode: 'append',
    extra: { day: '', week: '', month: '', quarter: '', trade: '', replay: '' },
    override: { day: '', week: '', month: '', quarter: '', trade: '', replay: '' },
  },
  promptTemplates: { day: '# 默认模板', week: '# 默认模板', month: '# 默认模板', quarter: '# 默认模板', trade: '# 默认模板', replay: '# 默认模板' },
  defaults: { includeNotes: false },
  budget: { dailyTokens: 0 },
  keys: { anthropic: true, openai: false, compatible: false },
  providers: [
    { id: 'anthropic', label: 'Anthropic（Claude）', defaultModel: 'claude-sonnet-5-5' },
    { id: 'openai', label: 'OpenAI', defaultModel: 'gpt-5.1' },
    { id: 'compatible', label: 'OpenAI 兼容', defaultModel: '' },
  ],
  usage: {
    month: { calls: 14, input: 9000, output: 3000, tokens: 12000 },
    today: { calls: 2, input: 400, output: 100, tokens: 500 },
    tasks: [{ task: 'review', calls: 12, input: 8000, output: 2800 }],
  },
  modelsCache: { fetchedAt: 0, count: 0 },
  notice: '',
};

function mockAiGateway() {
  const responses: Record<string, (params: Record<string, unknown>) => unknown> = {
    'ai.status': () => AI_STATUS,
    'ai.models': () => ({
      models: [
        { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
        { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
      ],
      fetchedAt: 1795867200,
      cached: false,
      source: 'anthropic',
      notice: null,
    }),
    'ai.test': () => ({ ok: true, latencyMs: 42, count: 2, notice: null }),
    'ai.modelsClear': () => ({ ok: true }),
    'ai.settings.save': (params) => {
      const profiles = Object.entries(
        (params.profiles as Record<string, Omit<AiProfile, 'name'>> | undefined) ?? {},
      ).map(([name, item]) => ({ name, ...item }));
      return {
        ...AI_STATUS,
        enabled: Boolean(params.enabled),
        provider: String(params.provider ?? AI_STATUS.provider),
        model: String(params.model ?? AI_STATUS.model),
        baseUrl: String(params.baseUrl ?? ''),
        generation: (params.generation as AiStatus['generation']) ?? AI_STATUS.generation,
        profiles,
        routing: (params.routing as AiStatus['routing']) ?? AI_STATUS.routing,
        prompts: (params.prompts as AiStatus['prompts']) ?? AI_STATUS.prompts,
        defaults: (params.defaults as AiStatus['defaults']) ?? AI_STATUS.defaults,
        budget: (params.budget as AiStatus['budget']) ?? AI_STATUS.budget,
      };
    },
  };
  return vi.spyOn(gateway, 'call').mockImplementation(((method: string, params: Record<string, unknown> = {}) => {
    const handler = responses[method];
    return handler
      ? Promise.resolve(handler(params))
      : Promise.reject(new Error(`unexpected ${method}`));
  }) as typeof gateway.call);
}

describe('SettingsPanel AI 设置', () => {
  beforeEach(() => {
    resetApp();
    useApp.setState({ settingsSection: 'ai' });
  });

  it('显示五张 AI 设置卡、已保存模型与用量摘要', async () => {
    mockAiGateway();
    render(<SettingsPanel />);

    for (const title of [
      'AI 连接与模型',
      '生成参数',
      '模型档位与任务路由',
      '提示词',
      '用量与诊断',
    ]) {
      expect(await screen.findByText(title)).toBeInTheDocument();
    }
    expect(await screen.findByDisplayValue('claude-sonnet-5-5')).toBeInTheDocument();
    expect(await screen.findByText('12.0k')).toBeInTheDocument();
    expect(await screen.findByText(/入 9\.0k \/ 出 3\.0k/)).toBeInTheDocument();
    expect(await screen.findByText(/10\.8k · 12 次/)).toBeInTheDocument();
  });

  it('刷新模型列表调用 ai.models，测试连接显示结果', async () => {
    const call = mockAiGateway();
    const user = userEvent.setup();
    render(<SettingsPanel />);
    await screen.findByDisplayValue('claude-sonnet-5-5');

    await user.click(screen.getByRole('button', { name: '刷新模型列表' }));
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('ai.models', {
        provider: 'anthropic',
        baseUrl: '',
        refresh: true,
      }),
    );
    expect(await screen.findByText('2 个可选模型 · 刚刚获取')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '测试' }));
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('ai.test', { provider: 'anthropic', baseUrl: '' }),
    );
    expect(await screen.findByText('连接正常 · 2 个模型 · 42ms')).toBeInTheDocument();
  });

  it('编辑提示词、生成参数、档位与每日上限后保存完整 v2 载荷', async () => {
    const call = mockAiGateway();
    const user = userEvent.setup();
    render(<SettingsPanel />);
    await screen.findByDisplayValue('claude-sonnet-5-5');

    const temperature = screen.getByLabelText('温度');
    await user.clear(temperature);
    await user.type(temperature, '0.3');
    await user.type(screen.getByLabelText('提示词'), '请更直接');

    await user.type(screen.getByLabelText('新档位名'), 'fast');
    await user.click(screen.getByRole('button', { name: '添加档位' }));
    expect(screen.getByText('fast')).toBeInTheDocument();

    const daily = screen.getByLabelText('每日 token 上限');
    await user.clear(daily);
    await user.type(daily, '50000');

    await user.click(screen.getByRole('button', { name: '保存设置' }));

    await waitFor(() =>
      expect(call).toHaveBeenCalledWith(
        'ai.settings.save',
        expect.objectContaining({
          enabled: true,
          provider: 'anthropic',
          model: 'claude-sonnet-5-5',
          generation: { temperature: 0.3, maxTokens: 900, timeoutSeconds: 60, retries: 2 },
          profiles: {
            fast: {
              provider: 'anthropic',
              model: 'claude-sonnet-5-5',
              baseUrl: '',
              generation: { temperature: 0.3, maxTokens: 900, timeoutSeconds: 60, retries: 2 },
            },
          },
          routing: expect.objectContaining({ review: 'default', view: 'default' }),
          prompts: expect.objectContaining({
            mode: 'append',
            extra: expect.objectContaining({ day: '请更直接' }),
          }),
          defaults: { includeNotes: false },
          budget: { dailyTokens: 50000 },
        }),
      ),
    );
    expect(await screen.findByText('已保存')).toBeInTheDocument();
  });

  it('保存提供方 Key 与清除模型缓存使用对应命令', async () => {
    const call = mockAiGateway();
    const user = userEvent.setup();
    render(<SettingsPanel />);
    await screen.findByDisplayValue('claude-sonnet-5-5');

    await user.type(screen.getByLabelText('API Key'), 'sk-test-123');
    await user.click(screen.getByRole('button', { name: '保存 Key' }));

    await waitFor(() =>
      expect(call).toHaveBeenCalledWith(
        'ai.settings.save',
        expect.objectContaining({ apiKey: 'sk-test-123', keyProvider: 'anthropic' }),
      ),
    );

    await user.click(screen.getByRole('button', { name: '清除模型列表缓存' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('ai.modelsClear'));
    expect(await screen.findByText('模型列表缓存已清除')).toBeInTheDocument();
  });

  it('清除当前提供方 Key 时同时提交关闭启用', async () => {
    const call = mockAiGateway();
    const user = userEvent.setup();
    render(<SettingsPanel />);
    await screen.findByDisplayValue('claude-sonnet-5-5');

    await user.click(screen.getByRole('button', { name: '清除该提供方 Key' }));

    await waitFor(() =>
      expect(call).toHaveBeenCalledWith(
        'ai.settings.save',
        expect.objectContaining({ apiKey: '', keyProvider: 'anthropic', enabled: false }),
      ),
    );
  });
});
