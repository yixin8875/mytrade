import { useEffect, useState } from 'react';
import { Check, ChevronDown, Layers, Loader2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Popover, PopoverPopup, PopoverTrigger } from '@/components/ui/popover';
import { gateway } from '../gateway/client';
import { maskAccountText, usePrivacyMask } from '../lib/privacy';
import { statsScopeKey, useApp } from '../store/useApp';
import type {
  KnownAccount,
  KnownAccountsResponse,
  StatsScope,
} from '../gateway/types';

function scopeText(scope: StatsScope, currentLabel: string): string {
  if (scope.mode === 'all') return '全部账户';
  if (scope.mode === 'logins') return `自定义 ${scope.logins.length} 个`;
  return currentLabel ? `当前账户 · ${currentLabel}` : '当前账户';
}

function accountText(account: KnownAccount): string {
  const bits = [account.login ? maskAccountText(account.login) : '未连接'];
  if (account.currency) bits.push(account.currency);
  if (account.removed_at) bits.push('已移除');
  return bits.join(' · ');
}

/** 报表 / 交易日志顶部的统计范围选择：当前账户、全部账户或自定义勾选。 */
export function StatsScopePicker({ className }: { className?: string }) {
  const scope = useApp((s) => s.statsScope);
  const setStatsScope = useApp((s) => s.setStatsScope);
  const currentLogin = useApp((s) => s.account?.login ?? 0);
  const currentServer = useApp((s) => s.account?.server ?? '');
  usePrivacyMask();
  const [open, setOpen] = useState(false);
  const [known, setKnown] = useState<KnownAccount[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [draft, setDraft] = useState<number[]>([]);
  const scopeId = statsScopeKey(scope);
  const currentLabel = currentLogin ? String(currentLogin) : currentServer;
  const scopeLabel = scopeText(scope, maskAccountText(currentLabel));

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setLoading(true);
    gateway
      .call<KnownAccountsResponse>('accounts.known', {})
      .then((result) => {
        if (alive) setKnown(result.accounts ?? []);
      })
      .catch(() => {
        if (alive) setKnown([]);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open]);

  useEffect(() => {
    if (open) setDraft(scope.mode === 'logins' ? scope.logins : []);
    // 范围在弹层打开时同步一次；scopeId 已覆盖数组内容变化
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, scopeId]);

  const merged = [...(known ?? [])];
  for (const login of scope.mode === 'logins' ? scope.logins : []) {
    if (!merged.some((item) => item.login === login)) {
      merged.push({ login, label: `登录号 ${login}` });
    }
  }
  // 从未连接过元信息时，至少让当前账户可选
  if (!merged.some((item) => item.login === currentLogin) && currentLogin) {
    merged.unshift({
      login: currentLogin,
      label: currentServer || `登录号 ${currentLogin}`,
    });
  }
  const accounts = merged.sort(
    (a, b) => Number(!!a.removed_at) - Number(!!b.removed_at) || a.login - b.login,
  );

  const apply = (next: StatsScope) => {
    setStatsScope(next);
    setOpen(false);
  };

  const toggle = (login: number) => {
    setDraft((prev) =>
      prev.includes(login) ? prev.filter((item) => item !== login) : [...prev, login],
    );
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            variant="outline"
            size="sm"
            className={cn('h-8 gap-2 text-[13px] font-normal', className)}
            aria-label={`统计范围：${scopeLabel}`}
            title={`统计范围：${scopeLabel}`}
          />
        }
      >
        <Layers size={14} strokeWidth={1.5} className="text-muted-foreground" />
        <span className="max-w-[180px] truncate">{scopeLabel}</span>
        <ChevronDown
          size={14}
          strokeWidth={1.5}
          className={cn(
            'text-muted-foreground transition-transform duration-150',
            open && 'rotate-180',
          )}
        />
      </PopoverTrigger>

      <PopoverPopup align="end" sideOffset={6} className="w-72">
        <div className="px-1 pb-2 text-[11px] text-muted-foreground">统计范围</div>
        <div className="grid grid-cols-2 gap-1.5">
          {(
            [
              ['current', '当前账户'],
              ['all', '全部账户'],
            ] as const
          ).map(([mode, label]) => (
            <button
              key={mode}
              type="button"
              onClick={() => apply({ mode, logins: [] })}
              className={cn(
                'flex h-8 items-center justify-center gap-1.5 rounded-md border text-[13px] transition-colors',
                scope.mode === mode
                  ? 'border-border bg-accent text-foreground'
                  : 'border-transparent text-muted-foreground hover:bg-accent/60',
              )}
            >
              {scope.mode === mode && <Check size={13} strokeWidth={1.8} />}
              {label}
            </button>
          ))}
        </div>

        <div className="mt-3 border-t border-border pt-3">
          <div className="flex items-center justify-between px-1">
            <span className="text-[11px] text-muted-foreground">自定义账户</span>
            {loading && <Loader2 size={12} className="animate-spin text-muted-foreground" />}
          </div>
          <div className="mt-1 max-h-64 space-y-0.5 overflow-auto">
            {!loading && accounts.length === 0 && (
              <div className="px-1 py-3 text-center text-[11px] text-muted-foreground">
                还没有可统计的账户
              </div>
            )}
            {accounts.map((item) => {
              const checked = draft.includes(item.login);
              return (
                <label
                  key={item.login}
                  className="flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1.5 text-[13px] hover:bg-accent/60"
                >
                  <Checkbox
                    checked={checked}
                    onCheckedChange={() => toggle(item.login)}
                    aria-label={`选择账户 ${maskAccountText(item.label)}`}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-foreground">
                      {maskAccountText(item.label)}
                    </span>
                    <span className="block truncate font-mono text-[11px] text-muted-foreground">
                      {accountText(item)}
                    </span>
                  </span>
                  {item.login === currentLogin && (
                    <span className="shrink-0 text-[11px] text-muted-foreground">当前</span>
                  )}
                </label>
              );
            })}
          </div>
          <Button
            className="mt-2 w-full"
            size="sm"
            disabled={draft.length === 0}
            onClick={() => apply({ mode: 'logins', logins: draft })}
          >
            应用自定义范围{draft.length > 0 ? `（${draft.length}）` : ''}
          </Button>
        </div>
      </PopoverPopup>
    </Popover>
  );
}

/** 其他统计页顶部的只读范围标记；点击回报表页修改。 */
export function StatsScopeBadge({ className }: { className?: string }) {
  const scope = useApp((s) => s.statsScope);
  const setPage = useApp((s) => s.setPage);
  if (scope.mode === 'current') return null;
  const text =
    scope.mode === 'all' ? '统计范围：全部账户' : `统计范围：${scope.logins.length} 个账户`;
  return (
    <Button
      variant="ghost"
      size="xs"
      className={cn('text-[11px] text-muted-foreground', className)}
      onClick={() => setPage('reports')}
      title="在报表页修改统计范围"
    >
      <Layers size={12} strokeWidth={1.5} />
      {text}
    </Button>
  );
}
