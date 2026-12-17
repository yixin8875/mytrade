import {
  cloneElement,
  isValidElement,
  useId,
  type ReactNode,
} from 'react';
import { cn } from '@/lib/utils';
import { Checkbox } from '@/components/ui/checkbox';
import { Field as FieldRoot, FieldDescription, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import type { AccountOption } from '../gateway/types';

export type AccountDraft = {
  id?: string;
  label: string;
  login: string;
  server: string;
  terminalPath: string;
  password: string;
  clearPassword: boolean;
};

export function newAccountDraft(active: AccountOption | null): AccountDraft {
  return {
    label: '',
    login: '',
    server: active?.server ?? '',
    terminalPath: active?.terminalPath ?? '',
    password: '',
    clearPassword: false,
  };
}

export function validateAccountDraft(draft: AccountDraft): string | null {
  const login = Number(draft.login);
  if (!Number.isInteger(login) || login <= 0) return '请输入有效的 MT5 登录号';
  if (!draft.label.trim()) return '请输入账户名称';
  if (!draft.server.trim()) return '请输入服务器名';
  if (!draft.terminalPath.trim()) return '请输入 MT5 终端路径';
  return null;
}

export function accountMutationParams(draft: AccountDraft): Record<string, unknown> {
  const params: Record<string, unknown> = {
    label: draft.label.trim(),
    login: Number(draft.login),
    server: draft.server.trim(),
    terminalPath: draft.terminalPath.trim(),
  };
  if (draft.password) params.password = draft.password;
  if (draft.clearPassword) params.clearPassword = true;
  return params;
}

/** 比较 Windows 路径时忽略大小写和斜杠方向 */
function normalizeTerminalPath(path: string): string {
  return path.trim().replace(/\//g, '\\').replace(/\\+/g, '\\').toLowerCase();
}

export function sharesTerminalWithActive(
  draft: AccountDraft,
  active: AccountOption | null,
): boolean {
  const activePath = active?.terminalPath ?? '';
  if (!active || !draft.terminalPath.trim() || !activePath.trim() || draft.id === active.id) {
    return false;
  }
  return normalizeTerminalPath(draft.terminalPath) === normalizeTerminalPath(activePath);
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

/** 新增/编辑账户共用的表单字段；不负责提交，由设置页和顶部弹窗各自处理 */
export function AccountFields({
  draft,
  onChange,
  editing,
  active,
}: {
  draft: AccountDraft;
  onChange: (draft: AccountDraft) => void;
  /** 正在编辑的已有账户，用于判断是否已保存密码 */
  editing?: AccountOption | null;
  /** 当前正在使用的账户，用于提示共用同一终端 */
  active?: AccountOption | null;
}) {
  const sameTerminal = sharesTerminalWithActive(draft, active ?? null);
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="账户名称" hint="只用于界面显示，例如「主账户」「模拟 B」">
          <Input
            autoFocus
            maxLength={40}
            value={draft.label}
            placeholder="主账户"
            onChange={(event) => onChange({ ...draft, label: event.target.value })}
            className="text-[13px]"
          />
        </Field>
        <Field label="MT5 登录号">
          <Input
            type="number"
            min={1}
            value={draft.login}
            placeholder="10000001"
            onChange={(event) => onChange({ ...draft, login: event.target.value })}
            className="font-mono text-[13px]"
          />
        </Field>
        <Field label="服务器" hint="必须与 MT5 登录窗口里的服务器名一致">
          <Input
            value={draft.server}
            placeholder="Broker-Demo"
            onChange={(event) => onChange({ ...draft, server: event.target.value })}
            className="text-[13px]"
          />
        </Field>
        <Field label="终端路径" hint="通常以 terminal64.exe 结尾">
          <Input
            value={draft.terminalPath}
            placeholder="C:\\Program Files\\MetaTrader 5\\terminal64.exe"
            onChange={(event) => onChange({ ...draft, terminalPath: event.target.value })}
            className="font-mono text-[11px]"
          />
        </Field>
      </div>

      {sameTerminal && active && (
        <div className="mt-3 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-[11px] leading-relaxed text-warning-foreground">
          该终端路径与当前账户「{active.label}」相同：两个账户共用一个 MT5 终端，切换时会登出当前账户；如需同时在线，请为其中一个账户使用不同的 terminal64.exe 路径。
        </div>
      )}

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
            onChange={(event) => onChange({ ...draft, password: event.target.value })}
            className={cn('text-[13px]', draft.clearPassword && 'opacity-40')}
          />
        </Field>
        <div className="flex items-end pb-1">
          {draft.id && editing?.hasPassword ? (
            <label className="flex items-center gap-2 text-[11px] text-muted-foreground">
              <Checkbox
                checked={draft.clearPassword}
                onCheckedChange={(checked) =>
                  onChange({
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
    </>
  );
}
