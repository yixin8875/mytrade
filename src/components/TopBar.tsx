import { useState } from 'react';
import { clsx } from 'clsx';
import {
  CalendarDays,
  Check,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Settings as SettingsIcon,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { gateway } from '../gateway/client';
import { useApp } from '../store/useApp';
import { fmtMoney, fmtServerDay, fmtSigned } from '../lib/format';
import { modKey } from '../lib/platform';
import { AccountSwitcher } from './AccountSwitcher';
import { LayoutPickerButton } from './LayoutPicker';
import { SymbolTabs } from './SymbolTabs';
import { Button } from './ui/button';
import { Kbd } from './ui/kbd';
import { Popover, PopoverPopup, PopoverTrigger } from './ui/popover';
import type { RiskStatus, TradeMode } from '../gateway/types';

/** 亏损额度使用比例 → 状态点与文字色（绿 → 琥珀 → 红） */
function riskTone(risk: RiskStatus): { dot: string; text: string } {
  if (risk.halted) return { dot: 'bg-destructive', text: 'text-destructive-foreground' };
  if (risk.dailyLossLimit > 0) {
    const used = risk.dailyLoss / risk.dailyLossLimit;
    if (used >= 0.8) return { dot: 'bg-destructive', text: 'text-destructive-foreground' };
    if (used >= 0.5) return { dot: 'bg-warning', text: 'text-warning-foreground' };
  }
  // 冷却 / 次数用尽不算危险，用琥珀色提示即可
  if (!risk.canTrade) return { dot: 'bg-warning', text: 'text-warning-foreground' };
  if (risk.sizeCutActive || risk.sizeCutPending) {
    return { dot: 'bg-warning', text: 'text-warning-foreground' };
  }
  return { dot: 'bg-success', text: 'text-foreground' };
}

function riskHint(risk: RiskStatus): string {
  const parts = [
    `起始余额 ${fmtMoney(risk.dayStartBalance)}`,
    risk.dailyLossLimit > 0
      ? `今日亏损 ${fmtMoney(risk.dailyLoss)} / 上限 ${fmtMoney(risk.dailyLossLimit)}`
      : '未设置当日亏损上限',
    `今日开仓 ${risk.tradesToday}${risk.maxTrades ? ` / ${risk.maxTrades}` : ''}`,
    `连亏 ${risk.consecutiveLosses}${risk.maxConsecutiveLosses ? ` / ${risk.maxConsecutiveLosses}` : ''}`,
  ];
  if (risk.halted) parts.push(`已停机：${risk.haltReason}`);
  else if (risk.blockReason) parts.push(risk.blockReason);
  if (risk.sizeCutActive) {
    parts.push(
      `亏损降档中：单笔上限 ×${risk.sizeCutFactor ?? 1}，至 ${fmtServerDay(risk.sizeCutUntil)} 恢复`,
    );
  } else if (risk.sizeCutPending) {
    parts.push(
      `已触发大额亏损：${fmtServerDay(risk.sizeCutStart)} 起仓位降档 ×${risk.sizeCutFactor ?? 1}`,
    );
  }
  return parts.join('\n');
}

export function TopBar() {
  const conn = useApp((s) => s.conn);
  const health = useApp((s) => s.health);
  const account = useApp((s) => s.account);
  const symbol = useApp((s) => s.symbol);
  const symbols = useApp((s) => s.symbols);
  const riskStatus = useApp((s) => s.riskStatus);
  const calendarOpen = useApp((s) => s.calendarOpen);
  const setCalendarOpen = useApp((s) => s.setCalendarOpen);
  const aiOpen = useApp((s) => s.aiOpen);
  const setAiOpen = useApp((s) => s.setAiOpen);
  const compactRail = useApp((s) => s.compactRail);
  const setCompactRail = useApp((s) => s.setCompactRail);
  const setRailPinned = useApp((s) => s.setRailPinned);
  const setPaletteOpen = useApp((s) => s.setPaletteOpen);
  const openSettings = useApp((s) => s.openSettings);
  const settingsSection = useApp((s) => s.settingsSection);
  const notify = useApp((s) => s.notify);
  const [confirmKill, setConfirmKill] = useState(false);
  const [confirmLive, setConfirmLive] = useState(false);
  const [busy, setBusy] = useState<'mode' | 'kill' | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);

  const online = conn === 'open';
  const terminal = online && !!health?.connected;
  const realAccount = account?.accountType === 'real';
  const mode = health?.tradeMode ?? (realAccount ? 'readonly' : 'demo');
  const allowLive = health?.config?.allow_live ?? false;
  // 模拟账户自动可交易；实盘账户需在顶部确认后才进入实盘
  const modeLocked = realAccount && !allowLive;
  const info = symbols.find((item) => item.name === symbol);

  const toggleMode = async () => {
    if (!realAccount) return;
    if (!terminal) {
      notify('error', 'MT5 终端未连接');
      return;
    }
    if (modeLocked) {
      notify('error', '实盘账户：请先在「设置 → 交易与风控」打开实盘开关');
      return;
    }
    if (health?.terminal && !health.terminal.tradeAllowed) {
      notify('error', '请在 MT5 工具栏打开 Algo Trading（自动交易）');
      return;
    }
    const next: TradeMode = mode === 'live' ? 'readonly' : 'live';
    if (next === 'live' && !confirmLive) {
      setConfirmLive(true);
      window.setTimeout(() => setConfirmLive(false), 4000);
      return;
    }
    setConfirmLive(false);
    setBusy('mode');
    try {
      await gateway.call('system.setTradeMode', { mode: next });
      notify('success', next === 'live' ? '已开启实盘交易' : '已关闭实盘交易');
    } catch (error) {
      notify('error', (error as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const halted = !!riskStatus?.halted;

  const killSwitch = async () => {
    if (!terminal) {
      notify('error', 'MT5 终端未连接');
      return;
    }
    if (halted) {
      setBusy('kill');
      try {
        await gateway.call('system.resume', {});
        notify('success', '已恢复交易');
      } catch (error) {
        notify('error', (error as Error).message);
      } finally {
        setBusy(null);
      }
      return;
    }
    if (!confirmKill) {
      setConfirmKill(true);
      window.setTimeout(() => setConfirmKill(false), 4000);
      return;
    }
    setConfirmKill(false);
    setBusy('kill');
    try {
      const res = await gateway.call<{
        closed?: { error?: string }[];
        cancelled?: { error?: string }[];
      }>('system.halt', {
        closeAll: true,
        reason: '手动急停',
      });
      const closed = res?.closed ?? [];
      const cancelled = res?.cancelled ?? [];
      const closedOk = closed.filter((item) => !item.error).length;
      const cancelledOk = cancelled.filter((item) => !item.error).length;
      const failed = closed.length + cancelled.length - closedOk - cancelledOk;
      notify(
        failed ? 'error' : 'success',
        failed
          ? `已停机，平 ${closedOk} 个、撤 ${cancelledOk} 个挂单，${failed} 个失败`
          : `已停机，平 ${closedOk} 个、撤 ${cancelledOk} 个挂单`,
      );
    } catch (error) {
      notify('error', (error as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const tone = riskStatus ? riskTone(riskStatus) : null;
  const riskPct =
    riskStatus && riskStatus.dailyLossLimit > 0
      ? Math.min(100, (riskStatus.dailyLoss / riskStatus.dailyLossLimit) * 100)
      : null;
  const connLabel = terminal ? '已连接' : online ? '等待终端' : '未连接';
  const connTone = terminal ? 'bg-success' : online ? 'bg-warning' : 'bg-destructive';

  // 侧栏在 240px 与 56px 之间切换；交易台的浮动导航收起后再展开完整侧栏
  const toggleSidebar = () => {
    if (compactRail) {
      setRailPinned(false);
      setCompactRail(false);
    } else {
      setCompactRail(true);
    }
  };

  return (
    <header className="material-toolbar relative z-30 flex h-[52px] shrink-0 items-center gap-3 border-b border-border px-3">
      {/* Leading：侧栏开合 + 当前视图 */}
      <div className="flex w-[210px] shrink-0 items-center gap-2">
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={toggleSidebar}
          title={compactRail ? '展开侧栏' : '收起侧栏'}
          aria-label={compactRail ? '展开侧栏' : '收起侧栏'}
        >
          {compactRail ? (
            <PanelLeftOpen size={16} strokeWidth={1.5} />
          ) : (
            <PanelLeftClose size={16} strokeWidth={1.5} />
          )}
        </Button>
        <div className="min-w-0 leading-tight">
          <div className="truncate text-card-title font-semibold">交易台</div>
          <div className="truncate text-[11px] text-muted-foreground">
            {symbol ? `${symbol}${info?.description ? ` · ${info.description}` : ''}` : '选择品种'}
          </div>
        </div>
      </div>

      {/* Center：品种切换 + 图表布局 */}
      <div className="flex min-w-0 flex-1 items-center justify-center gap-2">
        <div className="flex min-w-0 max-w-[560px] flex-1 items-center">
          <SymbolTabs />
        </div>
        <LayoutPickerButton />
      </div>

      {/* Trailing：账户、风险、搜索、更多、急停、交易模式 */}
      <div className="flex shrink-0 items-center justify-end gap-2">
        <AccountSwitcher />

        {riskStatus && tone && (
          <div
            title={riskHint(riskStatus)}
            className="hidden shrink-0 items-center gap-2 border-l border-border pl-3 xl:flex"
          >
            <span className={clsx('h-1.5 w-1.5 rounded-full', tone.dot)} />
            <div className="leading-tight">
              <div className={clsx('figure text-[12px]', tone.text)}>
                今日 {fmtSigned(riskStatus.dayPnl)}
              </div>
              <div className="text-[10px] text-muted-foreground">
                {halted
                  ? '已停机'
                  : riskPct != null
                    ? `风险 ${riskPct.toFixed(0)}%`
                    : riskStatus.blockReason || `开仓 ${riskStatus.tradesToday}`}
              </div>
            </div>
          </div>
        )}

        <Button
          variant="ghost"
          size="sm"
          onClick={() => setPaletteOpen(true)}
          title={`搜索命令（${modKey('K')}）`}
          aria-label="搜索命令"
          className="gap-1.5 px-2"
        >
          <Search size={14} strokeWidth={1.5} />
          <Kbd className="hidden lg:inline-flex">{modKey('K')}</Kbd>
        </Button>

        <Popover open={moreOpen} onOpenChange={setMoreOpen}>
          <PopoverTrigger
            render={<Button variant="ghost" size="icon-sm" />}
            title="交易台工具"
            aria-label="交易台工具"
          >
            <SlidersHorizontal size={16} strokeWidth={1.5} />
          </PopoverTrigger>
          <PopoverPopup
            align="end"
            sideOffset={8}
            className="material-surface w-[280px] border-border/60 bg-[var(--surface-material)]! p-0 shadow-[0_16px_40px_rgb(0_0_0/14%)]"
          >
            <div className="border-b border-border px-3 py-2.5">
              <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                <span>账户</span>
                <span className="flex items-center gap-1.5">
                  <span className={clsx('h-1.5 w-1.5 rounded-full', connTone)} />
                  {connLabel}
                </span>
              </div>
              <div className="mt-1 flex items-baseline justify-between gap-2">
                <span className="min-w-0 truncate text-[13px] font-medium">
                  {account?.name || account?.company || 'MT5'}
                  {account?.login ? (
                    <span className="ml-1 text-[11px] text-muted-foreground">{account.login}</span>
                  ) : null}
                </span>
                <span className="figure shrink-0 text-[13px]">{fmtMoney(account?.balance)}</span>
              </div>
            </div>
            <div className="p-1.5">
              <button
                type="button"
                aria-pressed={calendarOpen}
                onClick={() => {
                  setCalendarOpen(!calendarOpen);
                  setMoreOpen(false);
                }}
                className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-[13px] text-foreground outline-none transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              >
                <CalendarDays size={15} strokeWidth={1.5} className="text-muted-foreground" />
                <span className="flex-1">财经日历</span>
                {calendarOpen && <Check size={13} strokeWidth={2} className="text-brand" />}
              </button>
              <button
                type="button"
                aria-pressed={aiOpen}
                onClick={() => {
                  setAiOpen(!aiOpen);
                  setMoreOpen(false);
                }}
                className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-[13px] text-foreground outline-none transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              >
                <Sparkles size={15} strokeWidth={1.5} className="text-muted-foreground" />
                <span className="flex-1">AI 盘面</span>
                {aiOpen && <Check size={13} strokeWidth={2} className="text-brand" />}
              </button>
              <div className="my-1 border-t border-border" />
              <button
                type="button"
                onClick={() => {
                  openSettings(settingsSection);
                  setMoreOpen(false);
                }}
                className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-[13px] text-foreground outline-none transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              >
                <SettingsIcon size={15} strokeWidth={1.5} className="text-muted-foreground" />
                <span className="flex-1">设置…</span>
                <Kbd>{modKey(',')}</Kbd>
              </button>
            </div>
          </PopoverPopup>
        </Popover>

        <Button
          variant={confirmKill ? 'destructive' : 'outline'}
          size="sm"
          onClick={() => void killSwitch()}
          disabled={!terminal || busy === 'kill'}
          title={
            halted
              ? `已停机：${riskStatus?.haltReason || '手动停机'}，点击恢复`
              : '一键平掉全部仓位并禁止再开仓'
          }
          className={cn(
            'shrink-0 px-2.5 text-[13px]',
            halted && 'border-warning/40 bg-warning/10 text-warning-foreground hover:bg-warning/15',
            (!terminal || busy === 'kill') &&
              'cursor-not-allowed border-border bg-muted text-muted-foreground hover:bg-muted hover:text-muted-foreground',
          )}
        >
          {busy === 'kill' ? '处理中…' : halted ? '恢复交易' : confirmKill ? '确认平仓？' : '急停'}
        </Button>

        {realAccount ? (
          <Button
            variant={confirmLive ? 'destructive' : 'ghost'}
            size="sm"
            onClick={() => void toggleMode()}
            disabled={!terminal || modeLocked || busy === 'mode'}
            title={
              modeLocked
                ? '实盘账户：请先在「设置 → 交易与风控」打开实盘开关'
                : mode === 'live'
                  ? '实盘交易中（真实资金），点击关闭'
                  : confirmLive
                    ? '再次点击确认开启实盘交易'
                    : '开启实盘交易（真实资金，需确认）'
            }
            className={cn(
              'shrink-0 gap-1.5 px-2.5 text-[13px]',
              confirmLive
                ? 'border-destructive-solid bg-destructive-solid font-medium text-white hover:bg-destructive-solid-hover'
                : 'text-muted-foreground hover:text-foreground',
              (!terminal || modeLocked || busy === 'mode') &&
                'cursor-not-allowed border-border bg-muted text-muted-foreground hover:bg-muted hover:text-muted-foreground',
            )}
          >
            {!confirmLive && (
              <span
                aria-hidden="true"
                className={cn(
                  'size-1.5 shrink-0 rounded-full',
                  mode === 'live' ? 'bg-destructive' : 'bg-muted-foreground/60',
                )}
              />
            )}
            {busy === 'mode'
              ? '切换中…'
              : confirmLive
                ? '确认实盘？'
                : mode === 'live'
                  ? '实盘交易'
                  : modeLocked
                    ? '实盘未开启'
                    : '开启实盘'}
          </Button>
        ) : (
          <span
            className="flex shrink-0 items-center gap-1.5 px-2.5 text-[13px] text-muted-foreground"
            title="模拟账户可直接交易"
          >
            <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-success" />
            模拟交易
          </span>
        )}
      </div>
    </header>
  );
}
