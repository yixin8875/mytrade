import { useEffect, useRef, useState } from 'react';
import { Bell, BellRing, ClipboardCheck, ShieldAlert, Target, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { gateway } from '../gateway/client';
import { desktopNotify } from '../lib/alert';
import { challengeNotice, riskNotices, type NoticeDraft } from '../lib/notices';
import { NOTICE_LIMIT, useApp } from '../store/useApp';
import { Button } from './ui/button';
import type { ChallengeStatus, ChallengeView, RiskStatus } from '../gateway/types';

const KIND_STYLE: Record<'info' | 'success' | 'warning' | 'error', { dot: string; text: string }> = {
  info: { dot: 'bg-muted-foreground/70', text: 'text-foreground' },
  success: { dot: 'bg-success', text: 'text-foreground' },
  warning: { dot: 'bg-warning', text: 'text-warning-foreground' },
  error: { dot: 'bg-destructive', text: 'text-destructive-foreground' },
};

const CONNECTION_DELAY_MS = 5000;
const CHALLENGE_POLL_MS = 60_000;

function clockOf(at: number): string {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/** 写入历史并弹 toast；标记 desktop 的再发系统通知（沿用告警的桌面通知开关） */
function announce(draft: NoticeDraft, title: string): void {
  const state = useApp.getState();
  state.notify(draft.kind, draft.text);
  if (draft.desktop && state.alertDesktop) desktopNotify(title, draft.text);
}

/** 通知历史 + 风控/连接/挑战监听 + 全局快捷操作 */
export function NotificationCenter() {
  const open = useApp((s) => s.noticesOpen);
  const setOpen = useApp((s) => s.setNoticesOpen);
  const notices = useApp((s) => s.notices);
  const clearNotices = useApp((s) => s.clearNotices);
  const riskStatus = useApp((s) => s.riskStatus);
  const conn = useApp((s) => s.conn);
  const health = useApp((s) => s.health);
  const login = useApp((s) => s.account?.login ?? 0);
  const notify = useApp((s) => s.notify);
  const setPage = useApp((s) => s.setPage);
  const setDisciplineTab = useApp((s) => s.setDisciplineTab);
  const setAlertsOpen = useApp((s) => s.setAlertsOpen);

  const [confirmHalt, setConfirmHalt] = useState(false);
  const [busy, setBusy] = useState(false);

  // ---- 风控：停机、恢复、亏损额度跨线、不可开仓原因 ----
  const prevRisk = useRef<RiskStatus | null>(null);
  useEffect(() => {
    const drafts = riskNotices(prevRisk.current, riskStatus);
    prevRisk.current = riskStatus;
    for (const draft of drafts) announce(draft, 'Tally 风控');
  }, [riskStatus]);

  // ---- 网关连接：断开 5 秒后才提醒，短暂抖动不打扰 ----
  const reachedOpen = useRef(false);
  const gatewayDropped = useRef(false);
  useEffect(() => {
    if (conn === 'open') {
      reachedOpen.current = true;
      if (gatewayDropped.current) {
        gatewayDropped.current = false;
        announce({ kind: 'success', text: '网关已重新连接' }, 'Tally 连接');
      }
      return;
    }
    if (!reachedOpen.current) return;
    const timer = window.setTimeout(() => {
      gatewayDropped.current = true;
      announce(
        { kind: 'error', text: '网关连接中断，正在自动重连', desktop: true },
        'Tally 连接',
      );
    }, CONNECTION_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [conn]);

  // ---- MT5 终端：同样等 5 秒，避免登录切换时误报 ----
  const terminalConnected = health?.connected ?? null;
  const sawTerminal = useRef(false);
  const terminalDown = useRef(false);
  useEffect(() => {
    if (terminalConnected === true) {
      sawTerminal.current = true;
      if (terminalDown.current) {
        terminalDown.current = false;
        announce({ kind: 'success', text: 'MT5 终端已重新连接' }, 'Tally 连接');
      }
      return;
    }
    if (terminalConnected !== false || !sawTerminal.current) return;
    const timer = window.setTimeout(() => {
      terminalDown.current = true;
      announce({ kind: 'error', text: 'MT5 终端连接中断', desktop: true }, 'Tally 连接');
    }, CONNECTION_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [terminalConnected]);

  // ---- 挑战：每分钟取一次状态，只在状态变化时提醒 ----
  useEffect(() => {
    if (conn !== 'open' || !login) return;
    let cancelled = false;
    let last: ChallengeStatus | null = null;
    const check = async () => {
      if (useApp.getState().page === 'replay') return;
      try {
        const view = await gateway.call<ChallengeView>('challenge.get', {}, 20_000);
        if (cancelled) return;
        const draft = challengeNotice(last, view);
        last = view?.progress?.status ?? null;
        if (draft) announce(draft, 'Tally 挑战');
      } catch {
        /* 网关忙或暂未配置挑战：下轮再试 */
      }
    };
    void check();
    const timer = window.setInterval(() => void check(), CHALLENGE_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [conn, login]);

  // 打开时按 Esc 收起；关闭时不注册，避免抢其它弹窗的键
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, setOpen]);

  const terminal = conn === 'open' && !!health?.connected;
  const halted = !!riskStatus?.halted;

  const killSwitch = async () => {
    if (!terminal) {
      notify('error', 'MT5 终端未连接');
      return;
    }
    if (halted) {
      setBusy(true);
      try {
        await gateway.call('system.resume', {});
        notify('success', '已恢复交易');
      } catch (error) {
        notify('error', (error as Error).message);
      } finally {
        setBusy(false);
      }
      return;
    }
    if (!confirmHalt) {
      setConfirmHalt(true);
      window.setTimeout(() => setConfirmHalt(false), 4000);
      return;
    }
    setConfirmHalt(false);
    setBusy(true);
    try {
      const res = await gateway.call<{
        closed?: { error?: string }[];
        cancelled?: { error?: string }[];
      }>('system.halt', { closeAll: true, reason: '通知中心急停' });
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
      setBusy(false);
    }
  };

  const goRoutines = () => {
    setPage('discipline');
    setDisciplineTab('routines');
    setOpen(false);
  };
  const goChallenge = () => {
    setPage('overview');
    setOpen(false);
  };
  const goAlerts = () => {
    setPage('trade');
    setAlertsOpen(true);
    setOpen(false);
  };

  if (!open) return null;

  return (
    <aside
      data-panel="notifications"
      data-side="left"
      aria-label="通知中心"
      className="fixed left-3 top-3 z-40 flex max-h-[min(620px,calc(100vh-24px))] w-[360px] max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-xl border border-border bg-card shadow-lg"
    >
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-4">
        <Bell size={14} strokeWidth={1.5} className="text-muted-foreground" />
        <span className="text-[13px] font-medium text-foreground">通知中心</span>
        {notices.length > 0 && (
          <span className="num font-mono text-[11px] text-muted-foreground">{notices.length}</span>
        )}
        <span className="flex-1" />
        {notices.length > 0 && (
          <Button
            variant="ghost"
            size="xs"
            onClick={clearNotices}
            className="h-7 px-2 text-[11px] font-normal text-muted-foreground hover:text-foreground"
          >
            清空
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={() => setOpen(false)}
          className="h-7 w-7 text-muted-foreground hover:text-foreground"
          title="关闭通知中心"
          aria-label="关闭通知中心"
        >
          <X size={14} strokeWidth={1.5} />
        </Button>
      </div>

      <div className="grid shrink-0 grid-cols-2 gap-2 border-b border-border px-3 py-3">
        <Button
          variant="outline"
          size="sm"
          onClick={() => void killSwitch()}
          disabled={!terminal || busy}
          title={
            halted
              ? `已停机：${riskStatus?.haltReason || '手动停机'}，点击恢复`
              : '一键平掉全部仓位并禁止再开仓'
          }
          className={cn(
            'h-8 justify-start gap-2 px-2.5 text-[13px] font-normal',
            halted && 'border-warning/40 bg-warning/10 text-warning-foreground',
            (!terminal || busy) && 'cursor-not-allowed opacity-40',
          )}
        >
          <ShieldAlert size={14} strokeWidth={1.5} />
          {busy ? '处理中…' : halted ? '恢复交易' : confirmHalt ? '确认急停？' : '急停'}
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={goRoutines}
          title="打开今天的三分钟总结"
          className="h-8 justify-start gap-2 px-2.5 text-[13px] font-normal"
        >
          <ClipboardCheck size={14} strokeWidth={1.5} />
          盘后总结
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={goChallenge}
          title="查看挑战目标与风险预算"
          className="h-8 justify-start gap-2 px-2.5 text-[13px] font-normal"
        >
          <Target size={14} strokeWidth={1.5} />
          挑战进度
        </Button>
        <Button
          variant="outline"
          size="sm"
          onClick={goAlerts}
          title="打开交易台的价格告警面板"
          className="h-8 justify-start gap-2 px-2.5 text-[13px] font-normal"
        >
          <BellRing size={14} strokeWidth={1.5} />
          价格告警
        </Button>
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
        {notices.length === 0 && (
          <div className="px-4 py-10 text-center text-[13px] leading-relaxed text-muted-foreground">
            暂时没有通知。
            <br />
            风控停机、连接中断和挑战状态变化会记录在这里。
          </div>
        )}
        {notices.map((notice) => {
          const style = KIND_STYLE[notice.kind];
          return (
            <div
              key={notice.id}
              className="flex items-start gap-2.5 border-b border-border/60 px-4 py-2.5 text-[13px] last:border-b-0"
            >
              <span className={cn('mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full', style.dot)} />
              <span className={cn('min-w-0 flex-1 leading-relaxed', style.text)}>
                {notice.text}
              </span>
              <span className="num mt-0.5 shrink-0 font-mono text-[11px] text-muted-foreground">
                {clockOf(notice.at)}
              </span>
            </div>
          );
        })}
      </div>

      <div className="shrink-0 border-t border-border px-4 py-2 text-[11px] leading-relaxed text-muted-foreground">
        通知只保留本次运行，最多 {NOTICE_LIMIT} 条；桌面弹窗沿用「设置 → 告警 → 桌面通知」。
      </div>
    </aside>
  );
}
