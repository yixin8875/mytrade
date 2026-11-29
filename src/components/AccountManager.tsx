import {
  cloneElement,
  isValidElement,
  useEffect,
  useId,
  useState,
  type ReactNode,
} from 'react';
import { clsx } from 'clsx';
import {
  KeyRound,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import {
  Card as CossCard,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import { Field as FieldRoot, FieldDescription, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { GatewayRequestError, gateway } from '../gateway/client';
import { useApp } from '../store/useApp';
import type {
  AccountMutationResult,
  AccountOption,
  GatewayHealth,
  JournalBackfillProgress,
  SwitchAccountResult,
} from '../gateway/types';

type Draft = {
  id?: string;
  label: string;
  login: string;
  server: string;
  terminalPath: string;
  password: string;
  clearPassword: boolean;
};

function newDraft(active: AccountOption | null): Draft {
  return {
    label: '',
    login: '',
    server: active?.server ?? '',
    terminalPath: active?.terminalPath ?? '',
    password: '',
    clearPassword: false,
  };
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  const id = useId();
  const control = isValidElement<{ id?: string }>(children)
    ? cloneElement(children, { id })
    : children;
  return (
    <FieldRoot className="block">
      <FieldLabel
        htmlFor={id}
        className="mb-1.5 text-[11px] font-normal text-foreground/82"
      >
        {label}
      </FieldLabel>
      {control}
      {hint && (
        <FieldDescription className="mt-1.5 text-[11px] leading-relaxed">
          {hint}
        </FieldDescription>
      )}
    </FieldRoot>
  );
}

function Section({
  title,
  description,
  icon,
  action,
  children,
  footer,
}: {
  title: string;
  description?: string;
  icon?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <CossCard className="mb-4 gap-0 p-5">
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3 p-0">
        <div className="min-w-0">
          <CardTitle className="flex items-center gap-2 font-sans text-[13px] font-semibold leading-normal text-card-foreground">
            {icon}
            {title}
          </CardTitle>
          {description && (
            <CardDescription className="mt-1.5 max-w-[620px] text-[12px] leading-relaxed">
              {description}
            </CardDescription>
          )}
        </div>
        {action}
      </CardHeader>
      <div className="mt-5">{children}</div>
      {footer}
    </CossCard>
  );
}

/** 设置页的 MT5 账户管理：凭证自动登录、增删改与切换 */
export function AccountManager() {
  const conn = useApp((s) => s.conn);
  const health = useApp((s) => s.health);
  const positions = useApp((s) => s.positions);
  const notify = useApp((s) => s.notify);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [backfill, setBackfill] = useState<JournalBackfillProgress | null>(null);

  const accounts = health?.accounts ?? [];
  const currentLogin = health?.account?.login ?? 0;
  const activeId = health?.activeAccountId ?? '';
  const active = accounts.find((item) => item.id === activeId) ?? accounts[0] ?? null;
  const editing = draft?.id ? accounts.find((item) => item.id === draft.id) ?? null : null;
  const gatewayOnline = conn === 'open';
  const error = health?.lastError;

  const applyHealth = (next: GatewayHealth) => {
    const state = useApp.getState();
    state.setHealth(next);
    state.setAccount(next.account);
  };

  const refresh = async () => {
    try {
      const next = await gateway.call<GatewayHealth>('system.health');
      applyHealth(next);
    } catch {
      /* 网关离线时保留旧列表 */
    }
  };

  const afterMutation = () => {
    window.dispatchEvent(new Event('mytrade:account-switched'));
  };

  useEffect(() => {
    if (!gatewayOnline || !currentLogin) return;
    let alive = true;
    gateway
      .call<JournalBackfillProgress>('journal.backfill.status', { login: currentLogin })
      .then((next) => {
        if (alive) setBackfill(next);
      })
      .catch(() => {
        /* 旧网关没有回填接口时静默跳过 */
      });
    const off = gateway.on('journalBackfill', (data) => {
      const event = data as JournalBackfillProgress;
      if (event.login === currentLogin) setBackfill(event);
    });
    return () => {
      alive = false;
      off();
    };
  }, [gatewayOnline, currentLogin]);

  const startBackfill = async (item: AccountOption) => {
    setBusy('backfill');
    try {
      const next = await gateway.call<JournalBackfillProgress>(
        'journal.backfill.start',
        { login: item.login },
        30_000,
      );
      setBackfill(next);
      notify('success', `已开始回填 ${item.label} 的历史`);
    } catch (error) {
      notify('error', (error as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const cancelBackfill = async () => {
    try {
      const next = await gateway.call<JournalBackfillProgress>(
        'journal.backfill.cancel',
        { login: currentLogin },
      );
      setBackfill(next);
    } catch (error) {
      notify('error', (error as Error).message);
    }
  };

  const save = async () => {
    if (!draft) return;
    const login = Number(draft.login);
    if (!Number.isInteger(login) || login <= 0) {
      notify('error', '请输入有效的 MT5 登录号');
      return;
    }
    if (!draft.label.trim()) {
      notify('error', '请输入账户名称');
      return;
    }
    if (!draft.server.trim()) {
      notify('error', '请输入服务器名');
      return;
    }
    if (!draft.terminalPath.trim()) {
      notify('error', '请输入 MT5 终端路径');
      return;
    }

    setBusy('save');
    try {
      const params: Record<string, unknown> = {
        label: draft.label.trim(),
        login,
        server: draft.server.trim(),
        terminalPath: draft.terminalPath.trim(),
      };
      if (draft.password) params.password = draft.password;
      if (draft.clearPassword) params.clearPassword = true;

      const result = draft.id
        ? await gateway.call<AccountMutationResult>(
            'accounts.update',
            { id: draft.id, ...params },
            90_000,
          )
        : await gateway.call<AccountMutationResult>('accounts.create', params);
      applyHealth(result.health);
      setDraft(null);
      notify('success', draft.id ? '账户已保存' : '账户已添加');
      afterMutation();
    } catch (error) {
      const failure = error as GatewayRequestError;
      if (failure.code === 'ACCOUNT_RECONNECT_FAILED') {
        const detail = failure.detail as { health?: GatewayHealth } | undefined;
        if (detail?.health) applyHealth(detail.health);
        else await refresh();
        setDraft(null);
        afterMutation();
      }
      notify('error', failure.message);
    } finally {
      setBusy(null);
    }
  };

  const switchTo = async (item: AccountOption) => {
    if (item.id === activeId) return;
    if (positions.length > 0) {
      const ok = window.confirm(
        `当前账户还有 ${positions.length} 个持仓。切换后移动止损和自动保本将停止管理这些仓位，` +
          '持仓仍会留在 MT5。继续切换？',
      );
      if (!ok) return;
    }
    setBusy(`switch:${item.id}`);
    try {
      const result = await gateway.call<SwitchAccountResult>(
        'account.switch',
        { id: item.id, force: true },
        90_000,
      );
      const state = useApp.getState();
      state.resetForAccountSwitch();
      applyHealth(result.health);
      if (result.account) state.setAccount(result.account);
      notify('success', `已切换到 ${item.label}${item.login ? ` (${item.login})` : ''}`);
    } catch (error) {
      const failure = error as GatewayRequestError;
      await refresh();
      notify('error', failure.message);
    } finally {
      afterMutation();
      setBusy(null);
    }
  };

  const remove = async (item: AccountOption) => {
    if (
      !window.confirm(
        `删除账户「${item.label}」？本机保存的密码也会一起清除，交易日志与历史数据不会删除。`,
      )
    ) {
      return;
    }
    setBusy(`delete:${item.id}`);
    try {
      const result = await gateway.call<AccountMutationResult>('accounts.delete', { id: item.id });
      applyHealth(result.health);
      setDraft(null);
      notify('success', `已删除账户 ${item.label}`);
      afterMutation();
    } catch (error) {
      notify('error', (error as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <Section
        title="MT5 账户"
        description="保存登录号、服务器和密码后，网关会在启动或切换账户时自动登录 MT5。修改当前账户的连接信息或密码会立即重新连接。"
        action={
          <div className="flex shrink-0 items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => void refresh()}
              disabled={!gatewayOnline}
              className="text-[12px] font-normal"
            >
              <RefreshCw size={14} strokeWidth={1.5} />
              刷新
            </Button>
            <Button
              size="sm"
              onClick={() => setDraft(newDraft(active))}
              disabled={!gatewayOnline}
              className="text-[12px]"
            >
              <Plus size={14} strokeWidth={1.5} />
              添加账户
            </Button>
          </div>
        }
      >
        {error && (
          <div
            className={clsx(
              'rounded-lg border px-3 py-2 text-[11px] leading-relaxed',
              error.code === 'AUTH_FAILED'
                ? 'border-destructive/30 bg-destructive/10 text-destructive-foreground'
                : 'border-warning/30 bg-warning/10 text-warning-foreground',
            )}
          >
            {error.message}
          </div>
        )}

        {draft && (
          <CossCard className="mt-4 gap-0 rounded-xl border-border bg-muted/60 p-4">
            <div className="flex items-center justify-between">
              <div className="text-[13px] font-medium text-foreground">
                {draft.id ? `编辑账户 · ${editing?.label ?? draft.label}` : '添加 MT5 账户'}
              </div>
              <Button
                variant="ghost"
                size="icon-xs"
                onClick={() => setDraft(null)}
                title="关闭"
                aria-label="关闭"
                className="text-muted-foreground"
              >
                <X size={14} strokeWidth={1.5} />
              </Button>
            </div>

            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <Field label="账户名称" hint="只用于界面显示，例如「主账户」「模拟 B」">
                <Input
                  autoFocus
                  maxLength={40}
                  value={draft.label}
                  placeholder="主账户"
                  onChange={(event) => setDraft({ ...draft, label: event.target.value })}
                  className="text-[12px]"
                />
              </Field>
              <Field label="MT5 登录号">
                <Input
                  type="number"
                  min={1}
                  value={draft.login}
                  placeholder="10000001"
                  onChange={(event) => setDraft({ ...draft, login: event.target.value })}
                  className="font-mono text-[12px]"
                />
              </Field>
              <Field label="服务器" hint="必须与 MT5 登录窗口里的服务器名一致">
                <Input
                  value={draft.server}
                  placeholder="Broker-Demo"
                  onChange={(event) => setDraft({ ...draft, server: event.target.value })}
                  className="text-[12px]"
                />
              </Field>
              <Field label="终端路径" hint="通常以 terminal64.exe 结尾">
                <Input
                  value={draft.terminalPath}
                  placeholder="C:\\Program Files\\MetaTrader 5\\terminal64.exe"
                  onChange={(event) => setDraft({ ...draft, terminalPath: event.target.value })}
                  className="font-mono text-[11px]"
                />
              </Field>
            </div>

            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <Field
                label={draft.id ? '密码（留空不修改）' : '密码（留空则使用终端已登录账户）'}
                hint={
                  draft.id && editing?.hasPassword
                    ? '本机已保存密码，输入新密码可覆盖'
                    : '密码经 Windows DPAPI 加密保存，不会写入 config.json'
                }
              >
                <Input
                  type="password"
                  autoComplete="new-password"
                  value={draft.password}
                  disabled={draft.clearPassword}
                  placeholder={editing?.hasPassword ? '••••••••' : 'MT5 登录密码'}
                  onChange={(event) => setDraft({ ...draft, password: event.target.value })}
                  className={cn('text-[12px]', draft.clearPassword && 'opacity-40')}
                />
              </Field>
              <div className="flex items-end pb-1">
                {draft.id && editing?.hasPassword ? (
                  <label className="flex items-center gap-2 text-[11px] text-muted-foreground">
                    <Checkbox
                      checked={draft.clearPassword}
                      onCheckedChange={(checked) =>
                        setDraft({
                          ...draft,
                          clearPassword: checked,
                          password: checked ? '' : draft.password,
                        })
                      }
                      aria-label="清除已保存的密码"
                    />
                    清除已保存的密码
                  </label>
                ) : (
                  <span className="text-[11px] leading-relaxed text-muted-foreground">
                    同一终端可以配置多个登录号；切换时 MT5 会退出当前账户并登录目标账户。
                  </span>
                )}
              </div>
            </div>

            <div className="mt-4 flex items-center gap-2">
              <Button
                size="sm"
                onClick={() => void save()}
                loading={busy === 'save'}
                className="text-[12px]"
              >
                保存
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setDraft(null)}
                className="text-[12px] font-normal"
              >
                取消
              </Button>
              <span className="ml-auto text-[11px] text-muted-foreground/60">
                保存后如需使用新账户，请在列表里点「使用」。
              </span>
            </div>
          </CossCard>
        )}

        <div className="mt-4 divide-y divide-border/70 border-t border-border">
          {accounts.length === 0 && (
            <div className="py-8 text-center text-[12px] leading-relaxed text-muted-foreground">
              没有读取到账户信息。
              <br />
              请确认网关已启动；升级后需要重启一次网关。
            </div>
          )}
          {accounts.map((item) => {
            const current = item.id === activeId;
            const rowBusy = busy === `switch:${item.id}` || busy === `delete:${item.id}`;
            return (
              <div key={item.id} className="flex flex-wrap items-start gap-3 py-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2.5">
                    <span className="text-[13px] font-medium text-foreground">{item.label}</span>
                    {current && (
                      <span className="inline-flex items-center gap-1 text-[11px] text-brand">
                        <span className="h-1.5 w-1.5 rounded-full bg-brand" />
                        当前
                      </span>
                    )}
                    {item.hasPassword ? (
                      <span className="inline-flex items-center gap-1 text-[11px] text-success-foreground">
                        <ShieldCheck size={12} strokeWidth={1.5} />
                        自动登录
                      </span>
                    ) : (
                      <span className="text-[11px] text-muted-foreground/60">终端登录</span>
                    )}
                    {item.connected && (
                      <span className="flex items-center gap-1 text-[11px] text-success-foreground">
                        <span className="h-1.5 w-1.5 rounded-full bg-success" />
                        已连接
                      </span>
                    )}
                  </div>
                  <div className="mt-1 font-mono text-[11px] text-muted-foreground">
                    {item.login || '未设置登录号'}
                    {item.server ? ` · ${item.server}` : ' · 未设置服务器'}
                  </div>
                  <div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground/60">
                    {item.terminalPath || '未设置终端路径'}
                  </div>
                  {current && backfill && (backfill.running || backfill.written > 0 || backfill.error) && (
                    <div
                      className={cn(
                        'mt-1 text-[11px] leading-relaxed',
                        backfill.error ? 'text-destructive-foreground' : 'text-muted-foreground',
                      )}
                    >
                      {backfill.running
                        ? `回填 ${backfill.from ?? '—'} → ${backfill.to ?? '—'} · 已写入 ${backfill.written} 笔`
                        : backfill.error
                          ? `回填失败：${backfill.error}`
                          : `历史回填完成 · 新增 ${backfill.written} 笔`}
                      {backfill.running && (
                        <Button
                          variant="ghost"
                          size="xs"
                          onClick={() => void cancelBackfill()}
                          className="ml-1 h-5 px-1 text-[11px] font-normal text-muted-foreground"
                        >
                          暂停
                        </Button>
                      )}
                    </div>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {current && item.login > 0 && (
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={() => void startBackfill(item)}
                      disabled={!gatewayOnline || !!busy || !!backfill?.running}
                      className="text-[11px] font-normal"
                      title="从当前时间向前按 90 天分段回填；只在当前账户上执行"
                    >
                      {backfill?.running ? '回填中…' : '同步历史'}
                    </Button>
                  )}
                  <Button
                    variant={current ? 'ghost' : 'outline'}
                    size="xs"
                    onClick={() => void switchTo(item)}
                    disabled={current || !gatewayOnline || !!busy}
                    className={cn(
                      'text-[11px] font-normal',
                      current && 'text-muted-foreground/60',
                    )}
                  >
                    {busy === `switch:${item.id}` ? '切换中…' : current ? '使用中' : '使用'}
                  </Button>
                  <Button
                    variant="outline"
                    size="icon-sm"
                    onClick={() =>
                      setDraft({
                        id: item.id,
                        label: item.label,
                        login: item.login ? String(item.login) : '',
                        server: item.server,
                        terminalPath: item.terminalPath ?? '',
                        password: '',
                        clearPassword: false,
                      })
                    }
                    disabled={!gatewayOnline || !!busy}
                    title="编辑账户"
                    aria-label="编辑账户"
                    className="text-muted-foreground"
                  >
                    <Pencil size={13} strokeWidth={1.5} />
                  </Button>
                  <Button
                    variant="outline"
                    size="icon-sm"
                    onClick={() => void remove(item)}
                    disabled={current || accounts.length <= 1 || !gatewayOnline || !!busy}
                    title={current ? '请先切换到其他账户再删除' : '删除账户'}
                    aria-label={current ? '请先切换到其他账户再删除' : '删除账户'}
                    className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive-foreground"
                  >
                    {rowBusy && busy?.startsWith('delete:') ? (
                      <Loader2 size={13} className="animate-spin" />
                    ) : (
                      <Trash2 size={13} strokeWidth={1.5} />
                    )}
                  </Button>
                </div>
              </div>
            );
          })}
        </div>

        <div className="mt-4 text-[11px] leading-relaxed text-muted-foreground/60">
          顶部账户菜单也可快速切换。账户列表写入 gateway/config.json；密码单独保存到
          gateway/data/credentials.json，仅当前 Windows 用户可解密。
        </div>
      </Section>

      <Section
        title="自动登录说明"
        icon={<KeyRound size={16} strokeWidth={1.5} className="text-muted-foreground" />}
      >
        <ul className="space-y-2 text-[12px] leading-relaxed text-muted-foreground">
          <li>· 保存密码后，网关启动时会先连接终端，再用登录号/服务器/密码登录目标账户。</li>
          <li>· 同一 terminal64.exe 可配置多个账户；切换会改变该终端当前登录的账户。</li>
          <li>· 希望多个账户同时在线时，请为每个账户使用不同的 terminal64.exe 路径。</li>
          <li>· 连续 3 次自动登录失败后网关会暂停重试，避免反复试错；修改密码后会重新尝试。</li>
        </ul>
      </Section>
    </>
  );
}
