import { useEffect, useRef, useState, type ReactNode } from 'react';
import { clsx } from 'clsx';
import { cn } from '@/lib/utils';
import { modKey } from '../lib/platform';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card as CossCard,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from '@/components/ui/dialog';
import { Field, FieldDescription, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Kbd } from '@/components/ui/kbd';
import { SegmentedControl, SegmentedControlItem } from '@/components/ui/segmented-control';
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import {
  ArchiveRestore,
  Bell,
  Braces,
  Bug,
  ChartCandlestick,
  Check,
  Database,
  Download,
  FileClock,
  FolderOpen,
  Info,
  KeyRound,
  ListChecks,
  Palette,
  Pencil,
  RefreshCw,
  Save,
  ShieldCheck,
  Sparkles,
  Target,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import { gateway } from '../gateway/client';
import { resolutionLabel, SUPPORTED_RESOLUTIONS } from '../chart/tv/resolutions';
import { downloadDiagnostics } from '../lib/diagnostics';
import {
  statsScopeArg,
  THEMES,
  useApp,
  type SettingsSection,
  type Theme,
  type ThemeMode,
} from '../store/useApp';
import { fmtNum, templateRiskLabel, templateStepsSummary } from '../lib/template';
import { fmtServerDay } from '../lib/format';
import { AccountManager } from './AccountManager';
import { AlertChannelsCard } from './AlertChannelsCard';
import { TemplateEditor } from './TemplateEditor';
import { LayoutGallery, SyncToggles } from './LayoutPicker';
import { AuditPanel } from '../views/Audit';
import { StabilityPanel } from '../views/Stability';
import {
  applyUiSnapshot,
  isDesktopApp,
  restoreBackup,
  revealPath,
  settingsSnapshot,
} from '../lib/dataExport';
import type {
  AiGeneration,
  AiKind,
  AiModel,
  AiModelList,
  AiProfile,
  AiPromptSettings,
  AiStatus,
  AiTask,
  AiTestResult,
  BackupInfo,
  DailyLossMode,
  DataPaths,
  DisciplineMode,
  ExportResult,
  GatewayConfig,
  GatewayHealth,
  Playbook,
  RiskLimits,
  TradeMode,
} from '../gateway/types';
import {
  ACCENT_PRESETS,
  DEFAULT_ACCENT,
  accentForTheme,
  normalizeHex,
} from '../lib/accent';
import {
  deletePineScript,
  readPineScripts,
  savePineScript,
  type PineScriptRecord,
} from '../lib/pineScripts';
import { checkForUpdates, isUpdateUiAvailable } from '../lib/updater';

const NAV = [
  { id: 'appearance', label: '外观', hint: '主题与界面', icon: Palette, group: '界面' },
  { id: 'chart', label: '图表', hint: '布局与周期', icon: ChartCandlestick, group: '界面' },
  { id: 'template', label: '交易模板', hint: '风险、止盈与分批', icon: Target, group: '交易' },
  { id: 'risk', label: '交易与风控', hint: '手数与风险上限', icon: ShieldCheck, group: '交易' },
  { id: 'discipline', label: '开仓纪律', hint: '下单前的清单门禁', icon: ListChecks, group: '交易' },
  { id: 'accounts', label: 'MT5 账户', hint: '自动登录与切换', icon: Users, group: '账户与通知' },
  { id: 'alerts', label: '告警', hint: '声音与通知', icon: Bell, group: '账户与通知' },
  { id: 'data', label: '数据与备份', hint: '导出、备份与恢复', icon: Database, group: '数据' },
  { id: 'diagnostics', label: '诊断', hint: '连接、审计、更新与本机数据', icon: FileClock, group: '数据' },
  { id: 'pine', label: 'Pine 脚本', hint: '实验：本地执行', icon: Braces, group: '实验与系统' },
  { id: 'ai', label: 'AI 复盘', hint: '自带 Key，默认关闭', icon: Sparkles, group: '实验与系统' },
] as const;

/** 设置分区清单：命令面板直接复用，新增分区不必两处各写一遍 */
export const SETTINGS_NAV = NAV;

const FRAMES: [string, string][] = SUPPORTED_RESOLUTIONS.map((value) => [
  value,
  resolutionLabel(value),
]);

type RiskNumericKey =
  | 'max_lot'
  | 'max_risk_pct'
  | 'size_cut_factor'
  | 'size_cut_days'
  | 'max_positions'
  | 'daily_loss_pct'
  | 'daily_loss_amount'
  | 'daily_flatten_pct'
  | 'max_trades_per_day'
  | 'max_consecutive_losses'
  | 'cooldown_minutes'
  | 'ignore_loss_under'
  | 'max_spread_points';

type RiskKey = RiskNumericKey | 'daily_loss_mode';

type RiskForm = Record<RiskNumericKey, number> & { daily_loss_mode: DailyLossMode };

const DAILY_LOSS_MODE_OPTIONS: { value: DailyLossMode; label: string }[] = [
  { value: 'percent', label: '账户百分比' },
  { value: 'amount', label: '固定金额' },
];

function riskModeLabel(mode: DailyLossMode | undefined): string {
  return mode === 'amount' ? '固定金额' : '账户百分比';
}

function visibleRiskField(key: RiskNumericKey, mode: DailyLossMode): boolean {
  if (key === 'daily_loss_pct') return mode === 'percent';
  if (key === 'daily_loss_amount') return mode === 'amount';
  return true;
}

const RISK_FIELDS: {
  key: RiskNumericKey;
  label: string;
  hint: string;
  step: number;
  min: number;
  max: number;
  suffix?: string;
}[] = [
  {
    key: 'max_lot',
    label: '单笔最大手数',
    hint: '自动手数会被截断到这个值，手动超过会被网关拒绝',
    step: 0.01,
    min: 0.01,
    max: 1000,
    suffix: '手',
  },
  {
    key: 'max_risk_pct',
    label: '单笔最大风险',
    hint: '按止损距离计算的本单风险占净值比例',
    step: 0.1,
    min: 0.01,
    max: 100,
    suffix: '%',
  },
  {
    key: 'size_cut_factor',
    label: '亏损降档系数',
    hint: '大亏后单笔手数与单笔风险上限乘以该系数；1 = 关闭',
    step: 0.05,
    min: 0.1,
    max: 1,
    suffix: '倍',
  },
  {
    key: 'size_cut_days',
    label: '亏损降档天数',
    hint: '触发日亏上限或熔断后，从下一服务器日起连续降档的天数；0 = 关闭',
    step: 1,
    min: 0,
    max: 30,
    suffix: '天',
  },
  {
    key: 'max_positions',
    label: '最大持仓数',
    hint: '达到后拒绝开新仓',
    step: 1,
    min: 1,
    max: 100,
    suffix: '个',
  },
  {
    key: 'daily_loss_pct',
    label: '当日亏损上限（百分比）',
    hint: '已实现 + 浮动亏损达到日初余额的该百分比后禁止开新仓；0 = 不限制',
    step: 0.1,
    min: 0,
    max: 100,
    suffix: '%',
  },
  {
    key: 'daily_loss_amount',
    label: '当日亏损上限（固定金额）',
    hint: '已实现 + 浮动亏损达到该金额（账户货币）后禁止开新仓；0 = 不限制',
    step: 1,
    min: 0,
    max: 1_000_000_000,
    suffix: '账户货币',
  },
  {
    key: 'daily_flatten_pct',
    label: '熔断全平比例',
    hint: '当日亏损达到上限的该百分比时自动全平并停机到次日，0 = 关闭自动全平',
    step: 1,
    min: 0,
    max: 100,
    suffix: '%',
  },
  {
    key: 'max_trades_per_day',
    label: '当日最多开仓',
    hint: '0 = 不限制',
    step: 1,
    min: 0,
    max: 10_000,
    suffix: '次',
  },
  {
    key: 'max_consecutive_losses',
    label: '连亏冷却次数',
    hint: '连续亏损达到该次数后进入冷却，0 = 不启用',
    step: 1,
    min: 0,
    max: 1_000,
    suffix: '次',
  },
  {
    key: 'cooldown_minutes',
    label: '冷却时长',
    hint: '触发连亏后禁止开仓的分钟数',
    step: 1,
    min: 0,
    max: 10_080,
    suffix: '分钟',
  },
  {
    key: 'ignore_loss_under',
    label: '小额亏损豁免',
    hint: '单笔亏损小于该金额（账户货币）不计入连亏，也不清零；0 = 关闭',
    step: 0.5,
    min: 0,
    max: 10_000,
  },
  {
    key: 'max_spread_points',
    label: '最大点差',
    hint: '超过后拒绝下单，0 = 不限制',
    step: 1,
    min: 0,
    max: 1_000_000,
    suffix: '点',
  },
];

function pickRisk(config: RiskLimits): RiskForm {
  return {
    max_lot: config.max_lot,
    max_risk_pct: config.max_risk_pct,
    size_cut_factor: config.size_cut_factor ?? 0.5,
    size_cut_days: config.size_cut_days ?? 3,
    max_positions: config.max_positions,
    daily_loss_mode: config.daily_loss_mode === 'amount' ? 'amount' : 'percent',
    daily_loss_pct: config.daily_loss_pct,
    daily_loss_amount: config.daily_loss_amount ?? 0,
    daily_flatten_pct: config.daily_flatten_pct,
    max_trades_per_day: config.max_trades_per_day,
    max_consecutive_losses: config.max_consecutive_losses,
    cooldown_minutes: config.cooldown_minutes,
    ignore_loss_under: config.ignore_loss_under,
    max_spread_points: config.max_spread_points,
  };
}

function validateRisk(form: RiskForm): string | null {
  if (form.daily_loss_mode !== 'percent' && form.daily_loss_mode !== 'amount') {
    return '当日亏损上限方式不正确';
  }
  for (const field of RISK_FIELDS) {
    if (!visibleRiskField(field.key, form.daily_loss_mode)) continue;
    const value = Number(form[field.key]);
    if (!Number.isFinite(value)) return `${field.label}必须是数字`;
    if (
      field.key === 'max_positions' ||
      field.key === 'size_cut_days' ||
      field.key === 'max_trades_per_day' ||
      field.key === 'max_consecutive_losses' ||
      field.key === 'cooldown_minutes' ||
      field.key === 'max_spread_points'
    ) {
      if (!Number.isInteger(value)) return `${field.label}必须是整数`;
    }
    if (value < field.min || value > field.max) {
      return `${field.label}必须在 ${field.min} 到 ${field.max} 之间`;
    }
  }
  return null;
}

/** 设置页：独立偏好窗口，⌘, 打开，左侧分区、右侧表单 */
export function SettingsPanel() {
  const setPage = useApp((s) => s.setPage);
  const section = useApp((s) => s.settingsSection);
  const setSection = useApp((s) => s.setSettingsSection);
  const settingsReturn = useApp((s) => s.settingsReturn);
  const windowActive = useApp((s) => s.windowActive);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    rootRef.current?.focus();
  }, []);

  const active = NAV.find((item) => item.id === section) ?? NAV[0];

  return (
    <div
      data-page="settings"
      className="console-scope flex h-full min-h-0 bg-background p-4 text-foreground"
    >
      <div
        ref={rootRef}
        tabIndex={-1}
        role="region"
        aria-labelledby="settings-title"
        className="mx-auto flex h-full w-full max-w-[1120px] flex-col overflow-hidden rounded-xl border border-border bg-card shadow-[0_18px_50px_rgb(0_0_0/12%)] outline-none"
      >
        <header className="material-toolbar flex h-[52px] shrink-0 items-center gap-3 border-b border-border px-4">
          <div className="min-w-0 flex-1">
            <div id="settings-title" className="text-card-title font-semibold leading-none">
              设置
            </div>
            <div className="mt-1 text-[11px] leading-none text-muted-foreground">Tally · MT5</div>
          </div>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setPage(settingsReturn ?? 'overview')}
            className="gap-1.5 text-[13px]"
          >
            <X size={14} strokeWidth={1.5} />
            返回
          </Button>
        </header>

        <div className="flex min-h-0 flex-1">
          <aside className="flex w-[220px] shrink-0 flex-col overflow-y-auto border-r border-border bg-background px-3 py-4">
            <nav className="space-y-0.5">
              {NAV.map((item, index) => {
                const Icon = item.icon;
                const showGroup = index === 0 || NAV[index - 1].group !== item.group;
                return (
                  <div key={item.id}>
                    {showGroup && (
                      <div className="px-2.5 pb-1.5 pt-3 text-[11px] font-medium text-muted-foreground">
                        {item.group}
                      </div>
                    )}
                    <button
                      onClick={() => setSection(item.id)}
                      aria-current={section === item.id ? 'page' : undefined}
                      className={clsx(
                        'flex h-[34px] w-full items-center gap-2.5 rounded-lg px-2.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
                        section === item.id
                          ? windowActive
                            ? 'bg-primary font-medium text-primary-foreground hover:bg-primary/90'
                            : 'bg-foreground/10 font-medium text-foreground hover:bg-foreground/15'
                          : 'text-muted-foreground hover:bg-accent hover:text-foreground',
                      )}
                    >
                      <Icon size={16} strokeWidth={1.5} className="shrink-0" />
                      <span className="flex-1 truncate text-[13px]">{item.label}</span>
                      {section === item.id && (
                        <span
                          className={clsx(
                            'h-1.5 w-1.5 rounded-full',
                            windowActive ? 'bg-primary-foreground/70' : 'bg-foreground/40',
                          )}
                        />
                      )}
                    </button>
                  </div>
                );
              })}
            </nav>

            <div className="mt-auto px-2.5 pt-6 text-[11px] leading-relaxed text-muted-foreground">
              设置保存在本机，不会上传。
            </div>
          </aside>

          <main className="min-w-0 flex-1 overflow-auto">
            <div className="mx-auto max-w-[820px] px-8 py-7">
              <header className="mb-6">
                <h1 className="text-title font-semibold tracking-[-0.01em] text-foreground">
                  {active.label}
                </h1>
                <p className="mt-1.5 text-[13px] text-muted-foreground">{active.hint}</p>
              </header>

              {section === 'appearance' && <AppearanceSection />}
              {section === 'chart' && <ChartSection />}
              {section === 'pine' && <PineSection />}
              {section === 'template' && <TemplateSection />}
              {section === 'risk' && <RiskSection />}
              {section === 'discipline' && <DisciplineSection />}
              {section === 'accounts' && <AccountManager />}
              {section === 'alerts' && <AlertsSection />}
              {section === 'data' && <DataSection />}
              {section === 'diagnostics' && (
                <>
                  <AboutSection />
                  <UpdatesSection />
                  <StabilityPanel />
                  <AuditPanel />
                </>
              )}
              {section === 'ai' && <AiSection />}
            </div>
          </main>
        </div>
      </div>
    </div>
  );
}

const EXPORTS = [
  { kind: 'journal', label: '交易日志 CSV', hint: '已平仓交易、初始风险与 R' },
  { kind: 'executions', label: '执行质量 CSV', hint: '点差、滑点、延迟与拒单' },
  { kind: 'audit', label: '审计日志 JSONL', hint: '下单、风控、模板执行事件' },
  { kind: 'settings', label: '设置 JSON', hint: '风控参数、模板与界面偏好' },
  { kind: 'replay', label: '复盘会话 JSON', hint: '回放训练记录、图表与画线' },
] as const;

type ExportKind = (typeof EXPORTS)[number]['kind'];

function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function fmtWhen(ts: number): string {
  return new Date(ts * 1000).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function DataSection() {
  const notify = useApp((s) => s.notify);
  const days = useApp((s) => s.exportDays);
  const setDays = useApp((s) => s.setExportDays);
  const statsScope = useApp((s) => s.statsScope);
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<ExportResult | null>(null);
  const [backups, setBackups] = useState<BackupInfo[]>([]);
  const [paths, setPaths] = useState<DataPaths | null>(null);
  const [confirmRestore, setConfirmRestore] = useState<string | null>(null);
  const [confirmUiRestore, setConfirmUiRestore] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const desktop = isDesktopApp();

  const exportDiagnostics = async () => {
    setBusy('diagnostics');
    try {
      await downloadDiagnostics(gateway);
      notify('success', '诊断包已导出');
    } catch (error) {
      notify('error', error instanceof Error ? error.message : '导出诊断失败');
    } finally {
      setBusy(null);
    }
  };

  const refreshBackups = () =>
    gateway
      .call<BackupInfo[]>('data.backup.list')
      .then(setBackups)
      .catch(() => {
        /* 网关不可用时保留旧列表 */
      });

  useEffect(() => {
    let alive = true;
    gateway
      .call<BackupInfo[]>('data.backup.list')
      .then((list) => {
        if (alive) setBackups(list);
      })
      .catch(() => {});
    gateway
      .call<DataPaths>('data.info')
      .then((info) => {
        if (alive) setPaths(info);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const exportData = async (kind: ExportKind) => {
    setBusy(kind);
    try {
      const out = await gateway.call<ExportResult>(
        'data.export',
        {
          kind,
          days,
          settings: kind === 'settings' ? settingsSnapshot() : undefined,
          ...(kind === 'journal' || kind === 'executions'
            ? statsScopeArg(statsScope)
            : {}),
        },
        30_000,
      );
      setResult(out);
      notify('success', `已导出 ${out.name}（${out.rows} 行）`);
    } catch (error) {
      notify('error', (error as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const createBackup = async () => {
    setBusy('backup');
    try {
      const out = await gateway.call<BackupInfo>(
        'data.backup.create',
        { settings: settingsSnapshot() },
        60_000,
      );
      notify('success', `备份已创建：${out.name}（${fmtBytes(out.bytes)}）`);
      await refreshBackups();
    } catch (error) {
      notify('error', (error as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const restore = async (name: string) => {
    if (confirmRestore !== name) {
      setConfirmRestore(name);
      window.setTimeout(() => setConfirmRestore(null), 5000);
      return;
    }
    setConfirmRestore(null);
    setRestoring(true);
    try {
      const message = await restoreBackup(name);
      notify('success', message);
      window.setTimeout(() => window.location.reload(), 2500);
    } catch (error) {
      notify('error', (error as Error).message);
      setRestoring(false);
    }
  };

  const restoreUi = async () => {
    if (!confirmUiRestore) {
      setConfirmUiRestore(true);
      window.setTimeout(() => setConfirmUiRestore(false), 5000);
      return;
    }
    setConfirmUiRestore(false);
    try {
      const snapshot = await gateway.call<Record<string, string>>('ui.snapshot.get');
      const count = applyUiSnapshot(snapshot ?? {});
      if (count === 0) {
        notify('error', '网关里还没有界面设置副本');
        return;
      }
      notify('success', `已恢复 ${count} 项界面设置，正在刷新界面…`);
      window.setTimeout(() => window.location.reload(), 1200);
    } catch (error) {
      notify('error', (error as Error).message);
    }
  };

  const reveal = async (path: string) => {
    try {
      await revealPath(path);
    } catch (error) {
      notify('error', (error as Error).message);
    }
  };

  return (
    <>
      <Card
        title="导出交易数据"
        description="导出到本机数据目录，CSV 带 UTF-8 BOM，Excel 直接打开不乱码。"
      >
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-[13px] text-muted-foreground">区间</span>
          <Segmented
            value={String(days)}
            options={[
              { value: '7', label: '7 天' },
              { value: '30', label: '30 天' },
              { value: '90', label: '90 天' },
              { value: '0', label: '全部' },
            ]}
            onChange={(value) => setDays(Number(value))}
          />
        </div>

        <div className="mt-4 grid gap-2 sm:grid-cols-2">
          {EXPORTS.map((item) => (
            <Button
              key={item.kind}
              variant="outline"
              onClick={() => void exportData(item.kind)}
              disabled={busy !== null}
              className="h-auto items-start justify-start gap-2.5 whitespace-normal px-3 py-2.5 text-left font-normal"
            >
              <Download size={15} strokeWidth={1.5} className="mt-0.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0">
                <span className="block text-[13px] font-medium text-foreground">
                  {busy === item.kind ? '导出中…' : item.label}
                </span>
                <span className="mt-0.5 block text-[11px] text-muted-foreground">{item.hint}</span>
              </span>
            </Button>
          ))}
        </div>

        {result && (
          <div className="mt-4 flex items-center gap-2 rounded-lg border border-border bg-muted px-3 py-2 text-[11px] text-foreground/82">
            <span className="min-w-0 flex-1 truncate font-mono">
              {result.name} · {result.rows} 行 · {fmtBytes(result.bytes)}
            </span>
            {desktop && (
              <Button
                variant="ghost"
                size="xs"
                onClick={() => void reveal(result.path)}
                className="shrink-0 text-[11px] font-normal text-muted-foreground"
              >
                <FolderOpen size={13} strokeWidth={1.5} />
                定位文件
              </Button>
            )}
          </div>
        )}
      </Card>

      <Card
        title="整库备份"
        description="把交易库、审计日志、截图和设置打包成 zip，存放在本机 backups 目录。"
      >
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            onClick={() => void createBackup()}
            disabled={busy !== null || restoring}
            className="text-[13px]"
          >
            <ArchiveRestore size={14} strokeWidth={1.5} />
            {busy === 'backup' ? '备份中…' : '创建备份'}
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void exportDiagnostics()}
            disabled={busy !== null || restoring}
            className="text-[13px] font-normal"
          >
            <Bug size={14} strokeWidth={1.5} />
            {busy === 'diagnostics' ? '导出中…' : '导出诊断'}
          </Button>
          <span className="text-[11px] text-muted-foreground">
            {backups.length > 0 ? `已有 ${backups.length} 个备份` : '还没有备份'}
          </span>
        </div>

        <div className="mt-4 divide-y divide-border/70">
          {backups.length === 0 && (
            <div className="py-6 text-center text-[13px] text-muted-foreground">
              备份会保存在本机，不含 MT5 登录凭据。
            </div>
          )}
          {backups.map((item) => (
            <div key={item.name} className="flex items-center gap-2 py-2.5">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5 truncate font-mono text-[11.5px] text-foreground">
                  {item.name}
                  {item.auto && (
                    <Badge variant="info" size="sm" className="font-sans text-[11px]">
                      自动
                    </Badge>
                  )}
                </div>
                <div className="mt-0.5 text-[11px] text-muted-foreground">
                  {fmtWhen(item.createdAt)} · {fmtBytes(item.bytes)}
                </div>
              </div>
              {desktop && (
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() => void reveal(item.path)}
                  className="shrink-0 text-[11px] font-normal text-muted-foreground"
                >
                  定位
                </Button>
              )}
              <Button
                variant={confirmRestore === item.name ? 'destructive' : 'outline'}
                size="xs"
                onClick={() => void restore(item.name)}
                disabled={!desktop || restoring}
                className="shrink-0 text-[11px] font-normal"
              >
                {restoring && confirmRestore !== item.name
                  ? '恢复中…'
                  : confirmRestore === item.name
                    ? '确认恢复？'
                    : '恢复'}
              </Button>
            </div>
          ))}
        </div>

        <p className="mt-4 text-[11px] leading-relaxed text-muted-foreground">
          恢复会先停止网关、用备份替换数据库并重启，旧数据保留为 data.old-* 目录。
          {!desktop && ' 恢复和文件定位只能在桌面版使用。'}
        </p>
      </Card>

      <Card
        title="界面设置副本"
        description="模板、自选、主题等保存在浏览器本地，网关会自动留一份副本；浏览器存储被清空时可从这里恢复。"
      >
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant={confirmUiRestore ? 'destructive' : 'outline'}
            size="sm"
            onClick={() => void restoreUi()}
            disabled={busy !== null || restoring}
            className="text-[13px] font-normal"
          >
            <RefreshCw size={14} strokeWidth={1.5} />
            {confirmUiRestore ? '确认覆盖当前界面设置？' : '从网关恢复界面设置'}
          </Button>
          <span className="text-[11px] text-muted-foreground">
            恢复后自动刷新生效，不影响交易数据。
          </span>
        </div>
      </Card>

      <Card
        title="本机数据目录"
        description="所有交易数据只保存在这台电脑上，不会上传。"
        footer={
          desktop && paths ? (
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => void reveal(paths.exports)}
                className="text-[13px] font-normal"
              >
                打开导出目录
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void reveal(paths.backups)}
                className="text-[13px] font-normal"
              >
                打开备份目录
              </Button>
            </div>
          ) : undefined
        }
      >
        <div className="space-y-1.5 rounded-lg border border-border bg-muted px-3 py-2.5 font-mono text-[11px] text-foreground/82">
          <div className="truncate">{paths?.dir ?? '读取中…'}</div>
          {paths && (
            <>
              <div className="truncate text-muted-foreground">exports: {paths.exports}</div>
              <div className="truncate text-muted-foreground">backups: {paths.backups}</div>
            </>
          )}
        </div>
        <p className="mt-3 text-[11px] leading-relaxed text-muted-foreground">
          备份不包含 config.json 与 MT5 登录凭据；换机后重新登录账户即可。审计日志是 JSONL，
          每行一个事件，便于外部分析。
        </p>
      </Card>
    </>
  );
}

function Card({
  title,
  description,
  children,
  footer,
}: {
  title: string;
  description?: string;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <CossCard className="mb-4 gap-0 p-5">
      <CardHeader className="p-0">
        <CardTitle className="font-sans text-[13px] font-semibold leading-normal text-card-foreground">
          {title}
        </CardTitle>
        {description && (
          <CardDescription className="mt-1.5 text-[13px] leading-relaxed">
            {description}
          </CardDescription>
        )}
      </CardHeader>
      <div className="mt-5">{children}</div>
      {footer && <div className="mt-5 border-t border-border pt-4">{footer}</div>}
    </CossCard>
  );
}

function Row({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <Field className="flex-row items-center justify-between gap-6 border-t border-border/70 py-3.5 first:border-t-0 first:pt-0 last:pb-0">
      <div className="min-w-0">
        <FieldLabel className="text-[13px] font-normal leading-normal text-foreground">
          {label}
        </FieldLabel>
        {hint && (
          <FieldDescription className="mt-1 text-[11px] leading-relaxed">{hint}</FieldDescription>
        )}
      </div>
      <div className="shrink-0">{children}</div>
    </Field>
  );
}

function Segmented<T extends string>({
  value,
  options,
  onChange,
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (value: T) => void;
}) {
  return (
    <SegmentedControl>
      {options.map((item) => {
        const active = value === item.value;
        return (
          <SegmentedControlItem
            key={item.value}
            data-checked={active ? '' : undefined}
            aria-pressed={active}
            onClick={() => onChange(item.value)}
            className="px-3 text-[13px]"
          >
            {item.label}
          </SegmentedControlItem>
        );
      })}
    </SegmentedControl>
  );
}

function Toggle({
  checked,
  onChange,
}: {
  checked: boolean;
  onChange: (value: boolean) => void;
}) {
  return <Switch checked={checked} onCheckedChange={(value) => onChange(value)} />;
}

function StatusPill({ ok, label }: { ok: boolean; label: string }) {
  return (
    <Badge variant={ok ? 'success' : 'error'} size="sm" className="gap-1.5 text-[13px]">
      <span className={cn('h-1.5 w-1.5 rounded-full', ok ? 'bg-success' : 'bg-destructive')} />
      {label}
    </Badge>
  );
}

const THEME_PREVIEWS: Record<
  ThemeMode,
  { label: string; shell: string; rail: string; bar: string; line: string; faint: string }
> = {
  system: {
    label: '跟随系统',
    shell: 'border-[#c8c8c8] bg-[linear-gradient(135deg,#ececec_50%,#1c1c1e_50%)]',
    rail: 'bg-[linear-gradient(135deg,#f6f6f6_50%,#1e1e20_50%)]',
    bar: 'bg-[linear-gradient(135deg,#ffffff_50%,#242426_50%)]',
    line: 'bg-[#c8c8c8]',
    faint: 'bg-[linear-gradient(135deg,#d9d9d9_50%,#2c2c2e_50%)]',
  },
  light: {
    label: '浅色',
    shell: 'border-[#d4d4d4] bg-[#ececec]',
    rail: 'bg-[#f6f6f6]',
    bar: 'bg-white',
    line: 'bg-[#c8c8c8]',
    faint: 'bg-[#d9d9d9]',
  },
  dark: {
    label: '深色',
    shell: 'border-[#3a3a3c] bg-[#1c1c1e]',
    rail: 'bg-[#1e1e20]',
    bar: 'bg-[#242426]',
    line: 'bg-[#3a3a3c]',
    faint: 'bg-[#2c2c2e]',
  },
};

function AppearanceSection() {
  const theme = useApp((s) => s.theme);
  const themeMode = useApp((s) => s.themeMode);
  const setTheme = useApp((s) => s.setTheme);
  const accentColor = useApp((s) => s.accentColor);
  const setAccentColor = useApp((s) => s.setAccentColor);
  const compactRail = useApp((s) => s.compactRail);
  const setCompactRail = useApp((s) => s.setCompactRail);
  const [hexDraft, setHexDraft] = useState(accentColor);

  useEffect(() => setHexDraft(accentColor), [accentColor]);

  const commitHex = (value: string) => {
    const next = normalizeHex(value);
    if (next) setAccentColor(next);
    else setHexDraft(accentColor);
  };

  return (
    <>
      <Card
        title="主题"
        description="默认跟随系统外观，也可以固定成浅色或深色。字体、间距和语义色一致，只有底材不同；设置保存在本机，重启后保留。"
      >
        <div className="grid grid-cols-3 gap-3">
          {THEMES.map((value) => {
            const preview = THEME_PREVIEWS[value];
            const selected = themeMode === value;
            return (
              <CossCard
                key={value}
                render={<button type="button" onClick={() => setTheme(value)} />}
                aria-pressed={selected}
                className={cn(
                  'gap-0 rounded-xl p-3 text-left transition-colors',
                  selected
                    ? 'border-brand ring-1 ring-brand'
                    : 'hover:border-input',
                )}
              >
                <div
                  className={clsx(
                    'mb-2.5 flex h-16 gap-1.5 rounded-lg border p-2',
                    preview.shell,
                  )}
                >
                  <div className={clsx('w-6 rounded', preview.rail)} />
                  <div className="flex-1 space-y-1.5">
                    <div className={clsx('h-2.5 rounded', preview.bar)} />
                    <div className="flex gap-1">
                      <div className={clsx('h-1.5 flex-1 rounded', preview.line)} />
                      <div
                        className="h-1.5 w-4 rounded"
                        style={{
                          backgroundColor: accentForTheme(
                            accentColor,
                            value === 'system' ? theme : value,
                          ),
                        }}
                      />
                    </div>
                    <div className={clsx('h-1.5 w-12 rounded', preview.faint)} />
                  </div>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-[13px] font-medium text-foreground">
                    {preview.label}
                    {value === 'system' && (
                      <span className="ml-1.5 text-[11px] font-normal text-muted-foreground">
                        当前 {theme === 'dark' ? '深色' : '浅色'}
                      </span>
                    )}
                  </span>
                  {selected && (
                    <Check size={13} strokeWidth={1.5} className="text-brand" />
                  )}
                </div>
              </CossCard>
            );
          })}
        </div>
      </Card>

      <Card
        title="强调色"
        description="只用于选中、焦点、链接这类强调元素；涨跌的绿红是语义色，不跟着变。深色下会自动提亮，保证在深底上看得清。"
      >
        <div className="flex flex-wrap gap-2">
          {ACCENT_PRESETS.map((preset) => {
            const active = accentColor === preset.value;
            return (
              <Button
                key={preset.value}
                variant="outline"
                size="sm"
                aria-pressed={active}
                onClick={() => setAccentColor(preset.value)}
                className={cn(
                  'h-9 gap-2 px-2.5 text-[13px] font-normal sm:h-9',
                  active && 'border-foreground bg-accent',
                )}
              >
                <span
                  className="h-4 w-4 rounded-full ring-1 ring-black/10"
                  style={{ backgroundColor: accentForTheme(preset.value, theme) }}
                />
                <span className="text-foreground/82">{preset.name}</span>
                {active && <Check size={12} strokeWidth={2} className="text-foreground" />}
              </Button>
            );
          })}
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-3 border-t border-border pt-3">
          <label className="flex items-center gap-2 text-[13px] text-muted-foreground">
            自定义
            <input
              type="color"
              value={accentColor}
              onChange={(event) => setAccentColor(event.target.value)}
              className="h-8 w-10 cursor-pointer rounded border border-border bg-card p-0.5"
              aria-label="自定义强调色"
            />
          </label>
          <Input
            value={hexDraft}
            onChange={(event) => setHexDraft(event.target.value)}
            onBlur={(event) => commitHex(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') commitHex(event.currentTarget.value);
            }}
            spellCheck={false}
            className="w-28 font-mono text-[13px] uppercase"
            aria-label="强调色十六进制值"
          />
          <Button
            variant="outline"
            size="sm"
            onClick={() => setAccentColor(DEFAULT_ACCENT)}
            className="text-[13px] font-normal"
          >
            恢复默认
          </Button>
        </div>
      </Card>

      <Card
        title="交易台导航"
        description="默认用 56px 图标栏给图表让出宽度；关掉后交易台也使用带文字的完整侧栏，切换页面时不再变形。"
      >
        <Segmented
          value={compactRail ? 'rail' : 'full'}
          options={[
            { value: 'rail', label: '图标栏' },
            { value: 'full', label: '完整侧栏' },
          ]}
          onChange={(value) => setCompactRail(value === 'rail')}
        />
      </Card>
    </>
  );
}

function ChartSection() {
  const layout = useApp((s) => s.layout);
  const setLayout = useApp((s) => s.setLayout);
  const resolution = useApp((s) => s.resolution);
  const setResolution = useApp((s) => s.setResolution);
  // 图表里可以加自定义周期（如 7m），设置页也要能显示当前值
  const frames: [string, string][] = FRAMES.some(([value]) => value === resolution)
    ? FRAMES
    : [[resolution, resolutionLabel(resolution)], ...FRAMES];

  return (
    <>
      <Card
        title="图表布局"
        description="单图到 6 图都可选；多图时可让品种、周期、十字线和可视区间在所有图表间同步。"
      >
        <div className="rounded-lg border border-border bg-muted/60 p-3">
          <LayoutGallery value={layout} onChange={setLayout} />
          <div className="mt-3 border-t border-border pt-3">
            <div className="mb-2 text-[11px] font-medium text-muted-foreground">同步到所有图表</div>
            <SyncToggles />
          </div>
        </div>
        <Row label="默认周期" hint="切换后主图立即生效，下次启动沿用。">
          <Select
            value={resolution}
            onValueChange={(value) => {
              if (value) setResolution(String(value));
            }}
            items={frames.map(([value, label]) => ({ value, label }))}
          >
            <SelectTrigger aria-label="默认周期" className="w-[92px] min-w-0 text-[13px]">
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {frames.map(([value, label]) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </Row>
      </Card>
    </>
  );
}

/** 设置页：模板列表 + 弹窗编辑器；编辑器与下单票弹层共用 */
function TemplateSection() {
  const templates = useApp((s) => s.templates);
  const activeTemplateId = useApp((s) => s.activeTemplateId);
  const setActiveTemplate = useApp((s) => s.setActiveTemplate);
  const addTemplate = useApp((s) => s.addTemplate);
  const createTemplate = useApp((s) => s.createTemplate);
  const deleteTemplate = useApp((s) => s.deleteTemplate);
  const currency = useApp((s) => s.account?.currency ?? '');

  const template = templates.find((item) => item.id === activeTemplateId) ?? templates[0];
  /** 正在弹窗里编辑的模板；null = 关闭 */
  const [editingId, setEditingId] = useState<string | null>(null);
  const editing = editingId ? templates.find((item) => item.id === editingId) ?? null : null;
  const closeEditor = () => setEditingId(null);

  const openEditor = (id: string) => {
    setActiveTemplate(id);
    setEditingId(id);
  };

  /** 新建/复制后自动打开新模板的编辑弹窗 */
  const openFreshTemplate = (create: () => void) => {
    create();
    setEditingId(useApp.getState().activeTemplateId);
  };

  return (
    <>
      <Card
        title="模板"
        description="可以有多个模板（如「日内」「波段」），下单票的模板栏可快速切换。开启「下单默认启用」的模板会在新开单时自动套用；没有默认模板时按基础风险 1% + 1R 止盈。"
      >
        <div className="space-y-2">
          {templates.map((item) => (
            <div
              key={item.id}
              className={clsx(
                'flex items-center gap-1.5 rounded-lg border px-3 py-2 transition-colors',
                item.id === template.id ? 'border-brand bg-muted/70' : 'border-border',
              )}
            >
              <button
                onClick={() => setActiveTemplate(item.id)}
                className="min-w-0 flex-1 text-left"
                title={item.id === template.id ? '当前模板' : '设为当前模板'}
              >
                <div className="flex items-center gap-1.5 text-[13px] text-foreground">
                  <span className="truncate">{item.name}</span>
                  {item.id === template.id && (
                    <span className="shrink-0 rounded bg-brand/10 px-1 py-px text-[11px] text-brand">
                      当前
                    </span>
                  )}
                  {item.autoApply && (
                    <span className="shrink-0 rounded bg-muted px-1 py-px text-[11px] text-muted-foreground">
                      下单默认
                    </span>
                  )}
                </div>
                <div className="mt-0.5 truncate text-[11px] leading-relaxed text-muted-foreground">
                  {templateRiskLabel(item, currency)} 风险 ·{' '}
                  {item.rewardR > 0 ? `止盈 ${fmtNum(item.rewardR)}R` : '不自动设止盈'} ·{' '}
                  {templateStepsSummary(item)}
                </div>
              </button>
              <Button
                variant="ghost"
                size="icon-xs"
                onClick={() => openEditor(item.id)}
                title="编辑模板"
                aria-label="编辑模板"
                className="shrink-0 text-muted-foreground hover:text-foreground"
              >
                <Pencil size={13} strokeWidth={1.5} />
              </Button>
              <Button
                variant="ghost"
                size="icon-xs"
                onClick={() => deleteTemplate(item.id)}
                disabled={templates.length <= 1}
                title={templates.length <= 1 ? '至少保留一个模板' : '删除模板'}
                className="shrink-0 text-muted-foreground hover:text-destructive-foreground"
              >
                <Trash2 size={14} strokeWidth={1.5} />
              </Button>
            </div>
          ))}
        </div>
        <div className="mt-4 flex gap-2 border-t border-border pt-4">
          <Button
            variant="outline"
            size="sm"
            onClick={() => openFreshTemplate(createTemplate)}
            className="text-[13px] font-normal"
          >
            新建空白模板
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => openFreshTemplate(addTemplate)}
            className="text-[13px] font-normal"
          >
            复制当前模板
          </Button>
        </div>
      </Card>

      <Dialog
        open={editing != null}
        onOpenChange={(next) => {
          if (!next) closeEditor();
        }}
      >
        <DialogPopup className="console-scope w-[min(620px,94vw)]">
          <DialogHeader>
            <DialogTitle className="text-[15px] font-medium">
              编辑「{editing?.name ?? ''}」
            </DialogTitle>
            <DialogDescription className="text-[13px] leading-relaxed">
              风险按净值百分比或固定金额算手数；止盈按 R 倍数放置；阶段在浮盈到达对应 R 时依次执行。
            </DialogDescription>
          </DialogHeader>
          <DialogPanel className="max-h-[min(68vh,640px)] overflow-y-auto pt-2">
            {editing && <TemplateEditor templateId={editing.id} />}
          </DialogPanel>
          <DialogFooter variant="bare">
            <Button
              variant="outline"
              size="sm"
              onClick={closeEditor}
              className="text-[13px] font-normal"
            >
              完成
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <Card title="模板怎么执行" description="点「启用」后带入这一单；成交后的阶段由网关管理。">
        <ul className="space-y-2 text-[13px] leading-relaxed text-muted-foreground">
          <li>
            · 风险按「净值百分比」或「固定金额」套用，并打开自动手数；设好止损后手数自动算。
          </li>
          <li>
            · 已有委托价时保留限价/停损，否则准备市价草稿；图纸上拖出止损后，止盈按 R 倍数自动放置。
          </li>
          <li>· 挂单同样可以带模板：成交后自动登记阶段计划；撤单或过期则不再登记。</li>
          <li>
            · 成交后网关每 0.4 秒检查一次浮盈：到阶段触发价按比例平仓；比例留空的阶段不平仓，
            只把止损移到开仓价；计划持久化，重启后仍然保留；交易未开启或急停期间暂停执行，恢复后继续。
          </li>
          <li>· 参数存在本机 mytrade.templates，不上传；网关风控上限仍会照常拦截超限订单。</li>
        </ul>
      </Card>
    </>
  );
}

type RiskScope = 'account' | 'global';

const SCOPE_OPTIONS: { value: RiskScope; label: string }[] = [
  { value: 'account', label: '当前账户' },
  { value: 'global', label: '全局默认' },
];

const DISCIPLINE_MODES: { value: DisciplineMode; label: string; hint: string }[] = [
  { value: 'off', label: '关闭', hint: '不弹清单，维持现有下单流程' },
  { value: 'confirm', label: '二次确认', hint: '清单未完成时需复核后才能发送' },
  { value: 'block', label: '强制拦截', hint: '未评估直接拒绝；违反需理由' },
];

/** 开仓纪律：把策略清单变成下单前的一次检查 */
function DisciplineSection() {
  const health = useApp((s) => s.health);
  const notify = useApp((s) => s.notify);
  const config = health?.config;
  const [books, setBooks] = useState<Playbook[]>([]);
  const [booksLoading, setBooksLoading] = useState(true);
  const [mode, setMode] = useState<DisciplineMode>('off');
  const [playbook, setPlaybook] = useState('');
  const [requireReason, setRequireReason] = useState(false);
  const [overrideMode, setOverrideMode] = useState<DisciplineMode | ''>('');
  const [saving, setSaving] = useState(false);
  const activeId = health?.activeAccountId ?? '';
  const activeAccount = health?.accounts?.find((item) => item.id === activeId);
  const accountOverride = activeAccount?.discipline?.mode ?? '';

  useEffect(() => {
    let alive = true;
    gateway
      .call<{ playbooks: Playbook[] }>('strategy.list', {})
      .then((res) => {
        if (alive) setBooks(res.playbooks ?? []);
      })
      .catch(() => {
        if (alive) setBooks([]);
      })
      .finally(() => {
        if (alive) setBooksLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  // 只跟随服务端的三个字段，避免 health 轮询把正在编辑的值冲掉
  useEffect(() => {
    if (!config) return;
    setMode(config.discipline_mode ?? 'off');
    setPlaybook(config.discipline_playbook ?? '');
    setRequireReason(!!config.discipline_require_reason);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    config?.discipline_mode,
    config?.discipline_playbook,
    config?.discipline_require_reason,
  ]);

  // 账户覆盖只跟随当前账户，避免切换账户后把旧账户的值保存到新账户
  useEffect(() => {
    setOverrideMode((accountOverride || '') as DisciplineMode | '');
  }, [activeId, accountOverride]);

  if (!config) {
    return (
      <Card title="开仓纪律门禁" description="连接网关后可以在这里配置下单前的清单。">
        <div className="text-[13px] text-muted-foreground">等待网关连接…</div>
      </Card>
    );
  }

  const globalDirty =
    mode !== (config.discipline_mode ?? 'off') ||
    playbook !== (config.discipline_playbook ?? '') ||
    requireReason !== !!config.discipline_require_reason;
  const overrideDirty = overrideMode !== accountOverride;
  const dirty = globalDirty || overrideDirty;
  const activeBook = books.find((book) => book.id === playbook);
  const modeLabel = DISCIPLINE_MODES.find((item) => item.value === mode)?.label ?? '关闭';
  const overrideOptions = [
    { value: '', label: `跟随全局（${modeLabel}）` },
    ...DISCIPLINE_MODES.map((item) => ({ value: item.value, label: item.label })),
  ];
  const playbookOptions = [
    { value: '', label: '不指定' },
    ...books.map((book) => ({ value: book.id, label: book.name })),
  ];

  const save = async () => {
    setSaving(true);
    try {
      let next: GatewayConfig = config;
      if (globalDirty) {
        next = await gateway.call<GatewayConfig>('system.setConfig', {
          discipline_mode: mode,
          discipline_playbook: playbook,
          discipline_require_reason: requireReason,
        });
      }
      let accounts: NonNullable<GatewayHealth['accounts']> | undefined;
      if (overrideDirty && activeId) {
        const res = await gateway.call<{
          config: GatewayConfig;
          accounts?: NonNullable<GatewayHealth['accounts']>;
        }>('system.setAccountDiscipline', {
          id: activeId,
          // null 表示删掉账户覆盖、恢复跟随全局
          discipline: { mode: overrideMode || null },
        });
        next = res.config;
        accounts = res.accounts;
      }
      const latest = useApp.getState().health;
      if (latest) {
        useApp.getState().setHealth({
          ...latest,
          config: next,
          ...(accounts ? { accounts } : {}),
        });
      }
      notify('success', '开仓纪律门禁已更新，立即生效');
    } catch (error) {
      notify('error', (error as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card
      title="开仓纪律门禁"
      description="只拦新开仓；平仓、改单、保本与移动止损永远不受影响，回放里的模拟下单也不经过这里。"
      footer={
        <div className="flex items-center justify-between gap-3">
          <div className="text-[11px] text-muted-foreground">
            {dirty ? '有未保存的修改' : '当前配置已生效'}
          </div>
          <Button
            size="sm"
            onClick={() => void save()}
            disabled={!dirty || saving}
            className="text-[13px]"
          >
            {saving ? '保存中…' : '保存'}
          </Button>
        </div>
      }
    >
      <div className="space-y-5">
        <div>
          <div className="text-[13px] text-foreground">模式</div>
          <div className="mt-2 grid grid-cols-3 gap-2">
            {DISCIPLINE_MODES.map((item) => {
              const selected = mode === item.value;
              return (
                <CossCard
                  key={item.value}
                  render={<button type="button" onClick={() => setMode(item.value)} />}
                  aria-pressed={selected}
                  className={cn(
                    'gap-0 rounded-lg px-3 py-2.5 text-left transition-colors',
                    selected
                      ? 'border-brand/50 bg-accent'
                      : 'hover:bg-accent',
                  )}
                >
                  <span
                    className={cn(
                      'block text-[13px] font-medium',
                      selected ? 'text-foreground' : 'text-foreground/82',
                    )}
                  >
                    {item.label}
                  </span>
                  <span className="mt-1 block text-[11px] leading-4 text-muted-foreground">
                    {item.hint}
                  </span>
                </CossCard>
              );
            })}
          </div>
        </div>

        {activeAccount && (
          <Row
            label={`账户覆盖 · ${activeAccount.label}`}
            hint="只影响当前账户；其他账户继续跟随全局。切换账户后按各自的设置生效。"
          >
            <Select
              value={overrideMode}
              onValueChange={(value) =>
                setOverrideMode((value ?? '') as DisciplineMode | '')
              }
              items={overrideOptions}
            >
              <SelectTrigger
                aria-label="当前账户的门禁模式"
                className="h-8 min-h-8 w-[220px] min-w-0 px-2 text-[13px]"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectPopup>
                {overrideOptions.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </Row>
        )}

        <Row
          label="默认清单"
          hint="下单确认弹窗里可以临时改选；未指定时按「无清单」处理。"
        >
          <Select
            value={playbook}
            onValueChange={(value) => setPlaybook(value ?? '')}
            items={playbookOptions}
            disabled={booksLoading}
          >
            <SelectTrigger
              aria-label="默认开仓清单"
              className="h-8 min-h-8 w-[220px] min-w-0 px-2 text-[13px]"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {playbookOptions.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </Row>

        {activeBook && activeBook.rules.length > 0 && (
          <div className="rounded-lg border border-border bg-muted px-3 py-2.5">
            <div className="text-[11px] text-muted-foreground">
              清单规则 · {activeBook.rules.length} 条
            </div>
            <ul className="mt-1 space-y-0.5 text-[11px] leading-5 text-foreground/82">
              {activeBook.rules.map((rule) => (
                <li key={rule}>· {rule}</li>
              ))}
            </ul>
          </div>
        )}

        {!booksLoading && books.length === 0 && (
          <div className="text-[11px] leading-5 text-muted-foreground">
            还没有策略清单：先到「策略」页创建规则，再回来选择。
          </div>
        )}

        <Row
          label="强行下单时必须填写理由"
          hint="开启后，存在违反或未评估项时，勾选复核还不够，还要写下这次破例的理由。"
        >
          <Toggle checked={requireReason} onChange={setRequireReason} />
        </Row>
      </div>
    </Card>
  );
}

function RiskSection() {
  const health = useApp((s) => s.health);
  const notify = useApp((s) => s.notify);
  const setSection = useApp((s) => s.setSettingsSection);
  const breakevenOffset = useApp((s) => s.breakevenOffset);
  const setBreakevenOffset = useApp((s) => s.setBreakevenOffset);
  const config = health?.config;
  const limits = health?.limits;
  const overrides = health?.accountRisk ?? {};
  const activeId = health?.activeAccountId ?? '';
  const activeAccount = health?.accounts?.find((item) => item.id === activeId);
  const accountLabel = activeAccount?.label ?? '当前账户';

  const [scope, setScope] = useState<RiskScope>('account');
  const [form, setForm] = useState<RiskForm | null>(null);
  const [cleared, setCleared] = useState<RiskKey[]>([]);
  const [confirm, setConfirm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [liveConfirm, setLiveConfirm] = useState(false);
  const [liveSaving, setLiveSaving] = useState(false);

  const ready = !!config;
  // 只在切换编辑范围或账户时重置表单，避免 health 轮询把正在编辑的值冲掉
  useEffect(() => {
    if (!config) return;
    setForm(pickRisk(scope === 'account' && limits ? limits : config));
    setCleared([]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, activeId, ready]);

  if (!config || !form) {
    return (
      <Card title="交易与风控" description="连接网关后可以在这里查看和修改风控参数。">
        <div className="text-[13px] text-muted-foreground">等待网关连接…</div>
      </Card>
    );
  }

  const base = pickRisk(scope === 'account' && limits ? limits : config);
  const overrideKeys = Object.keys(overrides).filter(
    (key): key is RiskKey =>
      key === 'daily_loss_mode' ||
      RISK_FIELDS.some((field) => field.key === key),
  );
  const canEditAccount = !!limits;
  const numericDirty = (source: RiskLimits) =>
    RISK_FIELDS.some(
      (field) =>
        visibleRiskField(field.key, form.daily_loss_mode) &&
        Number(form[field.key]) !== Number(source[field.key]),
    );
  const configMode: DailyLossMode = config.daily_loss_mode === 'amount' ? 'amount' : 'percent';
  const dirty =
    scope === 'account'
      ? canEditAccount &&
        (cleared.length > 0 ||
          form.daily_loss_mode !== base.daily_loss_mode ||
          numericDirty(base))
      : form.daily_loss_mode !== configMode || numericDirty(config);
  const error = validateRisk(form);
  const before = scope === 'account' ? base : config;
  const changes = [
    ...(form.daily_loss_mode !== before.daily_loss_mode
      ? [
          `当日亏损上限方式：${riskModeLabel(before.daily_loss_mode)} → ${riskModeLabel(form.daily_loss_mode)}`,
        ]
      : []),
    ...RISK_FIELDS.flatMap((field) => {
      if (scope === 'account' && cleared.includes(field.key)) {
        return [`${field.label}：恢复跟随全局（${config[field.key]}${field.suffix ?? ''}）`];
      }
      if (!visibleRiskField(field.key, form.daily_loss_mode)) return [];
      if (Number(form[field.key]) === Number(before[field.key])) return [];
      return [
        `${field.label}：${before[field.key]}${field.suffix ?? ''} → ${form[field.key]}${field.suffix ?? ''}`,
      ];
    }),
  ];

  const setValue = (key: RiskNumericKey, value: number) => {
    setForm((prev) => (prev ? { ...prev, [key]: value } : prev));
    setCleared((prev) => prev.filter((item) => item !== key));
  };

  const setMode = (mode: DailyLossMode) => {
    setForm((prev) => (prev ? { ...prev, daily_loss_mode: mode } : prev));
    setCleared((prev) => prev.filter((item) => item !== 'daily_loss_mode'));
  };

  const useGlobal = (key: RiskNumericKey) => {
    setForm((prev) => (prev ? { ...prev, [key]: config[key] } : prev));
    setCleared((prev) => (prev.includes(key) ? prev : [...prev, key]));
  };

  const useGlobalMode = () => {
    setForm((prev) => (prev ? { ...prev, daily_loss_mode: configMode } : prev));
    setCleared((prev) =>
      prev.includes('daily_loss_mode') ? prev : [...prev, 'daily_loss_mode'],
    );
  };

  const resetAllToGlobal = () => {
    setForm(pickRisk(config));
    setCleared(overrideKeys);
  };

  const save = async () => {
    const problem = validateRisk(form);
    if (problem) {
      notify('error', problem);
      return;
    }
    setSaving(true);
    try {
      if (scope === 'account') {
        if (!limits) {
          notify('error', '当前网关版本不支持账户级风控，请更新应用');
          return;
        }
        const patch: Partial<Record<RiskKey, number | string | null>> = {};
        for (const field of RISK_FIELDS) {
          if (cleared.includes(field.key)) patch[field.key] = null;
          else if (
            visibleRiskField(field.key, form.daily_loss_mode) &&
            Number(form[field.key]) !== Number(limits[field.key])
          ) {
            patch[field.key] = Number(form[field.key]);
          }
        }
        if (cleared.includes('daily_loss_mode')) patch.daily_loss_mode = null;
        else if (form.daily_loss_mode !== limits.daily_loss_mode) {
          patch.daily_loss_mode = form.daily_loss_mode;
        }
        if (Object.keys(patch).length === 0) {
          setConfirm(false);
          notify('info', '没有需要保存的修改');
          return;
        }
        const res = await gateway.call<{
          config: GatewayConfig;
          limits: RiskLimits;
          accountRisk: Partial<RiskLimits>;
        }>('system.setAccountRisk', { id: activeId, risk: patch });
        const latest = useApp.getState().health;
        if (latest) {
          useApp.getState().setHealth({
            ...latest,
            config: res.config,
            limits: res.limits,
            accountRisk: res.accountRisk,
          });
        }
        setForm(pickRisk(res.limits));
        setCleared([]);
        setConfirm(false);
        notify('success', `「${accountLabel}」的风控参数已更新，立即生效`);
      } else {
        const payload: Partial<Record<RiskKey, number | string>> = {
          daily_loss_mode: form.daily_loss_mode,
        };
        for (const field of RISK_FIELDS) {
          if (visibleRiskField(field.key, form.daily_loss_mode)) {
            payload[field.key] = Number(form[field.key]);
          }
        }
        const next = await gateway.call<GatewayConfig>('system.setConfig', payload);
        const latest = useApp.getState().health;
        if (latest) useApp.getState().setHealth({ ...latest, config: next });
        setForm(pickRisk(next));
        setCleared([]);
        setConfirm(false);
        notify('success', '全局风控默认值已更新，立即生效');
      }
    } catch (err) {
      notify('error', (err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const setAllowLive = async (allow: boolean) => {
    setLiveSaving(true);
    try {
      const res = await gateway.call<{ config: GatewayConfig; tradeMode: TradeMode }>(
        'system.setAllowLive',
        { allow },
      );
      const latest = useApp.getState().health;
      if (latest) {
        useApp.getState().setHealth({ ...latest, config: res.config, tradeMode: res.tradeMode });
      }
      notify('success', allow ? '实盘开关已打开，可在顶部切换到实盘交易' : '实盘开关已关闭');
    } catch (err) {
      notify('error', (err as Error).message);
    } finally {
      setLiveSaving(false);
    }
  };

  return (
    <>
      <Card
        title="风控上限"
        description={
          scope === 'account'
            ? `修改只对「${accountLabel}」生效，未单独设置的项跟随全局默认；保存后立即生效。`
            : '修改全局默认值，没有单独覆盖的账户都会跟着变；保存后立即生效。'
        }
        footer={
          <div className="flex items-center justify-between gap-3">
            <div className="text-[11px] text-muted-foreground">
              {error ? (
                <span className="text-destructive-foreground">{error}</span>
              ) : scope === 'account' && !canEditAccount ? (
                <span className="text-destructive-foreground">当前网关版本不支持账户级风控</span>
              ) : dirty ? (
                '有未保存的修改'
              ) : scope === 'account' && overrideKeys.length > 0 ? (
                `本账户覆盖 ${overrideKeys.length} 项`
              ) : (
                '当前配置已生效'
              )}
            </div>
            <div className="flex items-center gap-2">
              {scope === 'account' && overrideKeys.length > 0 && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={resetAllToGlobal}
                  className="text-[13px] font-normal text-muted-foreground"
                >
                  全部跟随全局
                </Button>
              )}
              {dirty && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setForm(base);
                    setCleared([]);
                  }}
                  className="text-[13px] font-normal text-muted-foreground"
                >
                  撤销
                </Button>
              )}
              <Button
                size="sm"
                onClick={() => setConfirm(true)}
                disabled={!dirty || !!error || saving || (scope === 'account' && !canEditAccount)}
                className="text-[13px]"
              >
                <Save size={14} strokeWidth={1.5} />
                保存风控
              </Button>
            </div>
          </div>
        }
      >
        <Row
          label="编辑范围"
          hint={
            scope === 'account'
              ? '账户覆盖优先于全局默认；可以逐项恢复跟随全局'
              : '全局默认值；账户自己的覆盖仍会盖在它上面'
          }
        >
          <Segmented value={scope} options={SCOPE_OPTIONS} onChange={setScope} />
        </Row>

        <Row
          label="当日亏损上限方式"
          hint="账户百分比按日初余额计算；固定金额按账户货币计算"
        >
          <div className="flex items-center gap-1.5">
            <Segmented
              value={form.daily_loss_mode}
              options={DAILY_LOSS_MODE_OPTIONS}
              onChange={setMode}
            />
            {scope === 'account' &&
              canEditAccount &&
              (overrideKeys.includes('daily_loss_mode') &&
              !cleared.includes('daily_loss_mode') ? (
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={useGlobalMode}
                  title={`恢复跟随全局：${riskModeLabel(configMode)}`}
                  className="text-[11px] font-normal text-muted-foreground"
                >
                  用全局
                </Button>
              ) : (
                <span className="text-[11px] text-muted-foreground">
                  {cleared.includes('daily_loss_mode') ? '恢复全局' : '跟随全局'}
                </span>
              ))}
          </div>
        </Row>

        {RISK_FIELDS.filter((field) =>
          visibleRiskField(field.key, form.daily_loss_mode),
        ).map((field) => (
          <Row key={field.key} label={field.label} hint={field.hint}>
            <div className="flex items-center gap-1.5">
              <Input
                type="number"
                min={field.min}
                max={field.max}
                step={field.step}
                value={form[field.key]}
                disabled={scope === 'account' && !canEditAccount}
                onChange={(event) => setValue(field.key, Number(event.target.value))}
                aria-label={field.label}
                className="w-24 text-right font-mono text-[13px]"
              />
              {field.suffix && <span className="text-[11px] text-muted-foreground">{field.suffix}</span>}
              {scope === 'account' &&
                canEditAccount &&
                (overrideKeys.includes(field.key) && !cleared.includes(field.key) ? (
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => useGlobal(field.key)}
                    title={`恢复跟随全局：${config[field.key]}${field.suffix ?? ''}`}
                    className="text-[11px] font-normal text-muted-foreground"
                  >
                    用全局
                  </Button>
                ) : (
                  <span className="text-[11px] text-muted-foreground">
                    {cleared.includes(field.key) ? '恢复全局' : '跟随全局'}
                  </span>
                ))}
            </div>
          </Row>
        ))}

        {health?.risk && (health.risk.sizeCutActive || health.risk.sizeCutPending) && (
          <div className="mt-4 flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2.5 text-[11px] leading-relaxed text-foreground/82">
            <Info size={14} strokeWidth={1.5} className="mt-0.5 shrink-0 text-warning-foreground" />
            <span>
              {health.risk.sizeCutActive
                ? `亏损降档中：单笔上限 ${
                    health.risk.effectiveMaxLot?.toFixed(2) ?? base.max_lot
                  } 手 / 风险 ${
                    health.risk.effectiveMaxRiskPct?.toFixed(2) ?? base.max_risk_pct
                  }%，${fmtServerDay(health.risk.sizeCutUntil)} 自动恢复。`
                : `已触发大额亏损：${fmtServerDay(health.risk.sizeCutStart)} 起仓位降档，单笔上限 ×${
                    health.risk.sizeCutFactor ?? base.size_cut_factor
                  }，至 ${fmtServerDay(health.risk.sizeCutUntil)} 自动恢复。`}
              降档期间「单笔最大手数」「单笔最大风险」「亏损降档系数」「亏损降档天数」仅允许收紧。
            </span>
          </div>
        )}

        {health?.risk && (health.risk.dailyLoss > 0 || health.risk.dayHadLoss) && (
          <div className="mt-4 flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-[11px] leading-relaxed text-foreground/82">
            <Info size={14} strokeWidth={1.5} className="mt-0.5 shrink-0 text-destructive-foreground" />
            <span>
              {health.risk.dailyLoss > 0
                ? `今日已有亏损 ${health.risk.dailyLoss.toFixed(2)}`
                : '今日曾出现亏损'}
              ，所有风控参数仅允许收紧，次日自动恢复。
            </span>
          </div>
        )}

        <div className="mt-4 flex items-start gap-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2.5 text-[11px] leading-relaxed text-foreground/82">
          <Info size={14} strokeWidth={1.5} className="mt-0.5 shrink-0 text-warning-foreground" />
          <span>
            当前生效：单笔上限{' '}
            {health?.risk?.sizeCutActive
              ? (health.risk.effectiveMaxLot?.toFixed(2) ?? base.max_lot)
              : base.max_lot}{' '}
            手、单笔风险{' '}
            {health?.risk?.sizeCutActive
              ? (health.risk.effectiveMaxRiskPct?.toFixed(2) ?? base.max_risk_pct)
              : base.max_risk_pct}
            %。这些是 Tally 的风控值，不是券商限制；自动手数会被截到上限，手动超过会被网关拒绝。
          </span>
        </div>
      </Card>

      <Card
        title="保本偏移"
        description="点差已经包含在开仓价里；这里只按点数补偿手续费、隔夜利息和止损滑点，让保本出场时账户不亏。"
      >
        <Row
          label="偏移点数"
          hint="0 = 只在开仓价保本。按成本折算：每点价值 × 点数 ≈ 往返手续费 + 负隔夜利息 + 预估滑点。"
        >
          <div className="flex items-center gap-1.5">
            <Input
              type="number"
              min={0}
              max={500}
              step={1}
              value={breakevenOffset}
              onChange={(event) => setBreakevenOffset(Number(event.target.value))}
              aria-label="保本偏移点数"
              className="w-24 text-right font-mono text-[13px]"
            />
            <span className="text-[11px] text-muted-foreground">点</span>
          </div>
        </Row>
        <Row
          label="适用范围"
          hint="「保本」和勾选「平后移保本」的按比例平仓立即使用；分批档位的「移保本」在添加档位时记录，之后新增的档位使用新值。"
        >
          <span className="text-[13px] text-muted-foreground">多单加在开仓价上方，空单减在下方</span>
        </Row>
      </Card>

      <Card
        title="运行模式"
        description="模拟账户无需切换、可直接开仓；实盘账户需在顶部点击「开启实盘」并二次确认，实盘开关是前提。"
      >
        <Row label="当前模式">
          <span className="text-[13px] text-foreground">
            {health?.tradeMode === 'readonly'
              ? '实盘未开启'
              : health?.tradeMode === 'demo'
                ? '模拟交易'
                : '实盘交易'}
          </span>
        </Row>
        <Row label="实盘开关" hint="只影响实盘账户，模拟账户始终可直接交易；打开后仍需在顶部确认开启实盘，下单使用真实资金。">
          <div className="flex items-center gap-2">
            <span
              className={clsx(
                'text-[13px]',
                config.allow_live ? 'text-destructive-foreground' : 'text-muted-foreground',
              )}
            >
              {config.allow_live ? '已允许' : '关闭'}
            </span>
            <Button
              variant={config.allow_live ? 'outline' : 'destructive-outline'}
              size="sm"
              onClick={() => (config.allow_live ? void setAllowLive(false) : setLiveConfirm(true))}
              disabled={liveSaving}
              className="text-[13px] font-medium"
            >
              {liveSaving ? '保存中…' : config.allow_live ? '关闭实盘' : '开启实盘'}
            </Button>
          </div>
        </Row>
        <Row label="告警通道" hint="Webhook、Telegram、飞书等第三方推送。">
          <div className="flex items-center gap-3">
            <span className="max-w-[220px] truncate text-[13px] text-muted-foreground">
              {config.alert_channel_names?.length
                ? config.alert_channel_names.join('、')
                : '未配置'}
            </span>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setSection('alerts')}
              className="text-[13px] font-normal"
            >
              管理
            </Button>
          </div>
        </Row>
      </Card>

      <Dialog open={confirm} onOpenChange={setConfirm}>
        <DialogPopup showCloseButton={false} className="max-w-[420px]">
          <DialogHeader>
            <DialogTitle className="text-[14px] font-medium">
              {scope === 'account' ? `确认修改「${accountLabel}」的风控？` : '确认修改全局风控默认值？'}
            </DialogTitle>
            <DialogDescription className="text-[13px] leading-relaxed">
              {scope === 'account'
                ? '保存后只对当前账户立即生效；标为「恢复跟随全局」的项会删除账户覆盖。'
                : '保存后立即生效，所有未单独覆盖的账户都会使用新的默认值。'}
            </DialogDescription>
          </DialogHeader>
          <div className="mx-6 max-h-40 space-y-1.5 overflow-auto rounded-lg border border-border bg-muted p-3 text-[11px] leading-relaxed text-foreground/82">
            {changes.map((line) => (
              <div key={line}>{line}</div>
            ))}
          </div>
          <DialogFooter variant="bare">
            <Button variant="outline" size="sm" onClick={() => setConfirm(false)} className="text-[13px]">
              取消
            </Button>
            <Button size="sm" onClick={() => void save()} disabled={saving} className="text-[13px]">
              {saving ? '保存中…' : '确认保存'}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <Dialog open={liveConfirm} onOpenChange={setLiveConfirm}>
        <DialogPopup showCloseButton={false} className="max-w-[420px]">
          <DialogHeader>
            <DialogTitle className="text-[14px] font-medium">打开实盘交易开关？</DialogTitle>
            <DialogDescription className="text-[13px] leading-relaxed">
              打开后，实盘（含美分）账户可在顶部点击「开启实盘」并再次确认，下单将使用真实资金。
              风控上限、日亏限制和急停仍然生效。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter variant="bare">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setLiveConfirm(false)}
              className="text-[13px]"
            >
              取消
            </Button>
            <Button
              variant="destructive"
              size="sm"
              onClick={() => {
                setLiveConfirm(false);
                void setAllowLive(true);
              }}
              className="text-[13px]"
            >
              确认打开
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}

function AlertsSection() {
  const sound = useApp((s) => s.alertSound);
  const desktop = useApp((s) => s.alertDesktop);
  const tradeSound = useApp((s) => s.tradeSound);
  const setAlertPrefs = useApp((s) => s.setAlertPrefs);

  return (
    <>
      <Card
        title="提醒方式"
        description="价格告警、成交与平仓时在本机播放声音或弹桌面通知。"
      >
        <Row label="价格告警声音">
          <Toggle checked={sound} onChange={(value) => setAlertPrefs({ alertSound: value })} />
        </Row>
        <Row label="成交/平仓提示音">
          <Toggle
            checked={tradeSound}
            onChange={(value) => setAlertPrefs({ tradeSound: value })}
          />
        </Row>
        <Row label="桌面通知">
          <Toggle
            checked={desktop}
            onChange={(value) => setAlertPrefs({ alertDesktop: value })}
          />
        </Row>
      </Card>
      <Card
        title="推送通道"
        description="价格告警会同时推送到这些通道。密钥只保存在本机网关配置里，读取时不会回显。"
      >
        <AlertChannelsCard />
      </Card>
    </>
  );
}

const AI_GENERATION_DEFAULT: AiGeneration = {
  temperature: 0.4,
  maxTokens: 900,
  timeoutSeconds: 60,
  retries: 2,
};

const AI_KIND_OPTIONS: { value: AiKind; label: string }[] = [
  { value: 'day', label: '当日' },
  { value: 'week', label: '本周' },
  { value: 'month', label: '本月' },
  { value: 'quarter', label: '本季' },
  { value: 'trade', label: '单笔' },
  { value: 'replay', label: '回放' },
];

const AI_TASK_LABELS: Record<AiTask, string> = {
  review: '复盘 / 点评',
  chat: '复盘追问',
  rules: '规则候选',
  market: '盘面解读',
  precheck: '下单前检查',
  position: '持仓体检',
  alert: '告警解释',
  view: '行情研判',
  query: '自然语言查询',
  tag: '自动标签',
};

const AI_TASKS = Object.keys(AI_TASK_LABELS) as AiTask[];

function emptyAiPrompts(): AiPromptSettings {
  const empty = (): Record<AiKind, string> => ({
    day: '',
    week: '',
    month: '',
    quarter: '',
    trade: '',
    replay: '',
  });
  return { mode: 'append', extra: empty(), override: empty() };
}

function emptyAiRouting(): Record<AiTask, string> {
  return AI_TASKS.reduce(
    (acc, task) => ({ ...acc, [task]: 'default' }),
    {} as Record<AiTask, string>,
  );
}

function fmtAiTokens(value: number): string {
  return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}

function AiSection() {
  const [status, setStatus] = useState<AiStatus | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [provider, setProvider] = useState('anthropic');
  const [model, setModel] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [generation, setGeneration] = useState<AiGeneration>(AI_GENERATION_DEFAULT);
  const [profiles, setProfiles] = useState<AiProfile[]>([]);
  const [routing, setRouting] = useState<Record<AiTask, string>>(emptyAiRouting);
  const [prompts, setPrompts] = useState<AiPromptSettings>(emptyAiPrompts);
  const [promptKind, setPromptKind] = useState<AiKind>('day');
  const [includeNotes, setIncludeNotes] = useState(false);
  const [dailyTokens, setDailyTokens] = useState(0);
  const [profileName, setProfileName] = useState('');
  const [models, setModels] = useState<AiModel[]>([]);
  const [modelsMeta, setModelsMeta] = useState<{ fetchedAt: number; cached: boolean } | null>(
    null,
  );
  const [modelBusy, setModelBusy] = useState(false);
  const [modelNotice, setModelNotice] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<AiTestResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const apply = (next: AiStatus) => {
    setStatus(next);
    setEnabled(next.enabled);
    setProvider(next.provider);
    setModel(next.model);
    setBaseUrl(next.baseUrl);
    setGeneration(next.generation ?? AI_GENERATION_DEFAULT);
    setProfiles(next.profiles ?? []);
    setRouting({ ...emptyAiRouting(), ...(next.routing ?? {}) });
    setPrompts(next.prompts ?? emptyAiPrompts());
    setIncludeNotes(next.defaults?.includeNotes ?? false);
    setDailyTokens(next.budget?.dailyTokens ?? 0);
  };

  useEffect(() => {
    let alive = true;
    gateway
      .call<AiStatus>('ai.status')
      .then((next) => {
        if (alive) apply(next);
      })
      .catch((err) => {
        if (alive) setError(`读取失败：${(err as Error).message}`);
      });
    return () => {
      alive = false;
    };
  }, []);

  const save = async (extra: Record<string, unknown> = {}) => {
    setBusy(true);
    setError(null);
    setMessage(null);
    const profileMap: Record<string, Omit<AiProfile, 'name'>> = {};
    for (const item of profiles) {
      if (!item.name) continue;
      profileMap[item.name] = {
        provider: item.provider,
        model: item.model,
        baseUrl: item.baseUrl,
        generation: item.generation,
      };
    }
    try {
      const next = await gateway.call<AiStatus>('ai.settings.save', {
        enabled,
        provider,
        model,
        baseUrl,
        generation,
        profiles: profileMap,
        routing,
        prompts,
        defaults: { includeNotes },
        budget: { dailyTokens },
        ...extra,
      });
      apply(next);
      setApiKey('');
      setMessage('已保存');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const changeProvider = (id: string) => {
    setProvider(id);
    const found = status?.providers.find((item) => item.id === id);
    setModel(found?.defaultModel ?? '');
    setBaseUrl('');
    setModels([]);
    setModelsMeta(null);
    setTestResult(null);
    setModelNotice(
      status?.keys?.[id] || id === 'compatible'
        ? '点「刷新列表」加载可用模型'
        : '先保存该提供方的 Key，再刷新模型列表',
    );
  };

  const loadModels = async (refresh = false) => {
    setModelBusy(true);
    setModelNotice(null);
    try {
      const list = await gateway.call<AiModelList>('ai.models', {
        provider,
        baseUrl,
        refresh,
      });
      setModels(list.models);
      setModelsMeta({ fetchedAt: list.fetchedAt, cached: list.cached });
      if (list.models.length === 0) setModelNotice('列表为空，可手动输入模型名');
    } catch (err) {
      setModelNotice((err as Error).message);
    } finally {
      setModelBusy(false);
    }
  };

  const testConnection = async () => {
    setModelBusy(true);
    setError(null);
    try {
      const result = await gateway.call<AiTestResult>('ai.test', { provider, baseUrl });
      setTestResult(result);
    } catch (err) {
      setTestResult({
        ok: false,
        latencyMs: 0,
        count: 0,
        notice: (err as Error).message,
      });
    } finally {
      setModelBusy(false);
    }
  };

  const clearModels = async () => {
    try {
      await gateway.call('ai.modelsClear');
      setModels([]);
      setModelsMeta(null);
      setMessage('模型列表缓存已清除');
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const addProfile = () => {
    const name = profileName.trim();
    if (!name || name === 'default') {
      setError('档位名不能为空，也不能叫 default');
      return;
    }
    if (profiles.some((item) => item.name === name)) {
      setError('档位名已存在');
      return;
    }
    setProfiles([
      ...profiles,
      {
        name,
        provider,
        model,
        baseUrl,
        generation: { ...generation },
      },
    ]);
    setProfileName('');
    setError(null);
  };

  const updateProfile = (name: string, patch: Partial<AiProfile>) => {
    setProfiles(profiles.map((item) => (item.name === name ? { ...item, ...patch } : item)));
  };

  const removeProfile = (name: string) => {
    setProfiles(profiles.filter((item) => item.name !== name));
    setRouting((current) => {
      const next = { ...current };
      for (const task of AI_TASKS) {
        if (next[task] === name) next[task] = 'default';
      }
      return next;
    });
  };

  const promptMode = prompts.mode;
  const promptText = promptMode === 'append' ? prompts.extra[promptKind] : prompts.override[promptKind];
  const setPromptText = (value: string) => {
    const section = promptMode === 'append' ? 'extra' : 'override';
    setPrompts({
      ...prompts,
      [section]: { ...prompts[section], [promptKind]: value },
    });
  };

  const providerKeys = status?.keys ?? {};
  const hasKeyForProvider =
    providerKeys[provider] ?? (provider === status?.provider ? Boolean(status?.hasKey) : false);
  const modelOptions = models.length
    ? models
    : (status?.providers.find((item) => item.id === provider)?.defaultModel
        ? [{ id: status?.providers.find((item) => item.id === provider)?.defaultModel ?? '', label: '默认模型' }]
        : []);
  const usage = status?.usage;

  return (
    <>
      <Card
        title="AI 连接与模型"
        description="用你自己的 Key。默认关闭，关闭或没有 Key 时功能完全不可见；只发送聚合统计和你在面板里勾选的笔记，不含账户号、服务器、密码、截图。"
      >
        <Row label="启用" hint="关闭时交易数据完全不出本机">
          <Toggle checked={enabled} onChange={setEnabled} />
        </Row>
        <Row label="模型提供方">
          <Segmented
            value={provider}
            options={(status?.providers ?? [{ id: 'anthropic', label: 'Anthropic（Claude）' }]).map(
              (item) => ({ value: item.id, label: item.label }),
            )}
            onChange={changeProvider}
          />
        </Row>
        <Row
          label="模型"
          hint={
            modelsMeta
              ? `${models.length} 个可选模型 · ${modelsMeta.cached ? '来自缓存' : '刚刚获取'}`
              : '可从列表选择，也可以直接输入模型名'
          }
        >
          <div className="flex items-center gap-1.5">
            <Input
              value={model}
              onChange={(event) => setModel(event.target.value)}
              spellCheck={false}
              list="ai-model-options"
              className="w-56 font-mono text-[13px]"
              aria-label="模型名"
            />
            <datalist id="ai-model-options">
              {modelOptions.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.label}
                </option>
              ))}
            </datalist>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void loadModels(true)}
              disabled={modelBusy}
              aria-label="刷新模型列表"
            >
              <RefreshCw size={14} strokeWidth={1.5} className={cn(modelBusy && 'animate-spin')} />
              刷新
            </Button>
          </div>
        </Row>
        {modelNotice && (
          <div className="mb-2 rounded-lg border border-border bg-muted px-3 py-2 text-[11px] text-muted-foreground">
            {modelNotice}
          </div>
        )}
        <Row
          label="Base URL"
          hint={
            provider === 'compatible'
              ? 'OpenAI 兼容服务必填，例如 https://your-host/v1（仅本机可用 http://）'
              : '留空使用官方地址；只有走代理时才需要改（必须是 https://）'
          }
        >
          <Input
            value={baseUrl}
            onChange={(event) => setBaseUrl(event.target.value)}
            spellCheck={false}
            placeholder={provider === 'compatible' ? 'https://…/v1' : '默认'}
            className="w-56 font-mono text-[13px]"
            aria-label="Base URL"
          />
        </Row>
        <Row
          label="API Key"
          hint={
            hasKeyForProvider
              ? '这个提供方已保存 Key。留空表示不修改；Key 用 Windows DPAPI 加密，前端永远拿不到明文。'
              : '这个提供方还没有 Key。Key 用 Windows DPAPI 加密，只有本机当前用户能解密。'
          }
        >
          <div className="flex items-center gap-1.5">
            <Input
              type="password"
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value)}
              placeholder={hasKeyForProvider ? '已保存' : '粘贴 Key'}
              spellCheck={false}
              autoComplete="off"
              className="w-56 font-mono text-[13px]"
              aria-label="API Key"
            />
            <Button
              variant="outline"
              size="sm"
              onClick={() => void save({ apiKey, keyProvider: provider })}
              disabled={busy || !apiKey}
            >
              <KeyRound size={14} strokeWidth={1.5} />
              保存 Key
            </Button>
          </div>
        </Row>
        <Row label="测试连接" hint="只请求模型列表接口，不产生推理费用">
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => void testConnection()}
              disabled={modelBusy}
            >
              <RefreshCw size={14} strokeWidth={1.5} />
              测试
            </Button>
            {testResult && (
              <span
                className={cn(
                  'text-[11px]',
                  testResult.ok ? 'text-success-foreground' : 'text-warning-foreground',
                )}
              >
                {testResult.ok
                  ? `连接正常 · ${testResult.count} 个模型 · ${testResult.latencyMs}ms`
                  : testResult.notice}
              </span>
            )}
          </div>
        </Row>
      </Card>

      <Card
        title="生成参数"
        description="这些参数会随内容一起参与缓存判断；改动后旧复盘不会命中。"
      >
        <Row label="温度" hint="0–1，越低越稳定；复盘建议 0.3–0.5">
          <Input
            type="number"
            min={0}
            max={1}
            step={0.05}
            value={generation.temperature}
            onChange={(event) =>
              setGeneration({ ...generation, temperature: Number(event.target.value) })
            }
            className="w-24 font-mono text-[13px]"
            aria-label="温度"
          />
        </Row>
        <Row label="最大输出 tokens" hint="200–2000">
          <Input
            type="number"
            min={200}
            max={2000}
            step={50}
            value={generation.maxTokens}
            onChange={(event) =>
              setGeneration({ ...generation, maxTokens: Number(event.target.value) })
            }
            className="w-24 font-mono text-[13px]"
            aria-label="最大输出 tokens"
          />
        </Row>
        <Row label="超时（秒）" hint="15–120；网关命令超时会同步放宽">
          <Input
            type="number"
            min={15}
            max={120}
            step={5}
            value={generation.timeoutSeconds}
            onChange={(event) =>
              setGeneration({ ...generation, timeoutSeconds: Number(event.target.value) })
            }
            className="w-24 font-mono text-[13px]"
            aria-label="超时秒数"
          />
        </Row>
        <Row label="失败重试" hint="0–3；只对 429 / 5xx 重试">
          <Input
            type="number"
            min={0}
            max={3}
            value={generation.retries}
            onChange={(event) =>
              setGeneration({ ...generation, retries: Number(event.target.value) })
            }
            className="w-24 font-mono text-[13px]"
            aria-label="失败重试次数"
          />
        </Row>
        <Row label="默认附带笔记" hint="复盘面板里仍可逐次关闭；笔记会截断到 500 字/条">
          <Toggle checked={includeNotes} onChange={setIncludeNotes} />
        </Row>
        <Row label="每日 token 上限" hint="0 表示不限；超过后当天不再生成，但缓存仍可查看">
          <Input
            type="number"
            min={0}
            step={1000}
            value={dailyTokens}
            onChange={(event) => setDailyTokens(Number(event.target.value))}
            className="w-32 font-mono text-[13px]"
            aria-label="每日 token 上限"
          />
        </Row>
      </Card>

      <Card
        title="模型档位与任务路由"
        description="复盘用强模型，实时检查用快速模型；每个档位可以换提供方，Key 按提供方分别保存。"
      >
        <div className="space-y-3">
          {profiles.length === 0 && (
            <div className="text-[11px] text-muted-foreground">
              还没有独立档位。下面所有任务都使用默认档。
            </div>
          )}
          {profiles.map((item) => (
            <div key={item.name} className="rounded-lg border border-border p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="min-w-16 text-[13px] font-medium">{item.name}</span>
                <Select
                  value={item.provider}
                  onValueChange={(value) => {
                    if (value) updateProfile(item.name, { provider: value });
                  }}
                >
                  <SelectTrigger className="w-36 text-[11px]">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectPopup>
                    {(status?.providers ?? []).map((option) => (
                      <SelectItem key={option.id} value={option.id}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <Input
                  value={item.model}
                  onChange={(event) => updateProfile(item.name, { model: event.target.value })}
                  className="w-48 font-mono text-[11px]"
                  aria-label={`${item.name} 模型`}
                />
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => removeProfile(item.name)}
                  aria-label={`删除档位 ${item.name}`}
                >
                  <Trash2 size={13} strokeWidth={1.5} />
                </Button>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                <span>温度</span>
                <Input
                  type="number"
                  min={0}
                  max={1}
                  step={0.05}
                  value={item.generation.temperature}
                  onChange={(event) =>
                    updateProfile(item.name, {
                      generation: { ...item.generation, temperature: Number(event.target.value) },
                    })
                  }
                  className="w-16 font-mono text-[11px]"
                />
                <span>最大输出</span>
                <Input
                  type="number"
                  min={200}
                  max={2000}
                  step={50}
                  value={item.generation.maxTokens}
                  onChange={(event) =>
                    updateProfile(item.name, {
                      generation: { ...item.generation, maxTokens: Number(event.target.value) },
                    })
                  }
                  className="w-20 font-mono text-[11px]"
                />
                <span>超时</span>
                <Input
                  type="number"
                  min={15}
                  max={120}
                  step={5}
                  value={item.generation.timeoutSeconds}
                  onChange={(event) =>
                    updateProfile(item.name, {
                      generation: {
                        ...item.generation,
                        timeoutSeconds: Number(event.target.value),
                      },
                    })
                  }
                  className="w-16 font-mono text-[11px]"
                />
                <span>重试</span>
                <Input
                  type="number"
                  min={0}
                  max={3}
                  value={item.generation.retries}
                  onChange={(event) =>
                    updateProfile(item.name, {
                      generation: { ...item.generation, retries: Number(event.target.value) },
                    })
                  }
                  className="w-14 font-mono text-[11px]"
                />
              </div>
            </div>
          ))}
          <div className="flex flex-wrap items-center gap-2">
            <Input
              value={profileName}
              onChange={(event) => setProfileName(event.target.value)}
              placeholder="新档位名，例如 fast"
              className="w-40 text-[11px]"
              aria-label="新档位名"
            />
            <Button variant="outline" size="sm" onClick={addProfile}>
              添加档位
            </Button>
          </div>
        </div>
        <div className="mt-4 space-y-2">
          {AI_TASKS.map((task) => (
            <div key={task} className="flex items-center justify-between gap-3">
              <span className="text-[13px] text-foreground">{AI_TASK_LABELS[task]}</span>
              <Select
                value={routing[task]}
                onValueChange={(value) => {
                  if (value) setRouting({ ...routing, [task]: value });
                }}
              >
                <SelectTrigger className="w-36 text-[11px]">
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="default">默认档</SelectItem>
                  {profiles.map((item) => (
                    <SelectItem key={item.name} value={item.name}>
                      {item.name}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          ))}
        </div>
      </Card>

      <Card
        title="提示词"
        description="默认模板保证三节结构与安全边界；你可以追加要求，高级模式才替换正文。改成空值即恢复默认。"
      >
        <Row label="复盘类型">
          <Segmented value={promptKind} options={AI_KIND_OPTIONS} onChange={setPromptKind} />
        </Row>
        <Row
          label="编辑方式"
          hint="追加：保留默认模板，只在末尾加要求；替换：用你的文字替换默认正文，安全前缀仍保留"
        >
          <Segmented
            value={promptMode}
            options={[
              { value: 'append', label: '追加要求' },
              { value: 'replace', label: '完全替换' },
            ]}
            onChange={(value) => setPrompts({ ...prompts, mode: value })}
          />
        </Row>
        <div className="border-t border-border/70 pt-3.5">
          <Textarea
            value={promptText}
            onChange={(event) => setPromptText(event.target.value)}
            rows={5}
            maxLength={2000}
            placeholder="例如：多引用规则名；语气直接，不要客套；重点讲仓位与止损。"
            className="text-[13px] [&_textarea]:min-h-24 [&_textarea]:resize-y [&_textarea]:leading-relaxed"
            aria-label="提示词"
          />
          <div className="mt-2 flex items-center justify-between text-[11px] text-muted-foreground">
            <span>{promptText.length} / 2000 字</span>
            <Button
              variant="ghost"
              size="xs"
              onClick={() => setPromptText('')}
              className="text-[11px] font-normal"
            >
              恢复默认
            </Button>
          </div>
          <details className="mt-2 text-[11px] text-muted-foreground">
            <summary className="cursor-pointer select-none hover:text-foreground">
              查看默认模板
            </summary>
            <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap rounded-md border border-border/60 bg-muted/50 p-2 font-mono text-[11px] leading-relaxed">
              {status?.promptTemplates?.[promptKind] ?? ''}
            </pre>
          </details>
        </div>
      </Card>

      <Card title="用量与诊断" description="只统计本机实际调用；缓存命中不产生费用。">
        <div className="grid grid-cols-2 gap-3">
          <div className="rounded-lg border border-border px-3 py-2">
            <div className="text-[11px] text-muted-foreground">本月</div>
            <div className="num mt-1 font-mono text-[16px]">
              {fmtAiTokens(usage?.month.tokens ?? 0)}
            </div>
            <div className="mt-1 text-[11px] text-muted-foreground">
              入 {fmtAiTokens(usage?.month.input ?? 0)} / 出 {fmtAiTokens(usage?.month.output ?? 0)} ·{' '}
              {usage?.month.calls ?? 0} 次
            </div>
          </div>
          <div className="rounded-lg border border-border px-3 py-2">
            <div className="text-[11px] text-muted-foreground">今日</div>
            <div className="num mt-1 font-mono text-[16px]">
              {fmtAiTokens(usage?.today.tokens ?? 0)}
            </div>
            <div className="mt-1 text-[11px] text-muted-foreground">
              {usage?.today.calls ?? 0} 次 · 上限 {dailyTokens > 0 ? fmtAiTokens(dailyTokens) : '不限'}
            </div>
          </div>
        </div>
        {usage && usage.tasks.length > 0 && (
          <div className="mt-3 space-y-1 text-[11px] text-muted-foreground">
            {usage.tasks.map((item) => (
              <div key={item.task} className="flex items-center justify-between">
                <span>{AI_TASK_LABELS[item.task as AiTask] ?? item.task}</span>
                <span className="num font-mono">
                  {fmtAiTokens(item.input + item.output)} · {item.calls} 次
                </span>
              </div>
            ))}
          </div>
        )}
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => void clearModels()}>
            <Trash2 size={14} strokeWidth={1.5} />
            清除模型列表缓存
          </Button>
          <span className="text-[11px] text-muted-foreground">
            复盘缓存可在复盘面板的「清除缓存」逐条清理。
          </span>
        </div>
      </Card>

      <Card title="保存" description="切换提供方、模型或提示词后需要保存；勾选启用前必须先保存 Key。">
        <div className="flex flex-wrap items-center gap-2">
          <Button onClick={() => void save()} disabled={busy} size="sm">
            <Save size={14} strokeWidth={1.5} />
            {busy ? '保存中…' : '保存设置'}
          </Button>
          {hasKeyForProvider && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => void save({ apiKey: '', keyProvider: provider, enabled: false })}
              disabled={busy}
            >
              <Trash2 size={14} strokeWidth={1.5} />
              清除该提供方 Key
            </Button>
          )}
          {message && <span className="text-[11px] text-success-foreground">{message}</span>}
        </div>
        {error && <div className="mt-3 text-[11px] text-warning-foreground">{error}</div>}
        <div className="mt-4 space-y-1 text-[11px] leading-relaxed text-muted-foreground">
          <div>· 每次生成前可以在复盘面板展开「将发送哪些字段」预览。</div>
          <div>· 笔记默认不发，必须勾选才会带上，并截断到 500 字/条。</div>
          <div>· 输出只作建议，不写回交易数据，也不影响下单。</div>
        </div>
      </Card>
    </>
  );
}

function UpdatesSection() {
  const health = useApp((s) => s.health);
  const available = isUpdateUiAvailable();

  return (
    <>
      <Card title="版本" description="桌面版通过 GitHub Releases 检查更新。">
        <Row label="网关版本">
          <span className="font-mono text-[13px] text-foreground/82">v{health?.version ?? '—'}</span>
        </Row>
        <Row label="手动检查">
          <Button
            variant="outline"
            size="sm"
            onClick={() => void checkForUpdates(true)}
            disabled={!available}
            className="text-[13px] font-normal"
          >
            <RefreshCw size={14} strokeWidth={1.5} />
            检查更新
          </Button>
        </Row>
      </Card>

      {!available && (
        <Card
          title="开发模式"
          description="当前在浏览器里运行，更新功能只在 Tauri 桌面版可用。"
        >
          <div className="text-[13px] text-muted-foreground">打包后的桌面版会自动显示更新提示。</div>
        </Card>
      )}
    </>
  );
}

function AboutSection() {
  const health = useApp((s) => s.health);
  const account = health?.account;
  const terminal = health?.terminal;

  return (
    <>
      <Card title="连接" description="显示当前终端与账户连接状态，切换账户在顶部账户菜单。">
        <Row label="网关">
          <StatusPill ok={!!health?.connected} label={health?.connected ? '已连接' : '未连接'} />
        </Row>
        <Row label="终端">
          <span className="text-[13px] text-muted-foreground">
            {terminal ? `${terminal.company} · ${terminal.name} (build ${terminal.build})` : '未连接'}
          </span>
        </Row>
        <Row label="账户类型">
          <span className="text-[13px] text-foreground">
            {account?.accountType === 'real'
              ? '实盘'
              : account?.accountType === 'demo'
                ? '模拟'
                : '—'}
          </span>
        </Row>
        <Row label="交易模式">
          <span className="text-[13px] text-foreground">
            {health?.tradeMode === 'readonly'
              ? '实盘未开启'
              : health?.tradeMode === 'demo'
                ? '模拟交易'
                : '实盘交易'}
          </span>
        </Row>
      </Card>

      <Card title="本机数据" description="以下内容只保存在本机，不会上传。">
        <Row label="交易日志与截图">
          <span className="font-mono text-[11px] text-muted-foreground">gateway/data（截图按账户号分目录）</span>
        </Row>
        <Row label="账户凭据">
          <span className="font-mono text-[11px] text-muted-foreground">
            gateway/data/credentials.json（DPAPI）
          </span>
        </Row>
        <Row label="审计日志">
          <span className="font-mono text-[11px] text-muted-foreground">gateway/audit</span>
        </Row>
        <Row label="风控配置">
          <span className="font-mono text-[11px] text-muted-foreground">gateway/config.json</span>
        </Row>
      </Card>

      <Card title="快捷键">
        <div className="grid grid-cols-[64px_1fr] gap-x-3 gap-y-2.5 text-[13px]">
          <Kbd>B</Kbd>
          <span className="text-muted-foreground">建立买入市价草稿</span>
          <Kbd>S</Kbd>
          <span className="text-muted-foreground">建立卖出市价草稿</span>
          <Kbd>Esc</Kbd>
          <span className="text-muted-foreground">关闭弹窗 / 清除划线草稿</span>
          <Kbd>{modKey('K')}</Kbd>
          <span className="text-muted-foreground">打开命令面板</span>
          <Kbd>{modKey(',')}</Kbd>
          <span className="text-muted-foreground">打开设置</span>
          <Kbd>{modKey('\\')}</Kbd>
          <span className="text-muted-foreground">折叠 / 展开交易台左侧行情列</span>
          <Kbd>{modKey('J')}</Kbd>
          <span className="text-muted-foreground">折叠 / 展开交易台底部订单托盘</span>
          <Kbd>Shift</Kbd>
          <span className="text-muted-foreground">拖动价格时吸附整数点位</span>
        </div>
      </Card>
    </>
  );
}

/**
 * Pine 脚本（实验）。
 *
 * 粘贴 TradingView 的原生 indicator 源码，保存后由 Piner 在本地执行。
 * 指标元信息只在图表创建时生成，所以保存/删除脚本后要刷新一次图表。
 */
function PineSection() {
  const notify = useApp((s) => s.notify);
  const [scripts, setScripts] = useState<PineScriptRecord[]>(() => readPineScripts());
  const [source, setSource] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    const refresh = () => setScripts(readPineScripts());
    window.addEventListener('mytrade:pine-scripts', refresh);
    return () => window.removeEventListener('mytrade:pine-scripts', refresh);
  }, []);

  const save = async () => {
    if (busy || !source.trim()) return;
    setBusy(true);
    setMessage(null);
    try {
      const record = await savePineScript(source);
      setSource('');
      setMessage({
        ok: true,
        text: `已保存「${record.title}」，${
          record.plots.length > 0
            ? `${record.plots.length} 条曲线`
            : '仅绘图对象（box/label/table）'
        }。刷新图表后，在图表指标里搜索该名称添加。${
          record.warning ? `（${record.warning}）` : ''
        }`,
      });
      notify('success', `Pine 脚本「${record.title}」已保存`);
    } catch (error) {
      setMessage({ ok: false, text: (error as Error)?.message || '保存失败' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Card
        title="Pine 脚本（实验）"
        description="在本地运行原生 Pine v5/v6 indicator 脚本，行情只来自当前 MT5 网关。"
      >
        <div className="space-y-2 text-[13px] leading-relaxed text-muted-foreground">
          <p>
            支持 plot / hline 折线、ta.*、input.* 和常用逻辑；暂不支持 plotshape、bgcolor、
            绘图对象（box/line/label）、strategy 和外部数据源，计算结果也不保证与
            TradingView 完全一致。
          </p>
          <p>保存或删除脚本后需要刷新图表：指标元信息只在图表创建时生成。</p>
        </div>
        <Textarea
          value={source}
          onChange={(event) => setSource(event.target.value)}
          spellCheck={false}
          placeholder={'//@version=6\nindicator("EMA 示例", overlay=true)\nlen = input.int(20, "长度")\nplot(ta.ema(close, len), "EMA", color=color.orange)'}
          aria-label="Pine 脚本源码"
          className="mt-4 font-mono text-[13px] leading-relaxed [&_textarea]:h-56 [&_textarea]:resize-y"
        />
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            onClick={() => void save()}
            disabled={busy || !source.trim()}
            className="text-[13px]"
          >
            {busy ? '解析中…' : '保存脚本'}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setSource('')}
            className="text-[13px] font-normal text-muted-foreground"
          >
            清空
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => window.location.reload()}
            className="ml-auto text-[13px] font-normal"
          >
            <RefreshCw size={14} strokeWidth={1.5} />
            刷新图表
          </Button>
        </div>
        {message && (
          <div
            className={clsx(
              'mt-3 rounded-lg px-3 py-2 text-[11px] leading-relaxed',
              message.ok
                ? 'bg-success/10 text-success-foreground'
                : 'bg-destructive/10 text-destructive-foreground',
            )}
          >
            {message.text}
          </div>
        )}
        <p className="mt-4 text-[11px] leading-relaxed text-muted-foreground">
          Piner 是独立的第三方运行时（AGPL-3.0），与 TradingView 无关联；
          对外分发此功能前需要确认授权方式。
        </p>
      </Card>

      <Card
        title="已保存的脚本"
        description="在图表「指标」窗口搜索脚本名称即可添加；删除后已添加的指标会失效。"
      >
        {scripts.length === 0 ? (
          <p className="text-[13px] text-muted-foreground">还没有保存的脚本。</p>
        ) : (
          <div className="divide-y divide-border/70">
            {scripts.map((script) => (
              <div key={script.id} className="flex items-center gap-3 py-3 first:pt-0 last:pb-0">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] text-foreground">{script.title}</div>
                  <div className="mt-1 text-[11px] text-muted-foreground">
                    {script.plots.length} 条曲线 · {script.inputs.length} 个参数
                    {script.warning ? ` · ${script.warning}` : ''}
                  </div>
                </div>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  onClick={() => {
                    deletePineScript(script.id);
                    notify('success', `已删除「${script.title}」，刷新图表后生效`);
                  }}
                  title="删除脚本"
                  className="text-muted-foreground hover:text-destructive-foreground"
                >
                  <Trash2 size={14} strokeWidth={1.5} />
                </Button>
              </div>
            ))}
          </div>
        )}
      </Card>
    </>
  );
}
