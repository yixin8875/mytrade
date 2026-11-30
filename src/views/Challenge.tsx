import { useCallback, useEffect, useState } from 'react';
import { Pencil, RefreshCw, Target, Trash2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import {
  Dialog,
  DialogClose,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { gateway } from '../gateway/client';
import { useApp } from '../store/useApp';
import type {
  ChallengeConfig,
  ChallengeStatus,
  ChallengeView,
} from '../gateway/types';

const STATUS_TEXT: Record<ChallengeStatus, string> = {
  active: '进行中',
  passed: '已达标',
  daily_loss: '触发单日上限',
  total_loss: '触发总回撤上限',
  expired: '已到期',
};

const STATUS_TONE: Record<ChallengeStatus, string> = {
  active: 'border-brand/40 bg-brand/10 text-foreground',
  passed: 'border-success/40 bg-success/10 text-success-foreground',
  daily_loss: 'border-destructive/40 bg-destructive/10 text-destructive-foreground',
  total_loss: 'border-destructive/40 bg-destructive/10 text-destructive-foreground',
  expired: 'border-border bg-accent text-muted-foreground',
};

interface Draft {
  name: string;
  startDay: string;
  startBalance: string;
  profitTargetPct: string;
  maxDailyLossPct: string;
  maxTotalLossPct: string;
  minTradingDays: string;
  durationDays: string;
  riskPerTradePct: string;
}

function fmtMoney(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return value.toLocaleString('zh-CN', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

function fmtSigned(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${value > 0 ? '+' : ''}${fmtMoney(value)}`;
}

function fmtPct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${value > 0 ? '+' : ''}${value.toFixed(2)}%`;
}

function ratioText(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  return `${Math.round(Math.min(1, Math.max(0, value)) * 100)}%`;
}

function draftFrom(
  config: ChallengeConfig | null,
  view: ChallengeView | null,
): Draft {
  return {
    name: config?.name ?? '挑战',
    startDay: config?.startDay ?? view?.today ?? '',
    startBalance: String(config?.startBalance ?? view?.account.balance ?? ''),
    profitTargetPct: String(config?.profitTargetPct ?? 8),
    maxDailyLossPct: String(config?.maxDailyLossPct ?? 4),
    maxTotalLossPct: String(config?.maxTotalLossPct ?? 8),
    minTradingDays: String(config?.minTradingDays ?? 5),
    durationDays: String(config?.durationDays ?? 30),
    riskPerTradePct: String(config?.riskPerTradePct ?? 0.5),
  };
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <label className="block">
      <span className="flex items-baseline justify-between gap-2">
        <span className="text-[12px] font-medium">{label}</span>
        {hint && <span className="text-[10px] text-muted-foreground/60">{hint}</span>}
      </span>
      <span className="mt-1 block">{children}</span>
    </label>
  );
}

function Meter({
  label,
  value,
  hint,
  ratio,
  tone,
}: {
  label: string;
  value: string;
  hint: string;
  ratio: number | null;
  tone?: 'good' | 'bad';
}) {
  const width = ratio === null ? 0 : Math.min(1, Math.max(0, ratio)) * 100;
  return (
    <div>
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[11px] text-muted-foreground">{label}</span>
        <span
          className={cn(
            'num font-mono text-[12px]',
            tone === 'good' && 'text-success-foreground',
            tone === 'bad' && 'text-destructive-foreground',
          )}
        >
          {value}
        </span>
      </div>
      <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-accent">
        <div
          className={cn(
            'h-full rounded-full transition-[width]',
            tone === 'bad' ? 'bg-destructive' : 'bg-brand',
          )}
          style={{ width: `${width}%` }}
        />
      </div>
      <p className="mt-1 truncate text-[10px] text-muted-foreground/60">{hint}</p>
    </div>
  );
}

/** 概览「今天」区：挑战目标进度 + 今日/总风险预算 */
export function ChallengeCard() {
  const conn = useApp((s) => s.conn);
  const activeLogin = useApp((s) => s.account?.login ?? 0);
  const notify = useApp((s) => s.notify);

  const [view, setView] = useState<ChallengeView | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [drafts, setDrafts] = useState<Draft>(draftFrom(null, null));
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const next = await gateway.call<ChallengeView>('challenge.get', {});
      setView(next);
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (conn !== 'open') return;
    void load();
  }, [conn, activeLogin, load]);

  const openEditor = () => {
    setDrafts(draftFrom(view?.config ?? null, view));
    setEditorOpen(true);
  };

  const save = async () => {
    const balance = Number(drafts.startBalance);
    if (!Number.isFinite(balance) || balance <= 0) {
      notify('error', '起始余额必须大于 0');
      return;
    }
    setSaving(true);
    try {
      await gateway.call('challenge.save', {
        config: {
          enabled: true,
          name: drafts.name.trim() || '挑战',
          startDay: drafts.startDay,
          startBalance: balance,
          profitTargetPct: Number(drafts.profitTargetPct),
          maxDailyLossPct: Number(drafts.maxDailyLossPct),
          maxTotalLossPct: Number(drafts.maxTotalLossPct),
          minTradingDays: Number(drafts.minTradingDays),
          durationDays: Number(drafts.durationDays),
          riskPerTradePct: Number(drafts.riskPerTradePct),
        },
      });
      notify('success', '挑战规则已保存');
      setEditorOpen(false);
      await load();
    } catch (err) {
      notify('error', (err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const reset = async () => {
    if (!window.confirm('删除挑战规则？已有的交易记录不会受影响。')) return;
    try {
      await gateway.call('challenge.reset', {});
      notify('success', '挑战规则已删除');
      setEditorOpen(false);
      await load();
    } catch (err) {
      notify('error', (err as Error).message);
    }
  };

  const progress = view?.progress ?? null;
  const config = view?.config ?? null;

  return (
    <Card className="mt-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Target size={15} strokeWidth={1.5} className="text-muted-foreground" />
          <span className="text-[13px] font-semibold">挑战进度与风险预算</span>
          {progress && (
            <span
              className={cn(
                'rounded-md border px-1.5 py-0.5 text-[10px]',
                STATUS_TONE[progress.status],
              )}
            >
              {STATUS_TEXT[progress.status]}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          <Button size="xs" variant="ghost" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={12} className={cn(loading && 'animate-spin')} />
            刷新
          </Button>
          <Button size="xs" variant="outline" onClick={openEditor}>
            <Pencil size={12} />
            {config ? '调整规则' : '设置挑战'}
          </Button>
        </div>
      </div>

      {error && (
        <p className="mt-2 rounded-md border border-destructive/20 bg-destructive/10 px-2 py-1 text-[11px] text-destructive-foreground">
          读取失败：{error}
        </p>
      )}

      {!config && !error && (
        <p className="mt-2 text-[12px] leading-relaxed text-muted-foreground">
          把一次评估或自设挑战的目标、亏损上限和期限写下来，这里会每天算目标进度、今日剩余风险预算和总回撤余地。
        </p>
      )}

      {config && progress && (
        <>
          <div className="mt-3 grid gap-x-6 gap-y-3 sm:grid-cols-2 xl:grid-cols-4">
            <Meter
              label="目标进度"
              value={`${fmtPct(progress.profitPct)} / ${config.profitTargetPct}%`}
              hint={
                progress.targetRemaining === null
                  ? '账户未连接'
                  : progress.targetRemaining > 0
                    ? `还差 ${fmtMoney(progress.targetRemaining)}`
                    : '目标已达成'
              }
              ratio={progress.targetProgress}
              tone={progress.status === 'passed' ? 'good' : undefined}
            />
            <Meter
              label="今日风险预算"
              value={
                progress.dailyRemaining === null
                  ? '—'
                  : `剩 ${fmtMoney(progress.dailyRemaining)} / ${fmtMoney(progress.dailyLimit)}`
              }
              hint={
                progress.dailyRemaining === null
                  ? '等网关给出今日盈亏'
                  : `今日已用 ${ratioText(progress.dailyUsed)}`
              }
              ratio={progress.dailyUsed}
              tone={progress.status === 'daily_loss' ? 'bad' : undefined}
            />
            <Meter
              label="总回撤余地"
              value={
                progress.totalRemaining === null
                  ? '—'
                  : `剩 ${fmtMoney(progress.totalRemaining)} / ${fmtMoney(progress.totalLimit)}`
              }
              hint={
                progress.totalDrawdown === null
                  ? '账户未连接'
                  : `已回撤 ${fmtMoney(progress.totalDrawdown)}`
              }
              ratio={progress.totalUsed}
              tone={progress.status === 'total_loss' ? 'bad' : undefined}
            />
            <Meter
              label="交易日 / 期限"
              value={`${progress.tradingDays} / ${config.minTradingDays} 天`}
              hint={`第 ${progress.daysElapsed}/${progress.durationDays} 天 · 剩 ${progress.daysLeft} 天`}
              ratio={
                config.minTradingDays > 0
                  ? progress.tradingDays / config.minTradingDays
                  : null
              }
              tone={
                progress.tradingDays >= config.minTradingDays ? 'good' : undefined
              }
            />
          </div>

          <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2.5 text-[11px] text-muted-foreground">
            <span>
              建议单笔风险{' '}
              <span className="num font-mono text-foreground">
                {fmtMoney(progress.riskAmount)}
              </span>
              {progress.riskBudgetTrades !== null && (
                <>
                  {' · 今日预算约够 '}
                  <span className="num font-mono text-foreground">
                    {progress.riskBudgetTrades}
                  </span>
                  {' 笔'}
                </>
              )}
            </span>
            <span className="num font-mono text-muted-foreground/60">
              净 {fmtSigned(progress.profit)} · {progress.startDay} → {progress.endDay}
            </span>
          </div>
        </>
      )}

      {editorOpen && (
        <Dialog open onOpenChange={(open) => !open && setEditorOpen(false)}>
          <DialogPopup showCloseButton={false} className="max-w-[560px]">
            <DialogHeader>
              <DialogTitle className="text-[15px]">挑战规则</DialogTitle>
              <p className="mt-0.5 text-[11px] text-muted-foreground/60">
                规则只存在本机；按起始余额计算目标金额与亏损上限。
              </p>
            </DialogHeader>
            <DialogPanel className="space-y-3">
              <Field label="名称">
                <Input
                  value={drafts.name}
                  maxLength={40}
                  onChange={(event) =>
                    setDrafts((current) => ({ ...current, name: event.target.value }))
                  }
                />
              </Field>
              <div className="grid grid-cols-2 gap-3">
                <Field label="起始日期">
                  <Input
                    type="date"
                    value={drafts.startDay}
                    onChange={(event) =>
                      setDrafts((current) => ({
                        ...current,
                        startDay: event.target.value,
                      }))
                    }
                  />
                </Field>
                <Field
                  label="起始余额"
                  hint={view ? `当前 ${fmtMoney(view.account.balance)}` : undefined}
                >
                  <Input
                    type="number"
                    value={drafts.startBalance}
                    onChange={(event) =>
                      setDrafts((current) => ({
                        ...current,
                        startBalance: event.target.value,
                      }))
                    }
                  />
                </Field>
                <Field label="目标收益 %">
                  <Input
                    type="number"
                    step="0.1"
                    value={drafts.profitTargetPct}
                    onChange={(event) =>
                      setDrafts((current) => ({
                        ...current,
                        profitTargetPct: event.target.value,
                      }))
                    }
                  />
                </Field>
                <Field label="单笔风险 %">
                  <Input
                    type="number"
                    step="0.1"
                    value={drafts.riskPerTradePct}
                    onChange={(event) =>
                      setDrafts((current) => ({
                        ...current,
                        riskPerTradePct: event.target.value,
                      }))
                    }
                  />
                </Field>
                <Field label="单日最大亏损 %">
                  <Input
                    type="number"
                    step="0.1"
                    value={drafts.maxDailyLossPct}
                    onChange={(event) =>
                      setDrafts((current) => ({
                        ...current,
                        maxDailyLossPct: event.target.value,
                      }))
                    }
                  />
                </Field>
                <Field label="总最大回撤 %">
                  <Input
                    type="number"
                    step="0.1"
                    value={drafts.maxTotalLossPct}
                    onChange={(event) =>
                      setDrafts((current) => ({
                        ...current,
                        maxTotalLossPct: event.target.value,
                      }))
                    }
                  />
                </Field>
                <Field label="最少交易日">
                  <Input
                    type="number"
                    value={drafts.minTradingDays}
                    onChange={(event) =>
                      setDrafts((current) => ({
                        ...current,
                        minTradingDays: event.target.value,
                      }))
                    }
                  />
                </Field>
                <Field label="挑战天数">
                  <Input
                    type="number"
                    value={drafts.durationDays}
                    onChange={(event) =>
                      setDrafts((current) => ({
                        ...current,
                        durationDays: event.target.value,
                      }))
                    }
                  />
                </Field>
              </div>
              <div className="flex items-center justify-between gap-2 pt-1">
                <div>
                  {config && (
                    <Button size="sm" variant="ghost" onClick={() => void reset()}>
                      <Trash2 size={13} />
                      删除规则
                    </Button>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <DialogClose render={<Button size="sm" variant="outline" />}>
                    取消
                  </DialogClose>
                  <Button size="sm" onClick={() => void save()} disabled={saving}>
                    {saving ? '保存中…' : '保存'}
                  </Button>
                </div>
              </div>
            </DialogPanel>
          </DialogPopup>
        </Dialog>
      )}
    </Card>
  );
}
