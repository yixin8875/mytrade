import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { gateway } from '../gateway/client';
import type {
  AiCoachResult,
  AiPreviewResult,
  AiStatus,
  AiViewResult,
  AiViewsResult,
} from '../gateway/types';
import { useApp } from '../store/useApp';
import { AiMarketPanel } from './AiMarketPanel';

const STATUS: AiStatus = {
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
  promptTemplates: { day: '', week: '', month: '', quarter: '', trade: '', replay: '' },
  defaults: { includeNotes: false },
  budget: { dailyTokens: 0 },
  keys: { anthropic: true, openai: false, compatible: false },
  providers: [
    { id: 'anthropic', label: 'Anthropic（Claude）', defaultModel: 'claude-sonnet-5-5' },
  ],
  usage: {
    month: { calls: 0, input: 0, output: 0, tokens: 0 },
    today: { calls: 0, input: 0, output: 0, tokens: 0 },
    tasks: [],
  },
  modelsCache: { fetchedAt: 0, count: 0 },
  notice: '',
};

const MARKET: AiCoachResult = {
  kind: 'market',
  symbol: 'EURUSD',
  timeframe: 'M15',
  asOf: '2026-11-29T09:12:00+08:00',
  text: '### 当前盘面\n- 区间上部，RSI 58。\n### 风险与不一致\n- 持仓风险 1R。\n### 执行清单\n- 止损已设。\n\nAI 提示，不构成交易建议',
  fields: [{ key: 'price', label: '报价', text: 'EURUSD M15 · 买 1.084 / 卖 1.0842' }],
  bytes: 512,
  provider: 'anthropic',
  model: 'claude-sonnet-5-5',
  profile: 'default',
  usage: { input: 800, output: 200 },
  generatedAt: 1796000000,
  cached: false,
  disclaimer: 'AI 提示，不构成交易建议',
};

const PREVIEW: AiPreviewResult = {
  preview: true,
  kind: 'market',
  symbol: 'EURUSD',
  timeframe: 'M15',
  fields: [{ key: 'price', label: '报价', text: 'EURUSD M15 · 买 1.084 / 卖 1.0842' }],
  payload: {},
  bytes: 480,
};

const VIEW: AiViewResult = {
  kind: 'view',
  symbol: 'EURUSD',
  timeframe: '15',
  timeframeLabel: 'M15',
  asOf: '2026-11-29T09:12:00+08:00',
  direction: '偏多',
  confidence: '高',
  horizon: '日内',
  horizonBars: 24,
  priceAtCall: 1.0841,
  text: '### 结论\n- 偏向：偏多\n- 把握度：高\n- 时间尺度：日内\n### 依据\n- M15 区间上部\n### 反方证据\n- H4 走弱\n### 观察位\n- 1.0890 / 1.0820\n### 失效条件\n- 跌回中部\n\nAI 研判仅为概率性参考，不构成投资建议。',
  fields: [{ key: 'tf:M15', label: 'M15', text: '变动 0.42%' }],
  bytes: 900,
  provider: 'anthropic',
  model: 'claude-sonnet-5-5',
  profile: 'default',
  usage: { input: 900, output: 300 },
  generatedAt: 1796000000,
  viewId: 7,
  cached: false,
  disclaimer: 'AI 研判仅为概率性参考，不构成投资建议。',
};

const VIEWS: AiViewsResult = {
  history: [],
  pending: [],
  stats: {
    sample: 3,
    hits: 2,
    misses: 1,
    ranges: 0,
    hitRate: 0.67,
    shown: false,
    evaluated: 3,
    minSample: 20,
    bySymbol: {},
    byTimeframe: {},
    byModel: {},
  },
  evaluated: 0,
  checkedAt: 1796000000,
  disclaimer: 'AI 研判仅为概率性参考，不构成投资建议。',
};

function mockGateway() {
  return vi
    .spyOn(gateway, 'call')
    .mockImplementation(((method: string, params: Record<string, unknown> = {}) => {
      if (method === 'ai.status') return Promise.resolve(STATUS);
      if (method === 'ai.market' && params.preview) return Promise.resolve(PREVIEW);
      if (method === 'ai.market') return Promise.resolve(MARKET);
      if (method === 'ai.view') return Promise.resolve(VIEW);
      if (method === 'ai.views') return Promise.resolve(VIEWS);
      return Promise.reject(new Error(`unexpected ${method}`));
    }) as typeof gateway.call);
}

describe('AiMarketPanel', () => {
  beforeEach(() => {
    useApp.setState({ symbol: 'EURUSD', resolution: '15' });
  });

  it('分析盘面时只发送当前品种与周期，并显示三节结果', async () => {
    const call = mockGateway();
    render(<AiMarketPanel />);
    await userEvent.click(await screen.findByRole('button', { name: '分析当前盘面' }));
    await waitFor(() => expect(screen.getByText('区间上部，RSI 58。')).toBeInTheDocument());
    expect(call).toHaveBeenCalledWith('ai.market', { symbol: 'EURUSD', timeframe: '15' });
    expect(screen.getAllByText('AI 提示，不构成交易建议').length).toBeGreaterThan(0);
  });

  it('可以查看将发送的字段，研判页签显示样本不足', async () => {
    mockGateway();
    render(<AiMarketPanel />);
    await userEvent.click(await screen.findByRole('button', { name: '将发送哪些内容' }));
    expect(await screen.findByText('将发送的字段')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '研判' }));
    expect(await screen.findByText(/样本不足/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '生成研判' }));
    expect(await screen.findByText('偏多')).toBeInTheDocument();
    expect(screen.getByText('把握度 高')).toBeInTheDocument();
  });
});
