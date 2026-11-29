import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { gateway } from '../../gateway/client';
import type { AiCoachResult, AiStatus, DraftOrder } from '../../gateway/types';
import { AiPrecheck } from './AiPrecheck';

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

const RESULT: AiCoachResult = {
  kind: 'precheck',
  symbol: 'EURUSD',
  text: '### 计划与历史\n- 风险 1R。\n### 规则缺口\n- 止损已设。\n### 下单前请确认\n- 复核点差。\n\nAI 提示，不构成交易建议',
  fields: [{ key: 'plan', label: '计划', text: 'EURUSD buy · 0.5 手' }],
  bytes: 400,
  provider: 'anthropic',
  model: 'claude-sonnet-5-5',
  profile: 'default',
  usage: { input: 700, output: 150 },
  generatedAt: 1796000000,
  cached: false,
  disclaimer: 'AI 提示，不构成交易建议',
};

const DRAFT: DraftOrder = {
  active: false,
  symbol: 'EURUSD',
  side: 'buy',
  type: 'market',
  price: 0,
  sl: 1.08,
  tp: 1.09,
  volume: 0.5,
};

describe('AiPrecheck', () => {
  it('发送填好的计划与规则，结果不阻塞下单', async () => {
    const call = vi
      .spyOn(gateway, 'call')
      .mockImplementation(((method: string) => {
        if (method === 'ai.status') return Promise.resolve(STATUS);
        if (method === 'ai.precheck') return Promise.resolve(RESULT);
        return Promise.reject(new Error(`unexpected ${method}`));
      }) as typeof gateway.call);

    render(
      <AiPrecheck
        symbol="EURUSD"
        draft={DRAFT}
        preview={null}
        rules={['止损已设', '风险不超过 1R']}
        tag="突破"
      />,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'AI 检查' }));
    expect(await screen.findByText('规则缺口')).toBeInTheDocument();
    expect(
      screen.getByText('AI 提示，不构成交易建议 · anthropic / claude-sonnet-5-5'),
    ).toBeInTheDocument();
    const params = call.mock.calls.find((item) => item[0] === 'ai.precheck')?.[1] as Record<
      string,
      unknown
    >;
    expect(params.plan).toMatchObject({ symbol: 'EURUSD', side: 'buy', volume: 0.5, sl: 1.08 });
    expect(params.rules).toEqual(['止损已设', '风险不超过 1R']);
  });
});
