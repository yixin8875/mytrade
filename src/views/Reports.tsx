import { useEffect, useMemo, useState } from 'react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { gateway } from '../gateway/client';
import { RangeChips } from '../components/RangeChips';
import { PrimaryStat, StatGroups } from '../components/StatBoard';
import { StatsScopePicker } from '../components/StatsScopePicker';
import { statsScopeArg, statsScopeKey, useApp } from '../store/useApp';
import { fmtMoney, fmtSigned, signedClass } from '../lib/format';
import { usePrivacyMask } from '../lib/privacy';
import { fmtLocalDay } from '../lib/time';
import { ExecutionsSection } from './Executions';
import type {
  JournalBreakdown,
  JournalExecutionCross,
  JournalFilter,
  JournalRStats,
  JournalStats,
  JournalTemplateStats,
} from '../gateway/types';

type CurveMode = 'pnl' | 'r';

function fmtDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '—';
  if (sec < 60) return `${Math.round(sec)}秒`;
  if (sec < 3600) return `${Math.floor(sec / 60)}分`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}时${Math.floor((sec % 3600) / 60)}分`;
  return `${Math.floor(sec / 86400)}天`;
}

function fmtR(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return `${value >= 0 ? '+' : ''}${value.toFixed(2)}R`;
}

function fmtPct(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return `${value.toFixed(1)}%`;
}

function fmtPoints(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—';
  return `${value >= 0 ? '+' : ''}${value.toFixed(2)} 点`;
}

/** 报表页签：统计报表与执行质量共用一套区间 */
export function ReportsTab() {
  const [days, setDays] = useState(30);

  return (
    <div className="console-scope h-full min-h-0 overflow-auto bg-sidebar">
      <div className="mx-auto w-full max-w-[1240px] px-8 py-8">
        <header className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <h1 className="text-[24px] font-medium tracking-[-0.01em]">报表</h1>
            <p className="mt-1.5 text-[13px] text-muted-foreground">
              统计报表与执行质量共用同一区间
            </p>
          </div>
          <RangeChips value={days} onChange={setDays} />
        </header>

        <ReportsSection days={days} />
        <ExecutionsSection days={days} />
      </div>
    </div>
  );
}

/** 统计报表：区间汇总、盈亏 / R 曲线、模板执行与分组表现 */
export function ReportsSection({ days }: { days: number }) {
  const setPage = useApp((s) => s.setPage);
  const setJournalFilter = useApp((s) => s.setJournalFilter);
  const setJournalDays = useApp((s) => s.setJournalDays);
  const activeLogin = useApp((s) => s.account?.login ?? 0);
  const serverOffset = useApp((s) => s.health?.serverOffset ?? 0);
  const statsScope = useApp((s) => s.statsScope);
  const scopeKey = statsScopeKey(statsScope);
  usePrivacyMask();

  const [mode, setMode] = useState<CurveMode>('pnl');
  const [currency, setCurrency] = useState<string | null>(null);
  const [stats, setStats] = useState<JournalStats | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 下钻：把分组行变成交易日志的筛选，跳过去后卡片与列表用同一口径
  const drill = (filter: JournalFilter) => {
    setJournalFilter(filter);
    setJournalDays(days);
    setPage('journal');
  };

  useEffect(() => {
    let alive = true;
    setLoading(true);
    gateway
      .call<JournalStats>('journal.stats', { days, ...statsScopeArg(statsScope) })
      .then((next) => {
        if (!alive) return;
        setStats(next);
        setError(null);
        const groups = next.currencyGroups ?? [];
        setCurrency((prev) =>
          next.mixedCurrency
            ? prev && groups.some((item) => item.key === prev)
              ? prev
              : (groups[0]?.key ?? null)
            : null,
        );
      })
      .catch((err: Error) => {
        if (alive) setError(err.message);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
    // statsScope 由 scopeKey 代表，避免对象每次重建触发重复请求
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [days, activeLogin, scopeKey]);

  const summary = stats?.summary;
  const r: JournalRStats | undefined = stats?.r;
  const curve = stats?.curve ?? [];
  const rCurve = stats?.rCurve ?? [];
  const groups = stats?.currencyGroups ?? [];
  const mixed = !!stats?.mixedCurrency && groups.length > 1;
  const activeGroup = mixed
    ? (groups.find((item) => item.key === currency) ?? groups[0] ?? null)
    : null;
  // 多币种时金额只用当前币种组的汇总，R 与胜率仍用合并值
  const viewSummary = activeGroup?.summary ?? summary;
  const pnlCurve = activeGroup?.curve ?? curve;
  const points = useMemo(
    () =>
      (mode === 'pnl' ? pnlCurve : rCurve).map((point) => ({
        t: point.t,
        value: point.cum,
      })),
    [mode, pnlCurve, rCurve],
  );
  const empty = !loading && (!summary || summary.trades === 0);
  const emptyPnl =
    !loading && !empty && mode === 'pnl' && mixed && pnlCurve.length === 0;
  const noR = !loading && rCurve.length === 0;
  // 风险来源：订单止损最可靠，其次是持仓期记录与下单意图
  const sources = r?.sources;
  const sourceText = sources
    ? [
        sources.order ? `订单 ${sources.order}` : null,
        sources.position ? `持仓 ${sources.position}` : null,
        sources.intent ? `意图 ${sources.intent}` : null,
        sources.journal ? `存档 ${sources.journal}` : null,
      ]
        .filter(Boolean)
        .join(' · ') || '—'
    : '—';

  return (
    <section className="mt-8">
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h2 className="text-[16px] font-medium tracking-[-0.01em]">统计报表</h2>
          <p className="mt-1.5 text-[13px] text-muted-foreground">
            以已平仓交易为准，按区间汇总胜率、盈亏、R 与模板执行
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <StatsScopePicker />
          <span className="text-[13px] text-muted-foreground">
            {days > 0 ? `最近 ${days} 天` : '全部历史'}
          </span>
        </div>
      </header>

      {mixed && (
        <div className="mt-4 flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card px-3 py-2">
          <span className="text-[11px] text-muted-foreground">币种</span>
          {groups.map((item) => (
            <Button
              key={item.key}
              size="xs"
              variant={activeGroup?.key === item.key ? 'secondary' : 'ghost'}
              onClick={() => setCurrency(item.key)}
              title={`${item.summary.trades} 笔交易`}
            >
              {item.currency ?? '币种未知'}
              <span className="ml-1 opacity-60">{item.summary.trades}</span>
            </Button>
          ))}
          <span className="ml-auto text-[11px] text-muted-foreground">
            金额按币种分开统计，不跨币种相加；R 与胜率仍为合并值
          </span>
        </div>
      )}

      {error && (
        <div className="mt-4 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-[13px] text-destructive-foreground">
          读取统计失败：{error}
        </div>
      )}

      <div className="mt-6 grid gap-3 lg:grid-cols-[minmax(220px,0.75fr)_minmax(0,2fr)]">
        <PrimaryStat
          label={mixed ? `净盈亏 · ${activeGroup?.currency ?? '未知币种'}` : '净盈亏'}
          value={viewSummary ? fmtSigned(viewSummary.netPnl) : '—'}
          tone={viewSummary ? signedClass(viewSummary.netPnl) : undefined}
          hint={summary ? `${summary.trades} 笔交易` : undefined}
        />
        <StatGroups
          groups={[
            {
              title: '钱',
              rows: [
                {
                  label: '盈亏比',
                  value:
                    viewSummary?.profitFactor != null
                      ? viewSummary.profitFactor.toFixed(2)
                      : '—',
                  hint: viewSummary
                    ? `平均盈利 ${fmtMoney(viewSummary.avgWin ?? 0)} / 亏损 ${fmtMoney(viewSummary.avgLoss ?? 0)}`
                    : undefined,
                },
                {
                  label: '期望 / 笔',
                  value:
                    viewSummary?.expectancy != null
                      ? fmtSigned(viewSummary.expectancy)
                      : '—',
                  tone:
                    viewSummary?.expectancy != null
                      ? signedClass(viewSummary.expectancy)
                      : undefined,
                  hint: viewSummary
                    ? `最好 ${fmtSigned(viewSummary.bestTrade ?? 0)} / 最差 ${fmtSigned(viewSummary.worstTrade ?? 0)}`
                    : undefined,
                },
              ],
            },
            {
              title: '过程',
              rows: [
                {
                  label: '胜率',
                  value: summary?.winRate != null ? `${summary.winRate.toFixed(1)}%` : '—',
                  hint: summary ? `${summary.wins} 胜 / ${summary.losses} 负` : undefined,
                },
                {
                  label: '1R 到达率',
                  value: fmtPct(r?.hit1R),
                  hint: '最高浮盈 ≥ 初始风险的占比',
                },
              ],
            },
            {
              title: '风险',
              rows: [
                {
                  label: '平均 R',
                  value: fmtR(r?.avgR),
                  tone: r?.avgR != null ? signedClass(r.avgR) : undefined,
                  hint:
                    r && r.trades > 0
                      ? `${r.trades} 笔可折算 · 覆盖 ${fmtPct(r.coverage)}`
                      : '下单带止损后自动统计',
                },
                {
                  label: '累计 R',
                  value: fmtR(r?.totalR),
                  tone: r && r.trades > 0 ? signedClass(r.totalR) : undefined,
                  hint:
                    r && r.trades > 0
                      ? `最好 ${fmtR(r.bestR)} / 最差 ${fmtR(r.worstR)}`
                      : undefined,
                },
                {
                  label: 'R 回撤',
                  value: r ? `${r.maxDrawdownR.toFixed(2)}R` : '—',
                  tone: r && r.maxDrawdownR > 0 ? 'text-destructive-foreground' : undefined,
                  hint: '按累计 R 的峰值回落',
                },
              ],
            },
          ]}
        />
      </div>

        <div className="mt-4 grid gap-4 xl:grid-cols-[minmax(0,1.6fr)_minmax(280px,1fr)]">
          <Card className="overflow-hidden">
            <div className="flex items-baseline justify-between gap-4 border-b border-border px-5 py-4">
              <div>
                <div className="flex items-center gap-2.5">
                  <span className="text-[13px] font-semibold">
                    {mode === 'pnl' ? '累计盈亏曲线' : '累计 R 曲线'}
                  </span>
                  <div className="flex items-center gap-0.5 rounded-md border border-border p-0.5">
                    {(
                      [
                        ['pnl', '盈亏'],
                        ['r', 'R'],
                      ] as [CurveMode, string][]
                    ).map(([value, label]) => (
                      <Button
                        key={value}
                        onClick={() => setMode(value)}
                        size="xs"
                        variant={mode === value ? 'secondary' : 'ghost'}
                      >
                        {label}
                      </Button>
                    ))}
                  </div>
                </div>
                <div className="mt-1 text-[13px] text-muted-foreground">
                  {mode === 'pnl' ? '按平仓顺序累计' : '按初始风险折算，仅统计带止损的交易'}
                </div>
              </div>
              <div className="flex items-baseline gap-4 text-[13px] text-muted-foreground">
                <span>
                  最大回撤
                  <span className="num ml-1.5 font-mono text-foreground/80">
                    {mode === 'pnl'
                      ? viewSummary
                        ? fmtMoney(viewSummary.maxDrawdown)
                        : '—'
                      : `${(r?.maxDrawdownR ?? 0).toFixed(2)}R`}
                  </span>
                </span>
                <span
                  className={cn(
                    'num font-mono text-[13px] font-medium',
                    mode === 'pnl'
                      ? viewSummary
                        ? signedClass(viewSummary.netPnl)
                        : ''
                      : r
                        ? signedClass(r.totalR)
                        : '',
                  )}
                >
                  {mode === 'pnl'
                    ? viewSummary
                      ? fmtSigned(viewSummary.netPnl)
                      : ''
                    : fmtR(r?.totalR)}
                </span>
              </div>
            </div>

            <div className="px-5 pb-4 pt-4">
              {(mode === 'pnl' ? empty || emptyPnl : noR) ? (
                <div className="flex h-[260px] items-center justify-center px-8 text-center text-[13px] text-muted-foreground">
                  {loading
                    ? '读取中…'
                    : mode === 'pnl'
                      ? emptyPnl
                        ? '这个币种在这段时间没有已平仓交易'
                        : '这段时间还没有已平仓交易'
                      : '还没有可用的 R 数据：下单时带止损的交易会自动折算 R'}
                </div>
              ) : (
                <CurveChart
                  points={points}
                  mode={mode}
                  loading={loading}
                  serverOffset={serverOffset}
                />
              )}
            </div>
          </Card>

          <Card className="flex flex-col overflow-hidden">
            <div className="border-b border-border px-5 py-4 text-[13px] font-semibold">
              区间概览
              {mixed && (
                <span className="ml-2 text-[11px] font-normal text-muted-foreground">
                  金额按 {activeGroup?.currency ?? '未知币种'} 计
                </span>
              )}
            </div>
            <div className="flex-1 divide-y divide-border/70 px-5">
              <InfoRow label="交易笔数" value={summary ? String(summary.trades) : '—'} />
              <InfoRow
                label="毛利 / 毛损"
                value={
                  viewSummary
                    ? `${fmtMoney(viewSummary.grossProfit)} / ${fmtMoney(viewSummary.grossLoss)}`
                    : '—'
                }
              />
              <InfoRow
                label="平均持仓"
                value={summary ? fmtDuration(summary.avgDurationSec) : '—'}
              />
              <InfoRow
                label="平均盈利"
                value={viewSummary?.avgWin != null ? fmtSigned(viewSummary.avgWin) : '—'}
                tone={
                  viewSummary?.avgWin != null
                    ? signedClass(viewSummary.avgWin)
                    : undefined
                }
              />
              <InfoRow
                label="平均亏损"
                value={viewSummary?.avgLoss != null ? fmtSigned(viewSummary.avgLoss) : '—'}
                tone={
                  viewSummary?.avgLoss != null
                    ? signedClass(viewSummary.avgLoss)
                    : undefined
                }
              />
              <InfoRow
                label="最大回撤"
                value={viewSummary ? fmtMoney(viewSummary.maxDrawdown) : '—'}
                tone={
                  viewSummary && (viewSummary.maxDrawdown ?? 0) > 0
                    ? 'text-destructive-foreground'
                    : undefined
                }
              />
              <InfoRow
                label="R 覆盖"
                value={
                  summary
                    ? `${r?.trades ?? 0} / ${summary.trades} 笔 · ${fmtPct(r?.coverage)}`
                    : '—'
                }
                tone={r?.coverage != null && r.coverage < 50 ? 'text-warning-foreground' : undefined}
              />
              <InfoRow label="风险来源" value={sourceText} />
            </div>
          </Card>
        </div>

        <div className="mt-4 grid gap-4 lg:grid-cols-2">
          <TemplateCard data={stats?.template} loading={loading} />
          <ExecutionCrossCard data={stats?.execution} loading={loading} />
        </div>

        <div className="mt-4 grid gap-4 lg:grid-cols-2 xl:grid-cols-4">
          <BreakdownCard
            title="按品种"
            rows={stats?.bySymbol ?? []}
            loading={loading}
            onPick={(key) => drill({ symbol: key })}
          />
          <BreakdownCard title="按时段" rows={stats?.byHour ?? []} loading={loading} />
          <BreakdownCard
            title="按策略标签"
            rows={stats?.byTag ?? []}
            loading={loading}
            onPick={(key) => drill({ tag: key })}
          />
          <BreakdownCard title="按持仓时长" rows={stats?.byDuration ?? []} loading={loading} />
        </div>

      <p className="mt-4 text-[11px] text-muted-foreground">
        统计区间按平仓时间、以复盘时区的自然日计算；时段按平仓时间换算到同一时区后的整点归桶。
        未标记策略的交易归入「未标记」。R 用初始止损距离折算：
        优先取成交订单的止损，其次持仓期记录的止损，最后用下单意图里的止损；
        三者都没有的交易不计入 R 与模板执行统计。
      </p>
    </section>
  );
}

function CurveChart({
  points,
  mode,
  loading,
  serverOffset,
}: {
  points: { t: number; value: number }[];
  mode: CurveMode;
  loading: boolean;
  serverOffset: number;
}) {
  const W = 900;
  const H = 260;
  const PAD = 16;

  const geometry = useMemo(() => {
    if (points.length === 0) return null;
    const values = points.map((point) => point.value);
    const min = Math.min(0, ...values);
    const max = Math.max(0, ...values);
    const span = max - min || 1;
    const stepX = points.length > 1 ? (W - PAD * 2) / (points.length - 1) : 0;
    const y = (value: number) => PAD + (1 - (value - min) / span) * (H - PAD * 2);
    const line = points.map((point, index) => `${PAD + index * stepX},${y(point.value)}`).join(' ');
    const lastX = PAD + (points.length - 1) * stepX;
    const area = `${PAD},${y(0)} ${line} ${lastX},${y(0)}`;
    return {
      line,
      area,
      zeroY: y(0),
      first: points[0]?.t ?? 0,
      end: points[points.length - 1]?.t ?? 0,
      lastValue: values[values.length - 1],
      min,
      max,
    };
  }, [points]);

  const show = (value: number) => (mode === 'pnl' ? fmtSigned(value) : fmtR(value));

  if (!geometry) {
    return (
      <div className="flex h-[260px] items-center justify-center text-[13px] text-muted-foreground">
        {loading ? '读取中…' : '暂无曲线数据'}
      </div>
    );
  }

  const gain = geometry.lastValue >= 0;

  return (
    <div>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        preserveAspectRatio="none"
        className="h-[260px] w-full"
        role="img"
        aria-label={mode === 'pnl' ? '累计盈亏曲线' : '累计 R 曲线'}
      >
        {[0.25, 0.5, 0.75].map((t) => (
          <line
            key={t}
            x1={PAD}
            x2={W - PAD}
            y1={PAD + t * (H - PAD * 2)}
            y2={PAD + t * (H - PAD * 2)}
            stroke="var(--border)"
            strokeWidth="1"
            vectorEffect="non-scaling-stroke"
          />
        ))}
        <line
          x1={PAD}
          x2={W - PAD}
          y1={geometry.zeroY}
          y2={geometry.zeroY}
          stroke="var(--input)"
          strokeWidth="1"
          strokeDasharray="4 4"
          vectorEffect="non-scaling-stroke"
        />
        <polygon
          points={geometry.area}
          fill={gain ? 'color-mix(in srgb, var(--success) 12%, transparent)' : 'color-mix(in srgb, var(--destructive) 12%, transparent)'}
          opacity="0.7"
        />
        <polyline
          points={geometry.line}
          fill="none"
          stroke={gain ? 'var(--success-foreground)' : 'var(--destructive-foreground)'}
          strokeWidth="2"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      </svg>
      <div className="mt-2 flex items-center justify-between text-[11px] text-muted-foreground">
        <span className="font-mono" title="本机时区">
          {fmtLocalDay(geometry.first, serverOffset)}
        </span>
        <span className="font-mono">
          {mode === 'pnl' ? '最高' : '最好'} {show(geometry.max)} ·{' '}
          {mode === 'pnl' ? '最低' : '最差'} {show(geometry.min)}
        </span>
        <span className={cn('num font-mono font-medium', signedClass(geometry.lastValue))}>
          {show(geometry.lastValue)}
        </span>
        <span className="font-mono" title="本机时区">
          {fmtLocalDay(geometry.end, serverOffset)}
        </span>
      </div>
    </div>
  );
}

function TemplateCard({
  data,
  loading,
}: {
  data: JournalTemplateStats | undefined;
  loading: boolean;
}) {
  const planned = data?.planned ?? 0;

  return (
    <Card className="flex flex-col overflow-hidden">
      <div className="flex items-baseline justify-between gap-4 border-b border-border px-5 py-4">
        <div>
          <div className="text-[13px] font-semibold">模板执行</div>
          <div className="mt-1 text-[13px] text-muted-foreground">分批止盈计划实际走到了哪一步</div>
        </div>
        <span className="num font-mono text-[11px] text-muted-foreground">{planned} 笔计划</span>
      </div>
      {planned === 0 ? (
        <div className="flex flex-1 items-center justify-center px-6 py-10 text-center text-[13px] text-muted-foreground">
          {loading ? '读取中…' : '这个区间没有使用分批止盈模板的交易'}
        </div>
      ) : (
        <div className="flex-1 divide-y divide-border/70 px-5">
          <InfoRow label="到达 1R" value={`${data?.reached1R ?? 0} 笔`} />
          <InfoRow
            label="1R 后移保本"
            value={
              data?.breakevenRate != null
                ? `${data.breakeven} 笔 · ${fmtPct(data.breakevenRate)}`
                : `${data?.breakeven ?? 0} 笔`
            }
          />
          <InfoRow
            label="移保本后未亏"
            value={
              data?.heldRate != null
                ? `${data.held} 笔 · ${fmtPct(data.heldRate)}`
                : `${data?.held ?? 0} 笔`
            }
            tone={data?.heldRate != null && data.heldRate >= 50 ? 'text-success-foreground' : undefined}
          />
          <InfoRow
            label="计划交易平均 R"
            value={fmtR(data?.avgR)}
            tone={data?.avgR != null ? signedClass(data.avgR) : undefined}
          />
        </div>
      )}
      <p className="px-5 pb-4 pt-3 text-[11px] text-muted-foreground">
        来自下单时的分批止盈计划与模板执行事件；未带止损的交易不计入。
      </p>
    </Card>
  );
}

function ExecutionCrossCard({
  data,
  loading,
}: {
  data: JournalExecutionCross | undefined;
  loading: boolean;
}) {
  const matched = data?.matched ?? 0;

  return (
    <Card className="flex flex-col overflow-hidden">
      <div className="flex items-baseline justify-between gap-4 border-b border-border px-5 py-4">
        <div>
          <div className="text-[13px] font-semibold">执行成本</div>
          <div className="mt-1 text-[13px] text-muted-foreground">入场点差 / 滑点与输赢的对照</div>
        </div>
        <span className="num font-mono text-[11px] text-muted-foreground">{matched} 笔可对照</span>
      </div>
      {matched === 0 ? (
        <div className="flex flex-1 items-center justify-center px-6 py-10 text-center text-[13px] text-muted-foreground">
          {loading ? '读取中…' : '还没有可对照的入场执行记录'}
        </div>
      ) : (
        <div className="flex-1 divide-y divide-border/70 px-5">
          <InfoRow
            label={`盈利单 · ${data?.wins.trades ?? 0} 笔`}
            value={`滑点 ${fmtPoints(data?.wins.avgSlippage)} · 点差 ${fmtPoints(
              data?.wins.avgSpread,
            )}`}
          />
          <InfoRow
            label={`亏损单 · ${data?.losses.trades ?? 0} 笔`}
            value={`滑点 ${fmtPoints(data?.losses.avgSlippage)} · 点差 ${fmtPoints(
              data?.losses.avgSpread,
            )}`}
          />
          <InfoRow label="对照覆盖" value={`${matched} 笔入场记录`} />
        </div>
      )}
      <p className="px-5 pb-4 pt-3 text-[11px] text-muted-foreground">
        只统计有入场成交记录的市价单；样本较小时差异不足以说明问题。
      </p>
    </Card>
  );
}

function BreakdownCard({
  title,
  rows,
  loading,
  onPick,
}: {
  title: string;
  rows: JournalBreakdown[];
  loading: boolean;
  onPick?: (key: string) => void;
}) {
  const max = rows.reduce((value, row) => Math.max(value, Math.abs(row.pnl)), 0);

  return (
    <Card className="overflow-hidden">
      <div className="flex items-baseline justify-between border-b border-border px-5 py-3.5">
        <span className="text-[13px] font-semibold">{title}</span>
        <span className="num font-mono text-[11px] text-muted-foreground">
          {onPick ? '点击行看明细' : `${rows.length} 组`}
        </span>
      </div>
      <div className="p-2">
        {rows.length === 0 && (
          <div className="px-2 py-8 text-center text-[13px] text-muted-foreground">
            {loading ? '读取中…' : '暂无数据'}
          </div>
        )}
        {rows.map((row) => (
          <Button
            key={row.key}
            type="button"
            disabled={!onPick}
            onClick={onPick ? () => onPick(row.key) : undefined}
            title={onPick ? `在交易日志中查看 ${row.key}` : undefined}
            variant="ghost"
            className={cn(
              'relative block h-auto w-full justify-start rounded-lg px-2.5 py-2 text-left font-normal',
              onPick ? 'transition-colors hover:bg-accent/60' : 'cursor-default',
            )}
          >
            <div
              className={cn(
                'absolute inset-y-1 left-0 rounded-sm opacity-70',
                row.pnl >= 0 ? 'bg-success/10' : 'bg-destructive/10',
              )}
              style={{ width: max > 0 ? `${(Math.abs(row.pnl) / max) * 100}%` : '0%' }}
            />
            <div className="relative">
              <div className="flex items-center gap-2 text-[13px]">
                <span className="w-16 shrink-0 truncate font-medium text-foreground">
                  {row.key}
                </span>
                <span className="num w-12 shrink-0 text-right font-mono text-[11px] text-muted-foreground">
                  {row.trades} 笔
                </span>
                <span className="num w-10 shrink-0 text-right font-mono text-[11px] text-muted-foreground">
                  {row.winRate.toFixed(0)}%
                </span>
                <span
                  className={cn(
                    'num flex-1 text-right font-mono font-medium',
                    signedClass(row.pnl),
                  )}
                >
                  {fmtSigned(row.pnl)}
                </span>
              </div>
              <div className="mt-0.5 flex items-center gap-1.5 pl-[72px] text-[11px] text-muted-foreground">
                <span>每笔 {row.expectancy != null ? fmtSigned(row.expectancy) : '—'}</span>
                {row.avgR != null && <span>· 均 {fmtR(row.avgR)}</span>}
              </div>
            </div>
          </Button>
        ))}
      </div>
    </Card>
  );
}

function InfoRow({ label, value, tone }: { label: string; value: string; tone?: string }) {
  return (
    <div className="flex items-center justify-between py-3 text-[13px]">
      <span className="text-muted-foreground">{label}</span>
      <span className={cn('num font-mono font-medium text-foreground', tone)}>{value}</span>
    </div>
  );
}
