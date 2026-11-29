import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { gateway } from '../gateway/client';
import type { AiCachedResult, AiPayloadPreview, AiStatus } from '../gateway/types';
import { AiReviewPanel } from './AiReviewPanel';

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

const PREVIEW: AiPayloadPreview = {
  kind: 'day',
  date: '2026-11-20',
  fields: [],
  payload: { day: '2026-11-20' },
  bytes: 12,
};

const CACHED: AiCachedResult = {
  kind: 'day',
  date: '2026-11-20',
  provider: 'anthropic',
  model: 'claude-sonnet-5-5',
  text: '### 做对了什么\n- 控制了单笔风险。\n### 问题出在哪\n- 亏损集中在前两笔。\n### 下次怎么做\n- 浮盈到 1R 时移到保本。',
  generatedAt: 1795867200,
  cached: true,
  usage: { input: 1200, output: 300 },
  fields: [],
};

function mockGateway(overrides: Record<string, (params: Record<string, unknown>) => unknown> = {}) {
  const responses: Record<string, (params: Record<string, unknown>) => unknown> = {
    'ai.status': () => STATUS,
    'ai.payload': () => PREVIEW,
    'ai.cached': () => ({ ...CACHED, text: null, generatedAt: null, cached: false }),
    'ai.cacheClear': () => ({ removed: 1 }),
    'ai.due': () => ({ items: [], checkedAt: 0 }),
    ...overrides,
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

describe('AiReviewPanel', () => {
  it('切换日期时自动回显本地缓存，不需要再点生成', async () => {
    mockGateway({ 'ai.cached': () => CACHED });
    render(<AiReviewPanel date="2026-11-20" />);

    expect(await screen.findByText('控制了单笔风险。')).toBeInTheDocument();
    expect(screen.getByText('做对了什么')).toBeInTheDocument();
    expect(screen.getByText('下次怎么做')).toBeInTheDocument();
    expect(screen.getByText(/· 缓存/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重新生成' })).toBeInTheDocument();
  });

  it('命中缓存时可以清除，并立即回到未生成状态', async () => {
    const user = userEvent.setup();
    const call = mockGateway({ 'ai.cached': () => CACHED });
    render(<AiReviewPanel date="2026-11-20" />);

    await screen.findByText('控制了单笔风险。');
    await user.click(screen.getByRole('button', { name: '清除缓存' }));

    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('ai.cacheClear', { kind: 'day', date: '2026-11-20' }),
    );
    expect(screen.queryByText('控制了单笔风险。')).not.toBeInTheDocument();
    expect(screen.getByText(/不会修改任何记录/)).toBeInTheDocument();
  });

  it('没有缓存时保持未生成状态', async () => {
    mockGateway();
    render(<AiReviewPanel date="2026-11-20" />);

    expect(await screen.findByText(/不会修改任何记录/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '清除缓存' })).not.toBeInTheDocument();
  });

  it('切换本月后按 kind=month 读取缓存并带上日期', async () => {
    const user = userEvent.setup();
    const call = mockGateway();
    render(<AiReviewPanel date="2026-11-20" />);

    await user.click(await screen.findByRole('button', { name: '本月' }));
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('ai.cached', {
        kind: 'month',
        date: '2026-11-20',
        includeNotes: false,
        positionId: undefined,
        sessionId: undefined,
      }),
    );
    expect(screen.getByText(/本月复盘统计从月初到 2026-11-20/)).toBeInTheDocument();
  });

  it('展开字段后可查看实际发送的原始 JSON', async () => {
    const user = userEvent.setup();
    mockGateway();
    render(<AiReviewPanel date="2026-11-20" />);

    await user.click(await screen.findByRole('button', { name: '将发送哪些字段' }));
    await user.click(await screen.findByRole('button', { name: '查看原始 JSON' }));

    expect(screen.getByText(/"day": "2026-11-20"/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '收起原始 JSON' })).toBeInTheDocument();
  });

  it('显示 token 用量', async () => {
    mockGateway({ 'ai.cached': () => CACHED });
    render(<AiReviewPanel date="2026-11-20" />);

    expect(await screen.findByText(/入 1\.2k \/ 出 300 tokens/)).toBeInTheDocument();
  });

  it('单笔目标只发 kind 与 positionId，且不显示区间切换', async () => {
    const user = userEvent.setup();
    const call = mockGateway({
      'ai.review': () => ({
        ...CACHED,
        cached: false,
        usage: null,
      }),
    });
    render(<AiReviewPanel target={{ kind: 'trade', positionId: 11 }} />);

    expect(await screen.findByText('AI 点评')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '本周' })).not.toBeInTheDocument();
    expect(screen.getByText(/只发送这笔交易的统计/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '生成点评' }));
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('ai.review', {
        kind: 'trade',
        date: undefined,
        includeNotes: false,
        positionId: 11,
        sessionId: undefined,
        refresh: false,
      }),
    );
  });

  it('继续追问只带原复盘与历史，并显示回答', async () => {
    const user = userEvent.setup();
    const call = mockGateway({
      'ai.cached': () => CACHED,
      'ai.chat': () => ({
        kind: 'day',
        anchor: '2026-11-20',
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        profile: 'default',
        text: '这笔的亏损主要集中在第二次加仓。',
        usage: { input: 900, output: 120 },
        rounds: 1,
        remaining: 5,
      }),
    });
    render(<AiReviewPanel date="2026-11-20" />);

    await screen.findByText('控制了单笔风险。');
    await user.click(screen.getByRole('button', { name: /继续追问/ }));
    await user.type(screen.getByLabelText('追问内容'), '为什么算扛单？');
    await user.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('ai.chat', {
        kind: 'day',
        date: '2026-11-20',
        includeNotes: false,
        positionId: undefined,
        sessionId: undefined,
        question: '为什么算扛单？',
        history: [],
      }),
    );
    expect(await screen.findByText('这笔的亏损主要集中在第二次加仓。')).toBeInTheDocument();
    expect(screen.getByText('已问 1/6 轮')).toBeInTheDocument();

    await user.type(screen.getByLabelText('追问内容'), '那下次怎么做？');
    await user.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() =>
      expect(call).toHaveBeenLastCalledWith(
        'ai.chat',
        expect.objectContaining({
          question: '那下次怎么做？',
          history: [
            { role: 'user', text: '为什么算扛单？' },
            { role: 'assistant', text: '这笔的亏损主要集中在第二次加仓。' },
          ],
        }),
      ),
    );
  });

  it('上周未复盘时显示提醒卡，点「去生成」切到上周截止日', async () => {
    const user = userEvent.setup();
    mockGateway({
      'ai.cached': () => CACHED,
      'ai.due': () => ({
        items: [
          {
            kind: 'week',
            label: '上周',
            start: '2026-11-16',
            end: '2026-11-22',
            date: '2026-11-22',
            trades: 5,
          },
        ],
        checkedAt: 0,
      }),
    });
    const onSelectDate = vi.fn();
    render(<AiReviewPanel date="2026-11-20" onSelectDate={onSelectDate} />);

    expect(await screen.findByText(/上周复盘还没生成/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '去生成' }));

    expect(onSelectDate).toHaveBeenCalledWith('2026-11-22');
    expect(screen.queryByText(/上周复盘还没生成/)).not.toBeInTheDocument();
  });
});
