import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { gateway } from '../gateway/client';
import type { AppNotice } from '../store/useApp';
import { useApp } from '../store/useApp';
import { ConsoleShell } from './ConsoleShell';
import { NotificationCenter } from './NotificationCenter';

function notice(overrides: Partial<AppNotice> = {}): AppNotice {
  return {
    id: 1,
    kind: 'warning',
    text: '今日亏损已达额度 80%',
    at: 1_764_500_000_000,
    read: false,
    ...overrides,
  };
}

function resetApp() {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  useApp.setState({
    page: 'overview',
    conn: 'closed',
    health: null,
    account: null,
    riskStatus: null,
    notices: [],
    noticesOpen: false,
    toast: null,
  });
}

function mockGateway(values: Record<string, unknown> = {}) {
  return vi.spyOn(gateway, 'call').mockImplementation(((method: string) =>
    Promise.resolve(method in values ? values[method] : null)) as typeof gateway.call);
}

describe('NotificationCenter', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetApp();
  });

  it('展示通知历史并可清空', async () => {
    const user = userEvent.setup();
    useApp.setState({
      notices: [
        notice({ id: 2, kind: 'error', text: '风控已停机：当日亏损上限' }),
        notice(),
      ],
      noticesOpen: true,
    });
    render(<NotificationCenter />);

    expect(screen.getByText('风控已停机：当日亏损上限')).toBeInTheDocument();
    expect(screen.getByText('今日亏损已达额度 80%')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '清空' }));
    expect(useApp.getState().notices).toEqual([]);
    expect(screen.getByText(/暂时没有通知/)).toBeInTheDocument();
  });

  it('风控停机时写入通知与 toast', async () => {
    mockGateway();
    // 先给一份正常快照建立基线，再模拟风控切到停机
    useApp.setState({ riskStatus: risk() });
    render(<NotificationCenter />);

    useApp.setState({ riskStatus: risk({ halted: true, haltReason: '当日亏损上限' }) });

    await waitFor(() =>
      expect(useApp.getState().notices[0]).toEqual(
        expect.objectContaining({ kind: 'error', text: '风控已停机：当日亏损上限' }),
      ),
    );
    expect(useApp.getState().toast?.text).toBe('风控已停机：当日亏损上限');
  });

  it('通知面板靠左展开，不压住右侧下单区', () => {
    useApp.setState({ noticesOpen: true });
    render(<NotificationCenter />);

    expect(screen.getByLabelText('通知中心')).toHaveAttribute('data-side', 'left');
  });

  it('快捷入口跳到盘后总结并关闭面板', async () => {
    const user = userEvent.setup();
    useApp.setState({ noticesOpen: true });
    render(<NotificationCenter />);

    await user.click(screen.getByRole('button', { name: '盘后总结' }));

    const state = useApp.getState();
    expect(state.page).toBe('discipline');
    expect(state.disciplineTab).toBe('routines');
    expect(state.noticesOpen).toBe(false);
  });

  it('急停需要点两次确认，未连接时不可点', async () => {
    const user = userEvent.setup();
    const call = mockGateway({ 'system.halt': { closed: [], cancelled: [] } });
    useApp.setState({
      noticesOpen: true,
      conn: 'open',
      account: { login: 1 } as never,
      health: { connected: true } as never,
      riskStatus: risk(),
    });
    render(<NotificationCenter />);

    await user.click(screen.getByRole('button', { name: '急停' }));
    expect(call).not.toHaveBeenCalledWith('system.halt', expect.anything());
    await user.click(screen.getByRole('button', { name: '确认急停？' }));

    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('system.halt', {
        closeAll: true,
        reason: '通知中心急停',
      }),
    );
    expect(useApp.getState().toast?.text).toBe('已停机，平 0 个、撤 0 个挂单');
  });

  it('更多菜单切换通知中心', async () => {
    const user = userEvent.setup();
    useApp.setState({ notices: [notice()] });
    render(
      <ConsoleShell>
        <div>页面内容</div>
      </ConsoleShell>,
    );

    await user.click(screen.getByRole('button', { name: '更多' }));
    await user.click(await screen.findByRole('menuitem', { name: /通知中心/ }));
    expect(useApp.getState().noticesOpen).toBe(true);
  });
});

function risk(overrides: Partial<import('../gateway/types').RiskStatus> = {}) {
  return {
    dayStartBalance: 10_000,
    dayPnl: 0,
    dailyLoss: 320,
    dailyLossLimit: 400,
    remaining: 80,
    tradesToday: 1,
    maxTrades: 0,
    consecutiveLosses: 0,
    maxConsecutiveLosses: 0,
    cooldownUntil: 0,
    cooldownRemainingSec: 0,
    halted: false,
    haltReason: '',
    canTrade: true,
    blockReason: '',
    ...overrides,
  };
}
