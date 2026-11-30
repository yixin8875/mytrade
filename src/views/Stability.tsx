import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Download, RefreshCw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { gateway } from '../gateway/client';
import { useApp } from '../store/useApp';
import type { StabilitySummary } from '../gateway/types';

const RANGES = [7, 14, 30] as const;

function fmtClock(ts: number): string {
  if (!ts) return '—';
  return new Date(ts * 1000).toLocaleTimeString('zh-CN', { hour12: false });
}

function fmtDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '0 秒';
  if (sec < 60) return `${Math.round(sec)} 秒`;
  if (sec < 3600) return `${Math.floor(sec / 60)} 分 ${Math.round(sec % 60)} 秒`;
  return `${Math.floor(sec / 3600)} 时 ${Math.round((sec % 3600) / 60)} 分`;
}

function fmtUptime(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '刚刚启动';
  return fmtDuration(sec);
}

function fmtMs(ms: number, hasData: boolean): string {
  if (!hasData) return '—';
  return ms > 0 ? `${ms} ms` : '<1 ms';
}

function Metric({
  label,
  value,
  tone,
}: {
  label: string;
  value: string | number;
  tone?: 'warn' | 'bad';
}) {
  const toneClass =
    tone === 'bad' ? 'text-destructive' : tone === 'warn' ? 'text-amber-500' : 'text-foreground';
  return (
    <div className="flex flex-col gap-0.5">
      <span className="text-[11px] text-muted-foreground">{label}</span>
      <span className={`num font-mono text-[15px] ${toneClass}`}>{value}</span>
    </div>
  );
}

function CardTitle({ children }: { children: ReactNode }) {
  return <span className="text-[12px] font-semibold text-foreground/80">{children}</span>;
}

/** 设置 → 诊断分区：本机稳定性观测（只读，不上传） */
export function StabilityPanel() {
  const conn = useApp((s) => s.conn);
  const notify = useApp((s) => s.notify);

  const [days, setDays] = useState<number>(7);
  const [data, setData] = useState<StabilitySummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (range: number) => {
    setLoading(true);
    try {
      const result = await gateway.call<StabilitySummary>('system.stability', { days: range });
      setData(result);
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (conn !== 'open') return;
    void load(days);
  }, [conn, days, load]);

  const exportJson = () => {
    if (!data) return;
    const stamp = new Date(data.generatedAt * 1000)
      .toISOString()
      .slice(0, 10)
      .replace(/-/g, '');
    const blob = new Blob([JSON.stringify(data, null, 2)], {
      type: 'application/json;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `tally-stability-${stamp}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    notify('success', '稳定性数据已导出');
  };

  const process = data?.process;
  const connection = data?.connection;
  const commands = data?.commands;
  const hasCommands = (commands?.total ?? 0) > 0;
  const reconcile = data?.reconcile;
  const plans = data?.plans;
  const risk = data?.risk;

  return (
    <section className="mt-2">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-[14px] font-medium">稳定性观测</h2>
          <p className="mt-1 text-[12px] text-muted-foreground">
            本机 SQLite 记录，保留 90 天；按本机时区归日，只观测不自动处理。轮询类只读命令成功时不逐条入库，只保留错误与慢调用。
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center rounded-lg border border-border p-0.5">
            {RANGES.map((range) => (
              <button
                key={range}
                type="button"
                onClick={() => setDays(range)}
                className={`rounded-md px-2.5 py-1 text-[11px] transition-colors ${
                  range === days
                    ? 'bg-accent text-foreground'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {range} 天
              </button>
            ))}
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void load(days)}
            disabled={loading || conn !== 'open'}
          >
            <RefreshCw size={14} strokeWidth={1.5} />
            刷新
          </Button>
          <Button variant="outline" size="sm" onClick={exportJson} disabled={!data}>
            <Download size={14} strokeWidth={1.5} />
            导出 JSON
          </Button>
        </div>
      </div>

      {error && (
        <div className="mt-4 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-[12px] text-destructive-foreground">
          读取稳定性数据失败：{error}
        </div>
      )}

      {!data && !loading && !error && (
        <Card className="mt-4 px-5 py-10 text-center text-[12px] text-muted-foreground/60">
          连接网关后显示稳定性数据
        </Card>
      )}

      {data && (
        <>
          <div className="mt-4 grid gap-3 sm:grid-cols-2">
            <Card className="p-4">
              <div className="flex items-center justify-between">
                <CardTitle>进程</CardTitle>
                <span className="num font-mono text-[11px] text-muted-foreground">
                  v{process?.version || '—'}
                </span>
              </div>
              <div className="mt-3 grid grid-cols-2 gap-3">
                <Metric label="已运行" value={fmtUptime(process?.uptimeSec ?? 0)} />
                <Metric label="启动次数" value={process?.starts ?? 0} />
                <Metric
                  label="应用内重启"
                  value={process?.restartsDuringSession ?? 0}
                  tone={(process?.restartsDuringSession ?? 0) > 0 ? 'warn' : undefined}
                />
                <Metric label="启动于" value={fmtClock(process?.startedAt ?? 0)} />
              </div>
            </Card>

            <Card className="p-4">
              <div className="flex items-center justify-between">
                <CardTitle>连接</CardTitle>
                <span
                  className={`rounded-md border px-1.5 py-0.5 text-[11px] ${
                    connection?.connected
                      ? 'border-emerald-500/30 text-emerald-500'
                      : 'border-border text-muted-foreground'
                  }`}
                >
                  {connection?.connected === null
                    ? '未知'
                    : connection?.connected
                      ? '已连接'
                      : '已断开'}
                </span>
              </div>
              <div className="mt-3 grid grid-cols-2 gap-3">
                <Metric label="连接次数" value={connection?.connects ?? 0} />
                <Metric
                  label="断开次数"
                  value={connection?.disconnects ?? 0}
                  tone={(connection?.disconnects ?? 0) > 0 ? 'warn' : undefined}
                />
                <Metric label="累计断线" value={fmtDuration(connection?.disconnectSec ?? 0)} />
                <Metric
                  label="连接失败"
                  value={connection?.connectFailed ?? 0}
                  tone={(connection?.connectFailed ?? 0) > 0 ? 'warn' : undefined}
                />
              </div>
            </Card>

            <Card className="p-4">
              <CardTitle>命令</CardTitle>
              <div className="mt-3 grid grid-cols-2 gap-3">
                <Metric label="总数" value={commands?.total ?? 0} />
                <Metric
                  label="错误"
                  value={commands?.errors ?? 0}
                  tone={(commands?.errors ?? 0) > 0 ? 'warn' : undefined}
                />
                <Metric
                  label="超时 / 结果未知"
                  value={`${commands?.timeouts ?? 0} / ${commands?.unknown ?? 0}`}
                  tone={(commands?.timeouts ?? 0) + (commands?.unknown ?? 0) > 0 ? 'bad' : undefined}
                />
                <Metric
                  label="慢命令"
                  value={commands?.slow ?? 0}
                  tone={(commands?.slow ?? 0) > 0 ? 'warn' : undefined}
                />
              </div>
              <div className="mt-3 grid grid-cols-3 gap-3 border-t border-border/60 pt-3">
                <Metric label="p50" value={fmtMs(commands?.p50Ms ?? 0, hasCommands)} />
                <Metric label="p95" value={fmtMs(commands?.p95Ms ?? 0, hasCommands)} />
                <Metric label="最大" value={fmtMs(commands?.maxMs ?? 0, hasCommands)} />
              </div>
            </Card>

            <Card className="p-4">
              <CardTitle>对账 / 计划 / 风控</CardTitle>
              <div className="mt-3 grid grid-cols-2 gap-3">
                <Metric label="对账次数" value={reconcile?.runs ?? 0} />
                <Metric
                  label="未找到"
                  value={reconcile?.notFound ?? 0}
                  tone={(reconcile?.notFound ?? 0) > 0 ? 'warn' : undefined}
                />
                <Metric
                  label="命令未生效"
                  value={reconcile?.notApplied ?? 0}
                  tone={(reconcile?.notApplied ?? 0) > 0 ? 'warn' : undefined}
                />
                <Metric
                  label="计划步骤失败"
                  value={plans?.stepFailures ?? 0}
                  tone={(plans?.stepFailures ?? 0) > 0 ? 'warn' : undefined}
                />
                <Metric
                  label="意图恢复 / 过期"
                  value={`${plans?.intentsRecovered ?? 0} / ${plans?.intentsDropped ?? 0}`}
                />
                <Metric
                  label="风控不可用"
                  value={risk?.unavailable ?? 0}
                  tone={(risk?.unavailable ?? 0) > 0 ? 'bad' : undefined}
                />
              </div>
              <div className="mt-3 border-t border-border/60 pt-3">
                <div className="flex items-baseline justify-between text-[11px] text-muted-foreground">
                  <span>风控拦截</span>
                  <span className="num font-mono text-foreground">{risk?.blocked ?? 0}</span>
                </div>
                {(risk?.topReasons.length ?? 0) > 0 && (
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {risk?.topReasons.map((item) => (
                      <span
                        key={item.reason}
                        className="rounded-md border border-border bg-sidebar px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
                      >
                        {item.reason} × {item.count}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </Card>
          </div>

          <Card className="mt-4 overflow-hidden">
            <div className="flex items-baseline justify-between border-b border-border px-5 py-3.5">
              <span className="text-[13px] font-semibold">按日</span>
              <span className="num font-mono text-[11px] text-muted-foreground/60">
                本机时区 · {data.days} 天
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-[11px]">
                <thead>
                  <tr className="border-b border-border/70 text-muted-foreground">
                    <th className="px-4 py-2 font-normal">日期</th>
                    <th className="px-2 py-2 text-right font-normal">启动/重启</th>
                    <th className="px-2 py-2 text-right font-normal">连接/断开</th>
                    <th className="px-2 py-2 text-right font-normal">断线时长</th>
                    <th className="px-2 py-2 text-right font-normal">命令</th>
                    <th className="px-2 py-2 text-right font-normal">错误/超时</th>
                    <th className="px-2 py-2 text-right font-normal">p95</th>
                    <th className="px-4 py-2 text-right font-normal">风控拦截</th>
                  </tr>
                </thead>
                <tbody className="font-mono">
                  {data.byDay.map((row) => {
                    const alerts = row.errors + row.timeouts + row.unknown;
                    return (
                      <tr key={row.day} className="border-b border-border/40 last:border-b-0">
                        <td className="px-4 py-2 text-muted-foreground">{row.day.slice(5)}</td>
                        <td className="num px-2 py-2 text-right">
                          {row.starts}
                          {row.restarts > 0 && (
                            <span className="ml-1 text-amber-500">/{row.restarts}</span>
                          )}
                        </td>
                        <td className="num px-2 py-2 text-right">
                          {row.connects}/{row.disconnects}
                        </td>
                        <td className="num px-2 py-2 text-right">
                          {row.disconnectSec > 0 ? fmtDuration(row.disconnectSec) : '—'}
                        </td>
                        <td className="num px-2 py-2 text-right">{row.commands}</td>
                        <td
                          className={`num px-2 py-2 text-right ${
                            alerts > 0 ? 'text-amber-500' : 'text-muted-foreground'
                          }`}
                        >
                          {row.errors}/{row.timeouts + row.unknown}
                        </td>
                        <td className="num px-2 py-2 text-right">
                          {row.commands > 0 ? fmtMs(row.p95Ms, true) : '—'}
                        </td>
                        <td className="num px-4 py-2 text-right">
                          {row.riskBlocked > 0 ? row.riskBlocked : '—'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </Card>

          <Card className="mt-4 overflow-hidden">
            <div className="flex items-baseline justify-between border-b border-border px-5 py-3.5">
              <span className="text-[13px] font-semibold">近期告警</span>
              <span className="num font-mono text-[11px] text-muted-foreground/60">
                {data.recent.length} 条
              </span>
            </div>
            {data.recent.length === 0 ? (
              <div className="px-5 py-10 text-center text-[12px] text-muted-foreground/60">
                这段时间没有 warn / error 事件
              </div>
            ) : (
              <div>
                {data.recent.map((event, index) => (
                  <details
                    key={`${event.ts}-${index}`}
                    className="group border-b border-border/70 last:border-b-0"
                  >
                    <summary className="flex cursor-pointer list-none items-center gap-2.5 px-5 py-2.5 text-[12px] hover:bg-accent/60">
                      <span className="num w-[76px] shrink-0 font-mono text-[11px] text-muted-foreground">
                        {fmtClock(event.ts)}
                      </span>
                      <span
                        className={`shrink-0 rounded-md border px-1.5 py-0.5 font-mono text-[11px] ${
                          event.severity === 'error'
                            ? 'border-destructive/40 text-destructive'
                            : 'border-amber-500/40 text-amber-500'
                        }`}
                      >
                        {event.kind}
                      </span>
                      <span className="truncate font-mono text-[11px] text-muted-foreground/60">
                        {event.method ? `${event.method} · ` : ''}
                        {JSON.stringify(event.detail)}
                      </span>
                    </summary>
                    <pre className="max-h-72 overflow-auto border-t border-border/60 bg-sidebar/60 px-5 py-3 font-mono text-[11px] leading-relaxed text-foreground/80">
                      {JSON.stringify(event.detail, null, 2)}
                    </pre>
                  </details>
                ))}
              </div>
            )}
          </Card>
        </>
      )}

      {loading && !data && (
        <p className="mt-4 text-[11px] text-muted-foreground/60">正在读取稳定性数据…</p>
      )}
    </section>
  );
}
