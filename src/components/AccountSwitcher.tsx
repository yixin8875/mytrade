import { useEffect, useState } from 'react';
import { cn } from '@/lib/utils';
import { Check, ChevronDown, Loader2, Plus, Settings } from 'lucide-react';
import {
  AlertDialog,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from '@/components/ui/menu';
import { gateway } from '../gateway/client';
import { useApp } from '../store/useApp';
import type { AccountOption, SwitchAccountResult } from '../gateway/types';
import { AccountAddDialog, type SwitchOutcome } from './AccountAddDialog';

type SwitchConfirm = {
  title: string;
  lines: string[];
  confirmLabel: string;
  resolve: (ok: boolean) => void;
};

/** 顶部账户切换：accounts 在 gateway/config.json 里配置，每个账户一个 MT5 终端 */
export function AccountSwitcher() {
  const health = useApp((s) => s.health);
  const positions = useApp((s) => s.positions);
  const addOpen = useApp((s) => s.accountAddOpen);
  const setAddOpen = useApp((s) => s.setAccountAddOpen);
  const switchRequest = useApp((s) => s.accountSwitchRequest);
  const [open, setOpen] = useState(false);
  const [switchingTo, setSwitchingTo] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<SwitchConfirm | null>(null);

  const accounts = health?.accounts ?? [];
  const activeId = health?.activeAccountId ?? '';
  const active = accounts.find((item) => item.id === activeId) ?? accounts[0] ?? null;

  const askConfirm = (title: string, lines: string[]) =>
    new Promise<boolean>((resolve) => {
      setConfirm({ title, lines, confirmLabel: '继续切换', resolve });
    });

  const settleConfirm = (ok: boolean) => {
    const current = confirm;
    setConfirm(null);
    current?.resolve(ok);
  };

  const switchTo = async (next: AccountOption): Promise<SwitchOutcome> => {
    if (next.id === activeId) return 'switched';
    const warnings: string[] = [];
    if (!next.hasPassword) {
      warnings.push('该账户没有保存密码，切换后需要先在 MT5 终端手动登录该账户。');
    }
    if (positions.length > 0) {
      warnings.push(
        `当前账户还有 ${positions.length} 个持仓。切换后移动止损和自动保本将停止管理这些仓位，持仓仍会留在 MT5。`,
      );
    }
    if (warnings.length > 0) {
      const ok = await askConfirm(`切换到「${next.label}」？`, warnings);
      if (!ok) return 'cancelled';
    }

    setSwitchingTo(next.id);
    const state = useApp.getState();
    try {
      const result = await gateway.call<SwitchAccountResult>(
        'account.switch',
        { id: next.id, force: true },
        90_000,
      );
      state.resetForAccountSwitch();
      if (result.health) state.setHealth(result.health);
      if (result.account) state.setAccount(result.account);
      const real = result.account?.accountType === 'real';
      state.notify(
        'success',
        `已切换到 ${next.label}${next.login ? ` (${next.login})` : ''}；${
          real ? '实盘账户需在顶部确认开启' : '模拟账户可直接交易'
        }`,
      );
      return 'switched';
    } catch (error) {
      // 后端可能已写入新配置并在后台重连；清掉旧账户状态，让 refresh 显示真实情况
      state.resetForAccountSwitch();
      state.notify('error', (error as Error).message);
      return 'failed';
    } finally {
      setSwitchingTo(null);
      window.dispatchEvent(new Event('mytrade:account-switched'));
    }
  };

  // 命令面板只写请求 id，这里消费后走和菜单完全相同的确认/切换流程
  useEffect(() => {
    if (!switchRequest) return;
    useApp.getState().clearAccountSwitchRequest();
    const target = (useApp.getState().health?.accounts ?? []).find(
      (item) => item.id === switchRequest,
    );
    if (target) void switchTo(target);
    else useApp.getState().notify('error', '找不到要切换的账户');
    // switchTo 依赖当前版本的账户/持仓状态，只在请求 id 变化时触发一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [switchRequest]);

  if (!active) return null;

  const busy = switchingTo !== null;
  const connected = !!health?.connected;

  return (
    <>
      <Menu open={open} onOpenChange={setOpen}>
        <MenuTrigger
          disabled={busy}
          title={
            active.server
              ? `${active.label} · ${active.login || '未指定登录号'}@${active.server}`
              : `${active.label} · ${active.login || '未指定登录号'}`
          }
          render={
            <Button
              variant="outline"
              size="sm"
              className={cn(
                'h-7 shrink-0 gap-2 px-2 text-[13px] font-normal',
                busy && 'cursor-wait opacity-70',
              )}
            />
          }
        >
          <span
            className={cn(
              'h-1.5 w-1.5 rounded-full',
              connected && active.connected ? 'bg-success' : 'bg-muted-foreground/40',
            )}
          />
          <span className="max-w-[104px] truncate">{active.label}</span>
          <span className="font-mono text-[11px] text-muted-foreground">
            {active.login || '—'}
          </span>
          {busy ? (
            <Loader2 size={14} className="animate-spin text-muted-foreground" />
          ) : (
            <ChevronDown
              size={14}
              strokeWidth={1.5}
              className={cn(
                'text-muted-foreground transition-transform duration-150',
                open && 'rotate-180',
              )}
            />
          )}
        </MenuTrigger>

        <MenuPopup align="end" sideOffset={6} className="w-72">
          <div className="px-2 py-1.5 text-[11px] text-muted-foreground">切换 MT5 账户</div>
          {accounts.map((item) => {
            const current = item.id === activeId;
            const switching = switchingTo === item.id;
            return (
              <MenuItem
                key={item.id}
                onClick={() => {
                  void (async () => {
                    const outcome = await switchTo(item);
                    if (outcome !== 'cancelled') setOpen(false);
                  })();
                }}
                disabled={busy}
                closeOnClick={false}
                className={cn(
                  'gap-2.5 rounded-lg px-2.5 py-2 sm:py-2',
                  current && 'bg-accent',
                  busy && !switching && 'cursor-wait opacity-60',
                )}
              >
                <span
                  className={cn(
                    'h-1.5 w-1.5 shrink-0 rounded-full',
                    item.active && item.connected ? 'bg-success' : 'bg-muted-foreground/40',
                  )}
                />
                <span className="min-w-0 flex-1">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate text-[13px] text-foreground">{item.label}</span>
                    {!item.hasPassword && (
                      <span className="shrink-0 rounded border border-border px-1 text-[10px] leading-4 text-muted-foreground">
                        终端登录
                      </span>
                    )}
                  </span>
                  <span className="block truncate font-mono text-[11px] text-muted-foreground">
                    {item.login || '未指定登录号'}
                    {item.server ? ` · ${item.server}` : ''}
                  </span>
                </span>
                {switching ? (
                  <span className="flex shrink-0 items-center gap-1 text-[11px] text-muted-foreground">
                    <Loader2 size={13} className="animate-spin" />
                    切换中…
                  </span>
                ) : (
                  current && (
                    <Check size={14} strokeWidth={1.5} className="shrink-0 text-brand" />
                  )
                )}
              </MenuItem>
            );
          })}
          <MenuSeparator />
          <MenuItem
            onClick={() => {
              setOpen(false);
              setAddOpen(true);
            }}
            disabled={busy}
            className="gap-2.5 rounded-lg px-2.5 py-2 sm:py-2"
          >
            <Plus size={14} strokeWidth={1.5} className="text-muted-foreground" />
            <span className="text-[13px] text-foreground">添加账户…</span>
          </MenuItem>
          <MenuItem
            onClick={() => {
              setOpen(false);
              useApp.getState().openSettings('accounts');
            }}
            disabled={busy}
            className="gap-2.5 rounded-lg px-2.5 py-2 sm:py-2"
          >
            <Settings size={14} strokeWidth={1.5} className="text-muted-foreground" />
            <span className="text-[13px] text-foreground">管理账户…</span>
          </MenuItem>
        </MenuPopup>
      </Menu>
      {addOpen && (
        <AccountAddDialog
          active={active}
          accounts={accounts}
          onClose={() => setAddOpen(false)}
          onSwitch={switchTo}
        />
      )}
      {confirm && (
        <AlertDialog
          open
          onOpenChange={(next) => {
            if (!next) settleConfirm(false);
          }}
        >
          <AlertDialogPopup data-confirm="account-switch" className="max-w-[420px]">
            <AlertDialogHeader className="pb-2">
              <AlertDialogTitle className="text-[14px] font-medium">
                {confirm.title}
              </AlertDialogTitle>
              <AlertDialogDescription className="sr-only">
                切换账户前确认
              </AlertDialogDescription>
            </AlertDialogHeader>
            <div className="mx-6 space-y-2 text-[13px] leading-relaxed text-muted-foreground">
              {confirm.lines.map((line) => (
                <p key={line}>{line}</p>
              ))}
            </div>
            <AlertDialogFooter variant="bare">
              <Button
                variant="outline"
                size="sm"
                onClick={() => settleConfirm(false)}
                className="text-[13px]"
              >
                取消
              </Button>
              <Button size="sm" onClick={() => settleConfirm(true)} className="text-[13px]">
                {confirm.confirmLabel}
              </Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      )}
    </>
  );
}
