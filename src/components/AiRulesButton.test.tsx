import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { gateway } from '../gateway/client';
import type { AiStatus, Playbook } from '../gateway/types';
import { AiRulesButton } from './AiRulesButton';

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

const BOOK: Playbook = {
  id: 'b1',
  login: 1,
  name: '主策略',
  description: '',
  rules: ['旧规则'],
  archived_at: null,
  created_at: 1795867200,
  updated_at: 1795867200,
};

function mockGateway() {
  const responses: Record<string, (params: Record<string, unknown>) => unknown> = {
    'ai.status': () => AI_STATUS,
    'ai.rules': () => ({
      candidates: [
        {
          text: '浮盈到 1R 后止损移到保本',
          reason: '3 次盈利单回吐',
          sources: ['week:2026-11-20'],
        },
        { text: '连续两笔亏损后停止交易', reason: '', sources: [] },
      ],
      sourceCount: 2,
      days: 90,
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      profile: 'default',
      usage: { input: 100, output: 50 },
    }),
    'strategy.save': (params) => ({
      playbook: { ...BOOK, rules: params.rules as string[] },
    }),
  };
  return vi
    .spyOn(gateway, 'call')
    .mockImplementation(((method: string, params: Record<string, unknown> = {}) => {
      const handler = responses[method];
      return handler
        ? Promise.resolve(handler(params))
        : Promise.reject(new Error(`unexpected ${method}`));
    }) as typeof gateway.call);
}

describe('AiRulesButton', () => {
  it('候选默认不勾选，编辑并确认后才追加到策略手册', async () => {
    const call = mockGateway();
    const user = userEvent.setup();
    const onSaved = vi.fn();
    render(<AiRulesButton books={[BOOK]} defaultBookId="b1" onSaved={onSaved} />);

    await user.click(await screen.findByRole('button', { name: 'AI 候选规则' }));

    await waitFor(() => expect(call).toHaveBeenCalledWith('ai.rules', { days: 90 }));
    expect(await screen.findByText('从最近复盘生成候选规则')).toBeInTheDocument();
    expect(screen.getByDisplayValue('浮盈到 1R 后止损移到保本')).toBeInTheDocument();
    expect(screen.getByText('依据：3 次盈利单回吐')).toBeInTheDocument();
    expect(screen.getByText('week:2026-11-20')).toBeInTheDocument();

    const write = screen.getByRole('button', { name: '写入策略手册（0）' });
    expect(write).toBeDisabled();

    await user.click(screen.getByRole('checkbox', { name: '选择规则 1' }));
    expect(screen.getByRole('button', { name: '写入策略手册（1）' })).toBeEnabled();

    const rule = screen.getByLabelText('规则 1');
    await user.clear(rule);
    await user.type(rule, '浮盈到 1R 后移到保本');

    await user.click(screen.getByRole('button', { name: '写入策略手册（1）' }));

    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('strategy.save', {
        id: 'b1',
        name: '主策略',
        description: '',
        rules: ['旧规则', '浮盈到 1R 后移到保本'],
      }),
    );
    expect(onSaved).toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.queryByText('从最近复盘生成候选规则')).not.toBeInTheDocument(),
    );
  });

  it('AI 未开启时不渲染入口', async () => {
    vi.spyOn(gateway, 'call').mockResolvedValue({
      ...AI_STATUS,
      enabled: false,
      hasKey: false,
    });
    render(<AiRulesButton books={[BOOK]} defaultBookId="b1" onSaved={vi.fn()} />);
    await waitFor(() => expect(gateway.call).toHaveBeenCalledWith('ai.status'));
    expect(screen.queryByRole('button', { name: 'AI 候选规则' })).not.toBeInTheDocument();
  });
});
