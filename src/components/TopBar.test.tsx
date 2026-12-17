import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { gateway } from '../gateway/client';
import type { Account, GatewayHealth, RiskStatus } from '../gateway/types';
import { useApp } from '../store/useApp';
import { GOLD_INFO } from '../replay/testUtils';
import { TopBar } from './TopBar';

const ACCOUNT = {
  login: 1,
  server: 'S1',
  company: 'Broker',
  name: 'Demo',
  currency: 'USD',
  leverage: 100,
  balance: 10_000,
  equity: 10_000,
  margin: 0,
  freeMargin: 10_000,
  marginLevel: null,
  accountType: 'demo',
} as Account;

function health(overrides: Partial<GatewayHealth> = {}): GatewayHealth {
  return {
    connected: true,
    terminal: null,
    account: ACCOUNT,
    accounts: [],
    activeAccountId: 'a',
    tradeMode: 'demo',
    config: { allow_live: false } as never,
    risk: null,
    lastError: null,
    serverTime: 1_763_200_000,
    serverOffset: 0,
    version: '0.7.5',
    ...overrides,
  };
}

const RISK = {
  dayStartBalance: 10_000,
  dayPnl: 0,
  dailyLoss: 0,
  dailyLossLimit: 0,
  remaining: 0,
  tradesToday: 0,
  maxTrades: 0,
  consecutiveLosses: 0,
  maxConsecutiveLosses: 0,
  cooldownUntil: 0,
  cooldownRemainingSec: 0,
  halted: false,
  haltReason: '',
  canTrade: true,
  blockReason: '',
} as RiskStatus;

function setup(overrides: Partial<GatewayHealth> = {}, account: Account = ACCOUNT) {
  useApp.setState({
    conn: 'open',
    health: health(overrides),
    account,
    symbols: [GOLD_INFO],
    symbol: 'XAUUSD',
    quote: null,
    riskStatus: RISK,
    alerts: [],
    toast: null,
  });
}

describe('TopBar 交易模式', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setup();
  });

  it('模拟账户直接显示模拟交易，不再提供只读切换', () => {
    const call = vi.spyOn(gateway, 'call').mockResolvedValue({} as never);
    render(<TopBar />);

    expect(screen.getByText('模拟交易')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /只读/ })).not.toBeInTheDocument();
    expect(call).not.toHaveBeenCalled();
  });

  it('实盘账户未开 allow_live 时显示实盘未开启且不可点', async () => {
    const real = { ...ACCOUNT, accountType: 'real' } as Account;
    setup(
      { tradeMode: 'readonly', account: real, config: { allow_live: false } as never },
      real,
    );
    const call = vi.spyOn(gateway, 'call').mockResolvedValue({} as never);
    render(<TopBar />);

    const button = screen.getByRole('button', { name: '实盘未开启' });
    expect(button).toBeDisabled();
    await userEvent.click(button);
    expect(call).not.toHaveBeenCalled();
  });

  it('实盘开启需二次确认，确认按钮使用清晰的白字', async () => {
    const real = { ...ACCOUNT, accountType: 'real' } as Account;
    setup(
      { tradeMode: 'readonly', account: real, config: { allow_live: true } as never },
      real,
    );
    const call = vi.spyOn(gateway, 'call').mockResolvedValue({} as never);
    render(<TopBar />);

    await userEvent.click(screen.getByRole('button', { name: '开启实盘' }));
    const confirm = screen.getByRole('button', { name: '确认实盘？' });
    expect(confirm.className).toContain('text-white');
    expect(call).not.toHaveBeenCalled();

    await userEvent.click(confirm);
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('system.setTradeMode', { mode: 'live' }),
    );
    expect(useApp.getState().toast?.text).toBe('已开启实盘交易');
  });

  it('实盘交易中点击一次即可关闭实盘', async () => {
    const real = { ...ACCOUNT, accountType: 'real' } as Account;
    setup(
      { tradeMode: 'live', account: real, config: { allow_live: true } as never },
      real,
    );
    const call = vi.spyOn(gateway, 'call').mockResolvedValue({} as never);
    render(<TopBar />);

    await userEvent.click(screen.getByRole('button', { name: '实盘交易' }));

    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('system.setTradeMode', { mode: 'readonly' }),
    );
    expect(useApp.getState().toast?.text).toBe('已关闭实盘交易');
  });

  it('切换期间按钮显示切换中且禁用', async () => {
    const real = { ...ACCOUNT, accountType: 'real' } as Account;
    setup(
      { tradeMode: 'live', account: real, config: { allow_live: true } as never },
      real,
    );
    let resolve: (value: unknown) => void = () => {};
    vi.spyOn(gateway, 'call').mockImplementation(
      (() => new Promise((done) => (resolve = done))) as never,
    );
    render(<TopBar />);

    await userEvent.click(screen.getByRole('button', { name: '实盘交易' }));

    const busy = await screen.findByRole('button', { name: '切换中…' });
    expect(busy).toBeDisabled();

    resolve({});
    await waitFor(() => expect(screen.getByRole('button', { name: '实盘交易' })).toBeEnabled());
  });
});

describe('TopBar 急停', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setup();
  });

  it('急停需要二次确认，确认后平掉所有仓并提示', async () => {
    const call = vi
      .spyOn(gateway, 'call')
      .mockResolvedValue({ closed: [{}, { error: '已平' }] } as never);
    render(<TopBar />);

    await userEvent.click(screen.getByRole('button', { name: '急停' }));
    expect(screen.getByRole('button', { name: '确认平仓？' })).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: '确认平仓？' }));

    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('system.halt', { closeAll: true, reason: '手动急停' }),
    );
    expect(useApp.getState().toast?.text).toContain('1 个失败');
  });

  it('已停机时按钮显示恢复交易，点击发系统恢复', async () => {
    useApp.setState({ riskStatus: { ...RISK, halted: true, haltReason: '手动急停' } });
    const call = vi.spyOn(gateway, 'call').mockResolvedValue({} as never);
    render(<TopBar />);

    await userEvent.click(screen.getByRole('button', { name: '恢复交易' }));

    await waitFor(() => expect(call).toHaveBeenCalledWith('system.resume', {}));
    expect(useApp.getState().toast?.text).toBe('已恢复交易');
  });
});
