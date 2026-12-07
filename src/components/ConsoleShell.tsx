import type { ReactNode } from 'react';
import {
  BarChart3,
  Bell,
  BookOpen,
  ChartCandlestick,
  ClipboardCheck,
  Eye,
  EyeOff,
  History,
  LayoutDashboard,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  RefreshCw,
  Search,
  Settings as SettingsIcon,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { modKey } from '../lib/platform';
import { checkForUpdates, isUpdateUiAvailable } from '../lib/updater';
import { fmtMoney } from '../lib/format';
import { goReplayList, routeSessionId, useReplayRoute } from '../replay/route';
import { sessionProgress, useReplaySession } from '../replay/store';
import { Tape } from '../replay/Tape';
import { useApp, type Page } from '../store/useApp';
import { Badge } from './ui/badge';
import { Button } from './ui/button';
import { Kbd } from './ui/kbd';
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from './ui/menu';
import { Tooltip, TooltipPopup, TooltipTrigger } from './ui/tooltip';

type NavItem = { page: Page; label: string; icon: typeof LayoutDashboard };

const NAV: { label: string; items: NavItem[] }[] = [
  {
    label: '工作台',
    items: [
      { page: 'overview', label: '概览', icon: LayoutDashboard },
      { page: 'trade', label: '交易台', icon: ChartCandlestick },
    ],
  },
  {
    label: '复盘',
    items: [{ page: 'replay', label: '历史复盘', icon: History }],
  },
  {
    label: '记录',
    items: [{ page: 'records', label: '交易日志', icon: BookOpen }],
  },
  {
    label: '分析',
    items: [{ page: 'insights', label: '分析', icon: BarChart3 }],
  },
  {
    label: '纪律',
    items: [{ page: 'discipline', label: '纪律', icon: ClipboardCheck }],
  },
];

const RAIL_ITEMS: NavItem[] = NAV.flatMap((group) => group.items);

/** 与启动页同一支标记：五根高低不同的蜡烛，不做渐变和阴影 */
function Mark() {
  return (
    <span className="flex h-[18px] items-end gap-[3px]" aria-hidden="true">
      <span className="h-[7px] w-[3px] rounded-[1px] bg-muted-foreground" />
      <span className="h-[12px] w-[3px] rounded-[1px] bg-success-foreground" />
      <span className="h-[9px] w-[3px] rounded-[1px] bg-muted-foreground" />
      <span className="h-[15px] w-[3px] rounded-[1px] bg-destructive-foreground" />
      <span className="h-[12px] w-[3px] rounded-[1px] bg-success-foreground" />
    </span>
  );
}

/** 左侧中心服务台：所有页面从这里进入，交易台保留自己的顶栏 */
export function ConsoleShell({ children }: { children: ReactNode }) {
  const page = useApp((s) => s.page);
  const setPage = useApp((s) => s.setPage);
  const openSettings = useApp((s) => s.openSettings);
  const settingsSection = useApp((s) => s.settingsSection);
  const conn = useApp((s) => s.conn);
  const health = useApp((s) => s.health);
  const account = useApp((s) => s.account);
  const positions = useApp((s) => s.positions);
  const orders = useApp((s) => s.orders);
  const risk = useApp((s) => s.riskStatus);
  const latency = useApp((s) => s.latency);
  const setPaletteOpen = useApp((s) => s.setPaletteOpen);
  const privacy = useApp((s) => s.privacy);
  const setPrivacy = useApp((s) => s.setPrivacy);
  const railPinned = useApp((s) => s.railPinned);
  const setRailPinned = useApp((s) => s.setRailPinned);
  const compactRail = useApp((s) => s.compactRail);
  const windowActive = useApp((s) => s.windowActive);
  const notices = useApp((s) => s.notices);
  const noticesOpen = useApp((s) => s.noticesOpen);
  const setNoticesOpen = useApp((s) => s.setNoticesOpen);
  const replayRoute = useReplayRoute();
  const replaySession = useReplaySession(routeSessionId(replayRoute));

  const mode = health?.tradeMode ?? 'readonly';
  const modeLabel = mode === 'readonly' ? '只读' : mode === 'demo' ? '模拟' : '实盘';
  const marginLevel =
    account?.marginLevel != null && Number.isFinite(account.marginLevel)
      ? `${account.marginLevel.toFixed(1)}%`
      : '—';
  const modeTone =
    mode === 'live' ? 'bg-destructive' : mode === 'demo' ? 'bg-success' : 'bg-muted-foreground';
  const online = conn === 'open';
  const terminal = online && !!health?.connected;
  const unreadNotices = notices.filter((item) => !item.read).length;
  const updateAvailable = isUpdateUiAvailable();
  // 折叠状态是全局偏好：关掉后交易台也用完整侧栏，不再按页面自动变形
  const compactTrade = page === 'trade' && compactRail;
  const connLabel = terminal ? '网关与终端已连接' : online ? '等待 MT5 终端' : '网关未连接';
  const connTone = terminal ? 'bg-success' : online ? 'bg-warning' : 'bg-destructive';

  const go = (target: Page) => {
    // 复盘页有自己的子路由，点导航回列表
    if (target === 'replay') goReplayList();
    setPage(target);
  };

  /**
   * 侧栏和 rail 共用的「更多」菜单。
   * 通知、隐私、设置、检查更新都收在这里，避免把关键操作压到窗口/侧栏底部。
   */
  const renderMoreMenu = (
    side: 'bottom' | 'right' = 'bottom',
    align: 'start' | 'end' = 'end',
  ) => (
    <Menu>
      <MenuTrigger
        title="更多"
        aria-label="更多"
        render={<Button variant="ghost" size="icon-sm" className="relative" />}
      >
        <MoreHorizontal size={16} strokeWidth={1.5} />
        {unreadNotices > 0 && (
          <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-brand" />
        )}
      </MenuTrigger>
      <MenuPopup side={side} align={align} sideOffset={6} className="w-56">
        <MenuItem onClick={() => setNoticesOpen(!noticesOpen)}>
          <Bell size={15} strokeWidth={1.5} />
          <span className="flex-1">通知中心</span>
          {unreadNotices > 0 && (
            <span className="num text-[11px] font-medium text-brand">
              {unreadNotices > 99 ? '99+' : unreadNotices}
            </span>
          )}
        </MenuItem>
        <MenuItem onClick={() => setPrivacy(!privacy)}>
          {privacy ? (
            <EyeOff size={15} strokeWidth={1.5} />
          ) : (
            <Eye size={15} strokeWidth={1.5} />
          )}
          <span className="flex-1">隐私模式</span>
          <span className="text-[11px] text-muted-foreground">{privacy ? '开' : '关'}</span>
        </MenuItem>
        <MenuSeparator />
        <MenuItem onClick={() => openSettings(settingsSection)}>
          <SettingsIcon size={15} strokeWidth={1.5} />
          <span className="flex-1">设置…</span>
          <Kbd className="ml-auto">{modKey(',')}</Kbd>
        </MenuItem>
        {updateAvailable && (
          <MenuItem onClick={() => void checkForUpdates(true)}>
            <RefreshCw size={15} strokeWidth={1.5} />
            <span className="flex-1">检查更新</span>
          </MenuItem>
        )}
        {compactTrade && (
          <>
            <MenuSeparator />
            <MenuItem onClick={() => setRailPinned(!railPinned)}>
              {railPinned ? (
                <PanelLeftClose size={15} strokeWidth={1.5} />
              ) : (
                <PanelLeftOpen size={15} strokeWidth={1.5} />
              )}
              <span className="flex-1">{railPinned ? '收起导航' : '展开导航'}</span>
            </MenuItem>
          </>
        )}
      </MenuPopup>
    </Menu>
  );

  /** 240px 完整导航；交易台钉住时作为浮层复用同一份内容 */
  const sidebar = (
    <aside className="material-sidebar flex h-full w-[240px] shrink-0 flex-col border-r border-sidebar-border">
      <div className="flex h-16 items-center gap-3 px-4">
        <Mark />
        <div className="min-w-0 flex-1">
          <div className="text-[15px] font-semibold leading-none">Tally</div>
          <div className="mt-1 text-[11px] leading-none text-muted-foreground">MT5 交易终端</div>
        </div>
        <div className="flex items-center gap-1">
          {compactTrade && (
            <Button
              variant="ghost"
              size="icon-sm"
              onClick={() => setRailPinned(false)}
              title="收起导航"
              aria-label="收起导航"
            >
              <PanelLeftClose strokeWidth={1.5} />
            </Button>
          )}
          {renderMoreMenu('bottom', 'end')}
        </div>
      </div>

      <div className="px-3 pb-3">
        <Button
          variant="outline"
          size="sm"
          onClick={() => setPaletteOpen(true)}
          title={`搜索命令（${modKey('K')}）`}
          className="w-full justify-start gap-2 px-2.5 font-normal text-muted-foreground"
        >
          <Search strokeWidth={1.5} />
          <span className="flex-1 text-left">搜索命令</span>
          <Kbd>{modKey('K')}</Kbd>
        </Button>
      </div>

      <div className="border-y border-sidebar-border px-4 py-3">
        {page === 'replay' ? (
          <>
            <div className="flex items-center justify-between text-[11px] text-muted-foreground">
              <span>复盘 · 模拟账户</span>
              <span className="flex items-center gap-1.5">
                <span className="h-1.5 w-1.5 rounded-full bg-warning" />
                不连实盘
              </span>
            </div>
            {replaySession ? (
              <>
                <div className="mt-1 truncate text-[13px] leading-tight">{replaySession.name}</div>
                <div className="mt-1.5 flex items-baseline justify-between gap-2">
                  <span className="figure text-[19px] font-medium leading-none">
                    {fmtMoney(replaySession.equity)}
                  </span>
                  <span className="num text-[11px] text-muted-foreground">
                    {Math.round(sessionProgress(replaySession) * 100)}%
                  </span>
                </div>
                <Tape
                  session={replaySession}
                  height={16}
                  count={64}
                  className="mt-1.5 h-4 w-full"
                />
              </>
            ) : (
              <div className="mt-1 text-[11px] text-muted-foreground">未选择复盘会话</div>
            )}
            <div className="mt-1.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
              <span className="h-1.5 w-1.5 rounded-full bg-warning" />
              复盘模式 · 不连接实盘
            </div>
          </>
        ) : (
          <>
            <div className="flex items-center justify-between text-[11px] text-muted-foreground">
              <span>余额</span>
              <span className="flex items-center gap-1.5">
                <span className={cn('h-1.5 w-1.5 rounded-full', modeTone)} />
                {modeLabel}
              </span>
            </div>
            <div className="figure mt-1 text-[20px] font-medium leading-none">
              {fmtMoney(account?.balance)}
            </div>
            <div className="mt-2 flex items-center justify-between text-[11px] text-muted-foreground">
              <span>净值</span>
              <span className="figure text-foreground/80">{fmtMoney(account?.equity)}</span>
            </div>
            <div className="mt-1 flex items-center justify-between text-[11px] text-muted-foreground">
              <span>可用</span>
              <span className="figure text-foreground/80">{fmtMoney(account?.freeMargin)}</span>
            </div>
            <div className="mt-1 flex items-center justify-between text-[11px] text-muted-foreground">
              <span>保证金比例</span>
              <span className="figure text-foreground/80">{marginLevel}</span>
            </div>
            <div className="mt-1.5 flex items-center gap-1.5 text-[11px] text-muted-foreground">
              <span className={cn('h-1.5 w-1.5 rounded-full', connTone)} />
              {connLabel}
            </div>
          </>
        )}
      </div>

      <nav className="mt-5 px-3">
        {NAV.map((group, groupIndex) => (
          <div key={group.label} className={groupIndex > 0 ? 'mt-6' : undefined}>
            <div className="px-2.5 pb-2 text-[11px] font-medium text-muted-foreground">
              {group.label}
            </div>
            <div className="space-y-0.5">
              {group.items.map((item) => {
                const Icon = item.icon;
                const active = page === item.page;
                const badge =
                  item.page === 'trade'
                    ? positions.length
                    : item.page === 'overview'
                      ? orders.length
                      : undefined;
                return (
                  <Button
                    key={item.page}
                    variant="ghost"
                    onClick={() => go(item.page)}
                    aria-label={
                      badge
                        ? `${item.label}，${badge} 个${item.page === 'trade' ? '持仓' : '挂单'}`
                        : undefined
                    }
                    aria-current={active ? 'page' : undefined}
                    className={cn(
                      'h-8.5 w-full justify-start gap-2.5 px-2.5 text-left text-[13px] font-normal',
                      active &&
                        (windowActive
                          ? 'bg-primary font-medium text-primary-foreground hover:bg-primary/90 hover:text-primary-foreground data-pressed:bg-primary/90'
                          : 'bg-foreground/10 font-medium text-foreground hover:bg-foreground/15 data-pressed:bg-foreground/15'),
                    )}
                  >
                    <Icon
                      size={16}
                      strokeWidth={1.5}
                      className={cn(
                        'shrink-0',
                        active
                          ? windowActive
                            ? 'text-primary-foreground'
                            : 'text-foreground'
                          : 'text-muted-foreground',
                      )}
                    />
                    <span className="flex-1">{item.label}</span>
                    {badge ? (
                      <span
                        className={cn(
                          'num text-[11px]',
                          active
                            ? windowActive
                              ? 'text-primary-foreground/75'
                              : 'text-foreground/70'
                            : 'text-muted-foreground',
                        )}
                      >
                        {badge}
                      </span>
                    ) : null}
                    {item.page === 'trade' && risk?.halted ? (
                      <span className="h-1.5 w-1.5 rounded-full bg-destructive" title="已停机" />
                    ) : null}
                  </Button>
                );
              })}
            </div>
          </div>
        ))}
      </nav>

      <div className="mt-auto px-3 pb-3">
        <div className="space-y-1.5 border-t border-sidebar-border px-2.5 pt-3 text-[11px] text-muted-foreground">
          <div className="flex items-center justify-between">
            <span>延迟</span>
            <span className="num font-mono">{latency != null ? `${latency}ms` : '—'}</span>
          </div>
          <div className="flex items-center justify-between">
            <span>版本</span>
            <span className="num font-mono">v{health?.version ?? '—'}</span>
          </div>
        </div>
      </div>
    </aside>
  );

  /** 交易台的 56px 图标栏：把图表宽度让出来，钉住后浮出完整导航 */
  const rail = (
    <aside className="material-sidebar relative z-30 flex w-14 shrink-0 flex-col items-center border-r border-sidebar-border">
      <div className="flex h-11 w-full items-center justify-center">
        <Mark />
      </div>
      <div className="flex w-full justify-center pb-1">{renderMoreMenu('right', 'start')}</div>
      <div className="flex w-full flex-col items-center gap-1 px-1.5">
        {RAIL_ITEMS.map((item) => {
          const Icon = item.icon;
          const active = page === item.page;
          const badge =
            item.page === 'trade' ? positions.length : item.page === 'overview' ? orders.length : 0;
          return (
            <Tooltip key={item.page}>
              <TooltipTrigger
                render={
                  <Button
                    variant={active ? (windowActive ? 'default' : 'secondary') : 'ghost'}
                    size="icon"
                    onClick={() => go(item.page)}
                    aria-label={item.label}
                    aria-current={active ? 'page' : undefined}
                    className="relative"
                  />
                }
              >
                <Icon size={17} strokeWidth={1.5} />
                {badge > 0 && (
                  <Badge
                    size="sm"
                    variant={active ? 'outline' : 'default'}
                    className="absolute -right-1 -top-1 h-4 min-w-4 rounded-full px-1 font-mono text-[11px] leading-none"
                  >
                    {badge > 99 ? '99' : badge}
                  </Badge>
                )}
                {item.page === 'trade' && risk?.halted ? (
                  <span className="absolute bottom-1 right-1 h-1.5 w-1.5 rounded-full bg-destructive" />
                ) : null}
              </TooltipTrigger>
              <TooltipPopup side="right">{item.label}</TooltipPopup>
            </Tooltip>
          );
        })}
      </div>

      <div className="mt-auto flex w-full flex-col items-center gap-1 px-1.5 pb-2">
        <span
          className={cn(
            'h-1.5 w-1.5 rounded-full',
            terminal ? 'bg-success' : online ? 'bg-warning' : 'bg-destructive',
          )}
          title={terminal ? '网关与终端已连接' : online ? '等待 MT5 终端' : '网关未连接'}
        />
      </div>
    </aside>
  );

  // 交易台和其它页共用同一套骨架，只换导航样式。
  // 之前分两个 return：交易台分支多了一个浮层节点，children 容器的下标
  // 在交易台是 2、其它页是 1，React 按位置复用不了节点，切页会把整个
  // 交易台（含图表 widget）卸载重建，图上指标也就没了。
  // 现在浮层收进固定占位里，children 容器始终是同一个位置的同一个节点。
  return (
    <div className="relative flex h-full min-h-0 bg-background text-foreground">
      {page === 'settings' ? null : compactTrade ? rail : sidebar}
      {/* 固定占位：导航浮层开合不改变 children 容器的下标 */}
      <div className="contents">
        {compactTrade && railPinned && (
          <>
            <button
              className="absolute inset-0 z-30 cursor-default bg-black/20"
              onClick={() => setRailPinned(false)}
              aria-label="收起导航"
              tabIndex={-1}
            />
            <div className="absolute inset-y-0 left-14 z-40 shadow-lg">{sidebar}</div>
          </>
        )}
      </div>
      <div className="flex min-w-0 flex-1 flex-col">{children}</div>
    </div>
  );
}
