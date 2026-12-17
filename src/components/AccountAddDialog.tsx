import { useState } from 'react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from '@/components/ui/dialog';
import { gateway } from '../gateway/client';
import { useApp } from '../store/useApp';
import type { AccountMutationResult, AccountOption } from '../gateway/types';
import {
  AccountFields,
  accountMutationParams,
  newAccountDraft,
  validateAccountDraft,
} from './AccountForm';

export type SwitchOutcome = 'switched' | 'failed' | 'cancelled';

/** 顶部账户菜单里的「添加账户…」弹窗；保存后可立即切换 */
export function AccountAddDialog({
  active,
  accounts,
  onClose,
  onSwitch,
}: {
  active: AccountOption | null;
  accounts: AccountOption[];
  onClose: () => void;
  onSwitch: (next: AccountOption) => Promise<SwitchOutcome>;
}) {
  const notify = useApp((s) => s.notify);
  const [draft, setDraft] = useState(() => newAccountDraft(active));
  const [busy, setBusy] = useState<'save' | 'switch' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const save = async (switchAfter: boolean) => {
    if (busy) return;
    const problem = validateAccountDraft(draft);
    if (problem) {
      setError(problem);
      return;
    }
    setError(null);
    setBusy(switchAfter ? 'switch' : 'save');
    try {
      const known = new Set(accounts.map((item) => item.id));
      const result = await gateway.call<AccountMutationResult>(
        'accounts.create',
        accountMutationParams(draft),
      );
      const state = useApp.getState();
      const label = draft.label.trim();
      state.setHealth(result.health);
      state.setAccount(result.health.account);
      window.dispatchEvent(new Event('mytrade:account-switched'));
      const created = result.accounts.find((item) => !known.has(item.id));
      if (!switchAfter || !created) {
        state.notify('success', `已添加账户「${label}」`);
        onClose();
        return;
      }
      const outcome = await onSwitch(created);
      if (outcome === 'cancelled') {
        state.notify('info', `账户「${label}」已保存，尚未切换`);
      }
      onClose();
    } catch (err) {
      setError((err as Error).message || '保存账户失败');
      setBusy(null);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      <DialogPopup className="max-w-[520px]" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle className="text-[14px] font-medium">添加 MT5 账户</DialogTitle>
          <DialogDescription className="text-[13px] leading-relaxed">
            保存登录号、服务器和密码后可直接切换到新账户；密码留空则使用终端已登录的账户。
          </DialogDescription>
        </DialogHeader>

        <div className="mx-6 max-h-[60vh] overflow-y-auto pr-1">
          <AccountFields draft={draft} onChange={setDraft} active={active} />
          {error && (
            <div className="mt-3 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-[13px] text-destructive-foreground">
              {error}
            </div>
          )}
        </div>

        <DialogFooter variant="bare">
          <Button
            variant="outline"
            size="sm"
            onClick={onClose}
            disabled={busy !== null}
            className="text-[13px]"
          >
            取消
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void save(false)}
            loading={busy === 'save'}
            disabled={busy !== null}
            className="text-[13px] font-normal"
          >
            仅保存
          </Button>
          <Button
            size="sm"
            onClick={() => void save(true)}
            loading={busy === 'switch'}
            disabled={busy !== null}
            className="text-[13px]"
          >
            保存并切换
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
