import { useCallback, useEffect, useState } from 'react';
import { cn } from '@/lib/utils';
import { ChevronDown, Loader2, MessageCircle, Send, Sparkles } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card as CossCard } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { SegmentedControl, SegmentedControlItem } from '@/components/ui/segmented-control';
import { gateway } from '../gateway/client';
import { parseAiReview } from '../lib/aiReviewText';
import { usePrivacyMask } from '../lib/privacy';
import type {
  AiCachedResult,
  AiChatMessage,
  AiChatResult,
  AiDueItem,
  AiDueResult,
  AiKind,
  AiPayloadPreview,
  AiReviewResult,
  AiStatus,
} from '../gateway/types';

type AiTarget =
  | { kind: 'trade'; positionId: number }
  | { kind: 'replay'; sessionId: string };

interface Props {
  /** 日历复盘：YYYY-MM-DD；当日看这一天，周/月/季看截止这一天 */
  date?: string;
  /** 单笔或回放点评；给了 target 时不再显示区间切换 */
  target?: AiTarget;
  /** 日历复盘里由提醒卡跳到上周/上月截止日；不传则只切换区间 */
  onSelectDate?: (date: string) => void;
}

const CHAT_TURNS = 6;
const CHAT_CHIPS = [
  '把「问题出在哪」展开说说',
  '给一条可以写进策略手册的规则',
  '哪些数字最值得注意？',
];

function fmtWhen(ts: number): string {
  const when = new Date(ts * 1000);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())} ${pad(
    when.getHours(),
  )}:${pad(when.getMinutes())}`;
}

function fmtTokens(value: number): string {
  return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}

const PERIODS: [AiKind, string][] = [
  ['day', '当日'],
  ['week', '本周'],
  ['month', '本月'],
  ['quarter', '本季'],
];

function idleLead(kind: AiKind, date?: string): string {
  if (kind === 'week') return `本周复盘统计截止 ${date} 的 7 天；`;
  if (kind === 'month') return `本月复盘统计从月初到 ${date}；`;
  if (kind === 'quarter') return `本季复盘统计从季初到 ${date}；`;
  return '生成的复盘只发给模型做文字总结，';
}

/**
 * AI 复盘面板：没有 Key 或没开启时整块不渲染（功能完全不可见）。
 * 生成前可展开「将发送哪些字段」，笔记必须手动勾选才会带上。
 */
export function AiReviewPanel({ date, target, onSelectDate }: Props) {
  usePrivacyMask();
  const [status, setStatus] = useState<AiStatus | null>(null);
  const [diaryKind, setDiaryKind] = useState<AiKind>('day');
  const [preview, setPreview] = useState<AiPayloadPreview | null>(null);
  const [result, setResult] = useState<AiReviewResult | null>(null);
  const [includeNotes, setIncludeNotes] = useState(false);
  const [showFields, setShowFields] = useState(false);
  const [showRaw, setShowRaw] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [due, setDue] = useState<AiDueItem[]>([]);
  const [dueHidden, setDueHidden] = useState<string[]>([]);
  const [chatOpen, setChatOpen] = useState(false);
  const [messages, setMessages] = useState<AiChatMessage[]>([]);
  const [question, setQuestion] = useState('');
  const [chatBusy, setChatBusy] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);

  const kind = target?.kind ?? diaryKind;
  const positionId = target?.kind === 'trade' ? target.positionId : undefined;
  const sessionId = target?.kind === 'replay' ? target.sessionId : undefined;
  const isDiary = target === undefined;

  const visible = Boolean(status?.enabled && status?.hasKey);

  useEffect(() => {
    let alive = true;
    gateway
      .call<AiStatus>('ai.status')
      .then((next) => {
        if (alive) setStatus(next);
      })
      .catch(() => {
        if (alive) setStatus(null);
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    setResult(null);
    setError(null);
    setMessages([]);
    setQuestion('');
    setChatError(null);
  }, [kind, date, includeNotes, positionId, sessionId]);

  // 到期提醒只读本地库：上周/上月没有 AI 复盘且有交易时提示，不请求模型
  useEffect(() => {
    if (!visible || !isDiary) return;
    let alive = true;
    gateway
      .call<AiDueResult>('ai.due')
      .then((next) => {
        if (alive) setDue(next.items);
      })
      .catch(() => {
        // 提醒失败不打扰复盘面板
      });
    return () => {
      alive = false;
    };
  }, [visible, isDiary]);

  const loadPreview = useCallback(async () => {
    if (!visible) return;
    try {
      const next = await gateway.call<AiPayloadPreview>('ai.payload', {
        kind,
        date,
        includeNotes,
        positionId,
        sessionId,
      });
      setPreview(next);
    } catch (err) {
      setError((err as Error).message);
    }
  }, [visible, kind, date, includeNotes, positionId, sessionId]);

  useEffect(() => {
    void loadPreview();
  }, [loadPreview]);

  // 切日期/区间时先把本地缓存铺出来：不读 Key、不出网，命中就直接显示上次的复盘
  useEffect(() => {
    if (!visible) return;
    let alive = true;
    gateway
      .call<AiCachedResult>('ai.cached', {
        kind,
        date,
        includeNotes,
        positionId,
        sessionId,
      })
      .then((next) => {
        if (!alive || next.text === null || next.generatedAt === null) return;
        setResult({
          kind: next.kind,
          date: next.date,
          provider: next.provider,
          model: next.model,
          text: next.text,
          generatedAt: next.generatedAt,
          cached: next.cached,
          usage: next.usage,
          fields: next.fields,
        });
      })
      .catch(() => {
        // 缓存读取失败不影响面板：用户仍可手动生成
      });
    return () => {
      alive = false;
    };
  }, [visible, kind, date, includeNotes, positionId, sessionId]);

  if (!visible) return null;

  const clearCache = async () => {
    setBusy(true);
    setError(null);
    try {
      await gateway.call('ai.cacheClear', { kind, date, positionId, sessionId });
      setResult(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const generate = async (refresh: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const next = await gateway.call<AiReviewResult>('ai.review', {
        kind,
        date,
        includeNotes,
        positionId,
        sessionId,
        refresh,
      });
      setResult(next);
      setMessages([]);
      setChatError(null);
      setQuestion('');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const ask = async (textOverride?: string) => {
    const text = (textOverride ?? question).trim().slice(0, 500);
    if (!text || chatBusy) return;
    setChatBusy(true);
    setChatError(null);
    try {
      const next = await gateway.call<AiChatResult>('ai.chat', {
        kind,
        date,
        includeNotes,
        positionId,
        sessionId,
        question: text,
        history: messages.map((item) => ({ role: item.role, text: item.text })),
      });
      setMessages([...messages, { role: 'user', text }, { role: 'assistant', text: next.text }]);
      setQuestion('');
    } catch (err) {
      setChatError((err as Error).message);
    } finally {
      setChatBusy(false);
    }
  };

  const goToDue = (item: AiDueItem) => {
    setDueHidden((prev) => (prev.includes(item.kind) ? prev : [...prev, item.kind]));
    setDiaryKind(item.kind);
    onSelectDate?.(item.date);
  };

  const chatRounds = messages.filter((item) => item.role === 'user').length;

  return (
    <CossCard render={<section />} className="mt-3 gap-0 rounded-xl px-5 py-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[13px] font-medium">
          <Sparkles size={14} strokeWidth={1.6} />
          {isDiary ? 'AI 复盘' : 'AI 点评'}
          <span className="text-[11px] font-normal text-muted-foreground/60">
            {status?.provider === 'anthropic' ? 'Claude' : status?.model}
            {result?.cached ? ' · 缓存' : ''}
          </span>
        </div>
        <div className="flex items-center gap-2">
          {isDiary && (
            <SegmentedControl size="sm">
              {PERIODS.map(([value, label]) => {
                const active = kind === value;
                return (
                  <SegmentedControlItem
                    key={value}
                    data-checked={active ? '' : undefined}
                    aria-pressed={active}
                    onClick={() => setDiaryKind(value)}
                    className="px-2 text-[11px]"
                  >
                    {label}
                  </SegmentedControlItem>
                );
              })}
            </SegmentedControl>
          )}
          <Button
            variant="ghost"
            size="xs"
            aria-expanded={showFields}
            onClick={() => setShowFields((value) => !value)}
            className="gap-1 text-[11px] font-normal text-muted-foreground"
          >
            将发送哪些字段
            <ChevronDown
              size={12}
              strokeWidth={1.8}
              className={cn('transition-transform', showFields && 'rotate-180')}
            />
          </Button>
          <Button
            variant="outline"
            size="xs"
            onClick={() => void generate(Boolean(result))}
            disabled={busy}
            className="text-[11px] font-normal"
          >
            {busy ? (
              <Loader2 size={13} strokeWidth={1.6} className="animate-spin" />
            ) : (
              <Sparkles size={13} strokeWidth={1.6} />
            )}
            {busy
              ? '生成中…'
              : result
                ? isDiary
                  ? '重新生成'
                  : '重新点评'
                : isDiary
                  ? '生成复盘'
                  : '生成点评'}
          </Button>
        </div>
      </div>

      {isDiary &&
        due
          .filter((item) => !dueHidden.includes(item.kind))
          .map((item) => (
            <div
              key={item.kind}
              className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning/30 bg-warning/5 px-3 py-2 text-[11px] text-warning-foreground"
            >
              <span>
                {item.label}复盘还没生成 · {item.start} 至 {item.end} · {item.trades} 笔
              </span>
              <Button
                variant="outline"
                size="xs"
                onClick={() => goToDue(item)}
                className="text-[11px] font-normal"
              >
                去生成
              </Button>
            </div>
          ))}

      {showFields && (
        <div className="mt-3 rounded-lg border border-border bg-muted px-3 py-2.5">
          <div className="flex items-center justify-between text-[11px] text-muted-foreground/60">
            <span>只会发送下面这些内容，不含账户号、服务器、截图</span>
            {preview && <span className="num font-mono">{preview.bytes} 字节</span>}
          </div>
          <ul className="mt-2 space-y-1 text-[11px] leading-relaxed">
            {(preview?.fields ?? []).map((field) => (
              <li key={field.key} className="flex gap-2">
                <span className="text-foreground">{field.label}</span>
                <span className="text-muted-foreground">{field.text}</span>
              </li>
            ))}
            {!preview && <li className="text-muted-foreground/60">正在统计…</li>}
          </ul>
          {preview && (
            <button
              type="button"
              onClick={() => setShowRaw((value) => !value)}
              className="mt-2 text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
            >
              {showRaw ? '收起原始 JSON' : '查看原始 JSON'}
            </button>
          )}
          {showRaw && preview && (
            <pre className="mt-2 max-h-64 overflow-auto rounded-md border border-border/60 bg-background/60 p-2 font-mono text-[10px] leading-relaxed text-muted-foreground">
              {JSON.stringify(preview.payload, null, 2)}
            </pre>
          )}
          <label className="mt-2 flex items-center gap-1.5 text-[11px] text-muted-foreground">
            <Checkbox
              checked={includeNotes}
              onCheckedChange={setIncludeNotes}
              aria-label="同时发送我写的笔记（默认不发）"
            />
            同时发送我写的笔记（默认不发）
          </label>
        </div>
      )}

      {error && (
        <div className="mt-3 rounded-lg border border-warning/30 bg-warning/5 px-3 py-2 text-[11px] text-warning-foreground">
          {error}
        </div>
      )}

      {result ? (
        <div className="mt-3">
          <div className="space-y-2">
            {parseAiReview(result.text).map((section, index) => (
              <div
                key={index}
                className="rounded-lg border border-border/60 bg-muted/40 px-3 py-2"
              >
                {section.title && (
                  <div className="text-[11px] font-medium text-muted-foreground">
                    {section.title}
                  </div>
                )}
                <ul className="mt-1 space-y-1 text-[12px] leading-relaxed text-foreground/82">
                  {section.lines.map((line, lineIndex) => (
                    <li key={lineIndex} className="flex gap-1.5">
                      <span className="text-muted-foreground/50">·</span>
                      <span>{line}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
          <div className="mt-3 flex items-center gap-3 text-[10px] text-muted-foreground/60">
            <span>{fmtWhen(result.generatedAt)}</span>
            <span>{result.model}</span>
            {result.usage && (
              <span className="num font-mono">
                入 {fmtTokens(result.usage.input)} / 出 {fmtTokens(result.usage.output)} tokens
              </span>
            )}
            <span>只作建议，不写回交易数据</span>
            {result.cached && (
              <button
                type="button"
                onClick={() => void clearCache()}
                disabled={busy}
                className="ml-auto underline-offset-2 hover:text-foreground hover:underline disabled:opacity-50"
              >
                清除缓存
              </button>
            )}
          </div>

          <div className="mt-3 border-t border-border/60 pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => setChatOpen((value) => !value)}
                aria-expanded={chatOpen}
                className="flex items-center gap-1.5 text-[11px] text-muted-foreground hover:text-foreground"
              >
                <MessageCircle size={12} strokeWidth={1.6} />
                继续追问
                <span className="text-muted-foreground/50">
                  已问 {chatRounds}/{CHAT_TURNS} 轮
                </span>
                <ChevronDown
                  size={12}
                  strokeWidth={1.8}
                  className={cn('transition-transform', chatOpen && 'rotate-180')}
                />
              </button>
              <span className="text-[10px] text-muted-foreground/50">
                只基于这份复盘回答，不新增数据
              </span>
            </div>

            {chatOpen && (
              <div className="mt-2 space-y-2">
                {messages.map((item, index) => (
                  <div
                    key={index}
                    className={cn(
                      'rounded-lg border px-3 py-2 text-[12px] leading-relaxed',
                      item.role === 'user'
                        ? 'ml-8 border-border bg-muted/40'
                        : 'mr-8 border-border/60 bg-background',
                    )}
                  >
                    <div className="text-[10px] text-muted-foreground/60">
                      {item.role === 'user' ? '你' : 'AI'}
                    </div>
                    <div className="mt-0.5 whitespace-pre-wrap text-foreground/82">
                      {item.text}
                    </div>
                  </div>
                ))}
                {messages.length === 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {CHAT_CHIPS.map((chip) => (
                      <Button
                        key={chip}
                        variant="outline"
                        size="xs"
                        onClick={() => void ask(chip)}
                        disabled={chatBusy}
                        className="text-[11px] font-normal"
                      >
                        {chip}
                      </Button>
                    ))}
                  </div>
                )}
                {chatError && (
                  <div className="rounded-lg border border-warning/30 bg-warning/5 px-3 py-2 text-[11px] text-warning-foreground">
                    {chatError}
                  </div>
                )}
                {chatRounds >= CHAT_TURNS ? (
                  <p className="text-[11px] text-muted-foreground/60">
                    最多追问 {CHAT_TURNS} 轮，重新生成复盘可以开始新对话。
                  </p>
                ) : (
                  <div className="flex items-center gap-1.5">
                    <Input
                      value={question}
                      onChange={(event) => setQuestion(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' && !event.shiftKey) {
                          event.preventDefault();
                          void ask();
                        }
                      }}
                      placeholder="继续问这份复盘…"
                      maxLength={500}
                      className="h-8 text-[12px]"
                      aria-label="追问内容"
                    />
                    <Button
                      size="sm"
                      onClick={() => void ask()}
                      disabled={chatBusy || !question.trim()}
                      className="text-[11px] font-normal"
                    >
                      {chatBusy ? (
                        <Loader2 size={13} strokeWidth={1.6} className="animate-spin" />
                      ) : (
                        <Send size={13} strokeWidth={1.6} />
                      )}
                      发送
                    </Button>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      ) : (
        <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground/60">
          {isDiary
            ? idleLead(diaryKind, date)
            : target?.kind === 'trade'
              ? '只发送这笔交易的统计与你勾选的笔记，'
              : '只发送这次回放的聚合统计与你勾选的笔记，'}
          不会修改任何记录；同一内容重复打开会直接用缓存。
        </p>
      )}
    </CossCard>
  );
}
