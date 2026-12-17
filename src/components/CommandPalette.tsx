import { useEffect, useMemo, useRef, useState } from 'react';
import { cn } from '@/lib/utils';
import { Search } from 'lucide-react';
import { gateway } from '../gateway/client';
import { settingsSnapshot } from '../lib/dataExport';
import { modKey } from '../lib/platform';
import { checkForUpdates } from '../lib/updater';
import { goReplayList, goReplaySession } from '../replay/route';
import { useReplay } from '../replay/store';
import { statsScopeArg, useApp, type Page } from '../store/useApp';
import { SETTINGS_NAV } from './SettingsPanel';
import { Dialog, DialogDescription, DialogPopup, DialogTitle } from './ui/dialog';
import { Kbd } from './ui/kbd';

/** 页面入口只列能落到具体页签的目的地，避免「记录 / 交易日志」这类重复项 */
const PALETTE_PAGES: { page: Page; label: string; section: string; keywords?: string }[] = [
  { page: 'overview', label: '概览', section: '工作台', keywords: 'overview 总览 首页' },
  { page: 'trade', label: '交易台', section: '工作台', keywords: 'trade 图表 下单' },
  { page: 'replay', label: '历史复盘', section: '复盘', keywords: 'replay 回放' },
  {
    page: 'journal',
    label: '交易日志',
    section: '记录',
    keywords: 'records journal 记录 交易列表',
  },
  { page: 'diary', label: '盈亏日历', section: '记录', keywords: 'calendar 日历' },
  { page: 'reports', label: '报表', section: '分析', keywords: 'insights reports 统计报表' },
  {
    page: 'trends',
    label: '绩效',
    section: '分析',
    keywords: 'review trends analysis 复盘 绩效趋势 深度分析',
  },
  { page: 'score', label: '过程评分', section: '分析', keywords: 'score 评分' },
  { page: 'strategy', label: '策略手册', section: '纪律', keywords: 'strategy 策略' },
  { page: 'routines', label: '例行清单', section: '纪律', keywords: 'routines 例行' },
  { page: 'missed', label: '错过机会', section: '纪律', keywords: 'missed 错过' },
  { page: 'audit', label: '审计日志', section: '系统', keywords: 'audit 审计' },
  { page: 'settings', label: '设置', section: '系统', keywords: 'settings 设置' },
];

interface Action {
  id: string;
  label: string;
  hint: string;
  keywords?: string;
  run: () => void | Promise<void>;
}

/** Ctrl/Cmd+K 命令面板：页面跳转、主题切换、导出与备份 */
export function CommandPalette() {
  const open = useApp((s) => s.paletteOpen);
  const setOpen = useApp((s) => s.setPaletteOpen);
  const health = useApp((s) => s.health);
  const setAccountAddOpen = useApp((s) => s.setAccountAddOpen);
  const requestAccountSwitch = useApp((s) => s.requestAccountSwitch);
  const setPage = useApp((s) => s.setPage);
  const setTheme = useApp((s) => s.setTheme);
  const openSettings = useApp((s) => s.openSettings);
  const exportDays = useApp((s) => s.exportDays);
  const statsScope = useApp((s) => s.statsScope);
  const sessions = useReplay((s) => s.sessions);
  const setCalendarOpen = useApp((s) => s.setCalendarOpen);
  const notify = useApp((s) => s.notify);

  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const actions = useMemo<Action[]>(() => {
    const items: Action[] = PALETTE_PAGES.map(({ page, label, section, keywords }) => ({
      id: `page-${page}`,
      label: `前往${label}`,
      hint: section,
      keywords,
      run: () => setPage(page),
    }));
    items.push(
      {
        id: 'theme',
        label: '切换主题（跟随系统 / 浅色 / 深色）',
        hint: '外观',
        run: () => {
          const current = useApp.getState().themeMode;
          const next =
            current === 'system'
              ? 'light'
              : current === 'light'
                ? 'dark'
                : 'system';
          setTheme(next);
        },
      },
      {
        id: 'calendar',
        label: '打开财经日历',
        hint: '交易台',
        run: () => {
          setPage('trade');
          setCalendarOpen(true);
        },
      },
      {
        id: 'export-journal',
        label: `导出交易日志 CSV（${exportDays === 0 ? '全部' : `${exportDays} 天`}）`,
        hint: '数据',
        keywords: 'export csv',
        run: async () => {
          const out = await gateway.call<{ name: string; rows: number }>(
            'data.export',
            { kind: 'journal', days: exportDays, ...statsScopeArg(statsScope) },
            30_000,
          );
          notify('success', `已导出 ${out.name}（${out.rows} 行）`);
        },
      },
      {
        id: 'replay-new',
        label: '新建复盘',
        hint: '回放',
        keywords: 'replay new',
        run: () => {
          goReplayList();
          setPage('replay');
        },
      },
      {
        id: 'replay-resume',
        label: '继续上次复盘',
        hint: '回放',
        keywords: 'replay resume',
        run: () => {
          const latest = [...sessions]
            .sort((a, b) => b.updatedAt - a.updatedAt)
            .find((item) => !['finished', 'archived', 'error'].includes(item.status));
          if (latest) goReplaySession(latest.id);
          else goReplayList();
          setPage('replay');
        },
      },
      {
        id: 'backup',
        label: '创建整库备份',
        hint: '数据',
        run: async () => {
          const out = await gateway.call<{ name: string }>(
            'data.backup.create',
            { settings: settingsSnapshot() },
            60_000,
          );
          notify('success', `备份已创建：${out.name}`);
        },
      },
      {
        id: 'update',
        label: '检查更新',
        hint: '版本',
        run: () => checkForUpdates(true),
      },
    );
    for (const section of SETTINGS_NAV) {
      items.push({
        id: `settings-${section.id}`,
        label: `设置：${section.label}`,
        hint: '设置',
        keywords: `settings ${section.id}`,
        run: () => openSettings(section.id),
      });
    }
    const accounts = health?.accounts ?? [];
    const activeAccountId = health?.activeAccountId ?? '';
    for (const account of accounts) {
      if (account.id === activeAccountId) continue;
      const suffix = account.login ? ` (${account.login})` : '';
      items.push({
        id: `account-switch-${account.id}`,
        label: `切换到账户：${account.label}${suffix}`,
        hint: '账户',
        keywords: `account switch 切换账户 ${account.label} ${account.login ?? ''}`,
        run: () => requestAccountSwitch(account.id),
      });
    }
    items.push({
      id: 'account-add',
      label: '添加 MT5 账户',
      hint: '账户',
      keywords: 'account add 新增账户',
      run: () => setAccountAddOpen(true),
    });
    return items;
  }, [
    exportDays,
    health,
    notify,
    openSettings,
    requestAccountSwitch,
    sessions,
    setAccountAddOpen,
    setCalendarOpen,
    setPage,
    setTheme,
  ]);

  const items = useMemo(() => {
    const text = query.trim().toLowerCase();
    if (!text) return actions;
    return actions.filter((action) =>
      `${action.label} ${action.hint} ${action.keywords ?? ''}`.toLowerCase().includes(text),
    );
  }, [actions, query]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setSelected(0);
    const timer = window.setTimeout(() => inputRef.current?.focus(), 20);
    return () => window.clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    setSelected(0);
  }, [query]);

  if (!open) return null;

  const run = (action: Action) => {
    setOpen(false);
    try {
      Promise.resolve(action.run()).catch((error: unknown) =>
        notify('error', (error as Error).message),
      );
    } catch (error) {
      notify('error', (error as Error).message);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) setOpen(false);
      }}
    >
      <DialogPopup
        data-modal
        showCloseButton={false}
        className="material-surface mt-[10vh] w-[560px] max-w-full gap-0 self-start overflow-hidden rounded-xl border border-border/60 bg-[var(--surface-material)]! p-0 shadow-[0_24px_64px_rgb(0_0_0/18%)]"
      >
        <DialogTitle className="sr-only">命令面板</DialogTitle>
        <DialogDescription className="sr-only">
          搜索并执行页面跳转、数据导出与设置命令
        </DialogDescription>

        <div className="flex h-12 items-center gap-2.5 border-b border-border px-4">
          <Search size={16} strokeWidth={1.5} className="shrink-0 text-muted-foreground" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                setOpen(false);
              } else if (event.key === 'ArrowDown') {
                event.preventDefault();
                setSelected((index) => Math.min(items.length - 1, index + 1));
              } else if (event.key === 'ArrowUp') {
                event.preventDefault();
                setSelected((index) => Math.max(0, index - 1));
              } else if (event.key === 'Enter') {
                event.preventDefault();
                const action = items[selected];
                if (action) run(action);
              }
            }}
            placeholder="跳转页面、导出数据、打开日历…"
            className="h-full flex-1 bg-transparent text-[14px] text-foreground outline-none placeholder:text-muted-foreground"
          />
          <Kbd className="shrink-0">Esc</Kbd>
        </div>

        <div className="max-h-[360px] overflow-auto p-2">
          {items.length === 0 && (
            <div className="px-3 py-8 text-center text-[13px] text-muted-foreground">
              没有匹配的命令
            </div>
          )}
          {items.map((action, index) => (
            <button
              key={action.id}
              onMouseEnter={() => setSelected(index)}
              onClick={() => run(action)}
              className={cn(
                'flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left transition-colors',
                index === selected ? 'bg-primary text-primary-foreground' : 'hover:bg-accent/60',
              )}
            >
              <span
                className={cn(
                  'min-w-0 flex-1 truncate text-[13px]',
                  index === selected ? 'text-primary-foreground' : 'text-foreground',
                )}
              >
                {action.label}
              </span>
              <span
                className={cn(
                  'shrink-0 text-[11px]',
                  index === selected ? 'text-primary-foreground/75' : 'text-muted-foreground',
                )}
              >
                {action.hint}
              </span>
            </button>
          ))}
        </div>

        <div className="flex items-center justify-end gap-3 border-t border-border px-4 py-2 text-[11px] text-muted-foreground">
          <span>↑↓ 选择</span>
          <span>Enter 执行</span>
          <span>{modKey('K')} 开关</span>
        </div>
      </DialogPopup>
    </Dialog>
  );
}
