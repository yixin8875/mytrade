import { useCallback, useEffect, useState } from 'react';
import { RefreshCw, Sparkles } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Textarea } from '@/components/ui/textarea';
import { gateway } from '../gateway/client';
import { dateLabel } from '../lib/routines';
import { useApp } from '../store/useApp';
import type {
  DailyReviewAnswers,
  DailyReviewList,
  DailyReviewPreview,
} from '../gateway/types';

const RANGES = [7, 30] as const;
const EMPTY: DailyReviewAnswers = { best: '', worst: '', next: '' };

const PROMPTS: { key: keyof DailyReviewAnswers; label: string; hint: string }[] = [
  { key: 'best', label: '今天最好的决策', hint: '哪一笔、哪个动作最值得重复？' },
  { key: 'worst', label: '今天最差的决策', hint: '是入场、加仓、还是没按计划离场？' },
  { key: 'next', label: '明天只做一件事', hint: '写一个能执行的动作，不写愿望。' },
];

function fmtMoney(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${value > 0 ? '+' : ''}${value.toFixed(digits)}`;
}

function fmtRate(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${Math.round(value * 100)}%`;
}

function fmtR(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${value > 0 ? '+' : ''}${value.toFixed(2)}R`;
}

function Metric({ label, value, tone }: { label: string; value: string; tone?: 'good' | 'bad' }) {
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-[10px] text-muted-foreground/70">{label}</span>
      <span
        className={cn(
          'num font-mono text-[13px]',
          tone === 'good' && 'text-success-foreground',
          tone === 'bad' && 'text-destructive',
        )}
      >
        {value}
      </span>
    </div>
  );
}

/** 盘后 3 分钟总结：自动汇总当天数据 + 三句回答，挂在本机 SQLite */
export function DailyReviewCard({
  date,
  onSelectDay,
}: {
  date: string;
  onSelectDay: (day: string) => void;
}) {
  const notify = useApp((s) => s.notify);
  const [preview, setPreview] = useState<DailyReviewPreview | null>(null);
  const [history, setHistory] = useState<DailyReviewList | null>(null);
  const [drafts, setDrafts] = useState<DailyReviewAnswers>(EMPTY);
  const [range, setRange] = useState<number>(7);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiText, setAiText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (day: string, days: number) => {
    setLoading(true);
    try {
      const [next, list] = await Promise.all([
        gateway.call<DailyReviewPreview>('daily.review.preview', { date: day }),
        gateway.call<DailyReviewList>('daily.review.list', { days }),
      ]);
      setPreview(next);
      setHistory(list);
      setDrafts({
        best: next.review?.best ?? '',
        worst: next.review?.worst ?? '',
        next: next.review?.next ?? '',
      });
      setAiText(null);
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(date, range);
  }, [load, date, range]);

  const save = async () => {
    if (!preview) return;
    setSaving(true);
    try {
      const result = await gateway.call<{
        day: string;
        review: DailyReviewPreview['review'];
      }>('daily.review.save', { date: preview.day, ...drafts });
      setPreview((current) =>
        current ? { ...current, review: result.review } : current,
      );
      const list = await gateway.call<DailyReviewList>('daily.review.list', {
        days: range,
      });
      setHistory(list);
      notify('success', '盘后总结已保存');
    } catch (err) {
      notify('error', (err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const draftWithAi = async () => {
    if (!preview) return;
    setAiLoading(true);
    try {
      const result = await gateway.call<{ text: string }>('ai.review', {
        kind: 'day',
        date: preview.day,
      });
      setAiText(result.text);
    } catch (err) {
      notify('error', (err as Error).message);
    } finally {
      setAiLoading(false);
    }
  };

  const metrics = preview?.metrics;
  const editable = Boolean(preview?.editable);
  const dirty =
    Boolean(preview) &&
    (drafts.best !== (preview?.review?.best ?? '') ||
      drafts.worst !== (preview?.review?.worst ?? '') ||
      drafts.next !== (preview?.review?.next ?? ''));

  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-2.5">
        <div className="flex items-baseline gap-2">
          <h2 className="text-[13px] font-medium">盘后 3 分钟总结</h2>
          <span className="text-[11px] text-muted-foreground/60">
            {preview ? dateLabel(preview.day, preview.today) : '读取中…'}
            {preview && !editable && ' · 只读'}
          </span>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex items-center rounded-lg border border-border p-0.5">
            {RANGES.map((value) => (
              <button
                key={value}
                type="button"
                onClick={() => setRange(value)}
                className={cn(
                  'rounded-md px-2 py-0.5 text-[10px] transition-colors',
                  value === range
                    ? 'bg-accent text-foreground'
                    : 'text-muted-foreground hover:text-foreground',
                )}
              >
                {value} 天
              </button>
            ))}
          </div>
          <Button
            size="xs"
            variant="outline"
            onClick={() => void load(date, range)}
            disabled={loading}
          >
            <RefreshCw size={12} className={cn(loading && 'animate-spin')} />
            刷新
          </Button>
        </div>
      </div>

      {error && (
        <p className="border-b border-destructive/20 bg-destructive/10 px-4 py-2 text-[12px] text-destructive-foreground">
          读取失败：{error}
        </p>
      )}

      {metrics && (
        <div className="grid grid-cols-2 gap-x-4 gap-y-3 border-b border-border/60 px-4 py-3 sm:grid-cols-4">
          <Metric
            label="交易 / 胜率"
            value={`${metrics.trades} 笔 · ${metrics.winRate === null ? '—' : `${metrics.winRate}%`}`}
          />
          <Metric
            label="净盈亏"
            value={fmtMoney(metrics.netPnl)}
            tone={metrics.netPnl > 0 ? 'good' : metrics.netPnl < 0 ? 'bad' : undefined}
          />
          <Metric
            label="平均 R / 累计"
            value={`${fmtR(metrics.avgR)} / ${fmtR(metrics.totalR)}`}
            tone={
              (metrics.avgR ?? 0) > 0 ? 'good' : (metrics.avgR ?? 0) < 0 ? 'bad' : undefined
            }
          />
          <Metric
            label="单笔最大浮亏"
            value={fmtMoney(metrics.maxFloatingLoss)}
            tone={
              metrics.maxFloatingLoss !== null && metrics.maxFloatingLoss < 0
                ? 'bad'
                : undefined
            }
          />
          <Metric
            label="点差 / 滑点"
            value={`${metrics.avgSpread?.toFixed(1) ?? '—'} / ${metrics.avgSlippage?.toFixed(2) ?? '—'}`}
          />
          <Metric
            label="纪律 通过/改写/拦截"
            value={`${metrics.discipline.passed} / ${metrics.discipline.overridden} / ${metrics.discipline.blocked}`}
            tone={metrics.discipline.blocked > 0 ? 'bad' : undefined}
          />
          <Metric
            label="例行完成"
            value={`${metrics.routines.done}/${metrics.routines.total} · ${fmtRate(metrics.routines.rate)}`}
          />
          <Metric
            label="盘后例行"
            value={`${metrics.routines.postDone}/${metrics.routines.postTotal} · ${fmtRate(metrics.routines.postRate)}`}
          />
        </div>
      )}

      <div className="space-y-3 px-4 py-3">
        {PROMPTS.map((prompt) => (
          <label key={prompt.key} className="block">
            <span className="flex items-baseline justify-between gap-2">
              <span className="text-[12px] font-medium">{prompt.label}</span>
              <span className="text-[10px] text-muted-foreground/60">{prompt.hint}</span>
            </span>
            <Textarea
              className="mt-1"
              size="sm"
              rows={2}
              value={drafts[prompt.key]}
              disabled={!editable}
              maxLength={2000}
              onChange={(event) =>
                setDrafts((current) => ({
                  ...current,
                  [prompt.key]: event.target.value,
                }))
              }
              placeholder={editable ? '写一句就够' : '这一天已超过补写窗口'}
            />
          </label>
        ))}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              onClick={() => void save()}
              disabled={!editable || saving || !dirty}
            >
              {saving ? '保存中…' : '保存总结'}
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void draftWithAi()}
              disabled={aiLoading || !preview}
            >
              <Sparkles size={13} className={cn(aiLoading && 'animate-pulse')} />
              {aiLoading ? '生成中…' : '生成 AI 草稿'}
            </Button>
          </div>
          <span className="text-[10px] text-muted-foreground/60">
            {preview?.review
              ? `已保存 · ${new Date(preview.review.updatedAt * 1000).toLocaleTimeString('zh-CN', { hour12: false })}`
              : '只存在本机'}
          </span>
        </div>

        {aiText && (
          <div className="rounded-lg border border-border bg-sidebar/60 px-3 py-2">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium text-muted-foreground">AI 复盘草稿</span>
              <button
                type="button"
                className="text-[10px] text-muted-foreground hover:text-foreground"
                onClick={() => setAiText(null)}
              >
                收起
              </button>
            </div>
            <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap font-sans text-[12px] leading-relaxed text-foreground/80">
              {aiText}
            </pre>
          </div>
        )}
      </div>

      {history && history.reviews.length > 0 && (
        <div className="border-t border-border/60 px-4 py-2.5">
          <div className="flex items-baseline justify-between">
            <span className="text-[11px] font-medium text-muted-foreground">
              最近 {history.days} 天已写 {history.reviews.length} 天
            </span>
          </div>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {history.reviews.map((item) => (
              <button
                key={item.day}
                type="button"
                onClick={() => onSelectDay(item.day)}
                title={item.next || item.best || item.day}
                className={cn(
                  'rounded-md border px-1.5 py-0.5 font-mono text-[10px] transition-colors',
                  item.day === date
                    ? 'border-brand/60 bg-brand/10 text-foreground'
                    : 'border-border text-muted-foreground hover:text-foreground',
                )}
              >
                {item.day.slice(5)}
                {item.next ? ` · ${item.next.slice(0, 8)}` : ''}
              </button>
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}
