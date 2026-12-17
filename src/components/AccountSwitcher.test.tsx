import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gateway } from '../gateway/client';
import type {
  Account,
  AccountMutationResult,
  AccountOption,
  GatewayHealth,
  SwitchAccountResult,
} from '../gateway/types';
import { useApp } from '../store/useApp';
import { AccountSwitcher } from './AccountSwitcher';

const ACCOUNT = {
  login: 1001,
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

const ACTIVE: AccountOption = {
  id: 'a',
  label: '主账户',
  login: 1001,
  server: 'S1',
  terminalPath: 'C:\\MT5\\terminal64.exe',
  active: true,
  connected: true,
  hasPassword: true,
  configured: true,
};

const OTHER: AccountOption = {
  id: 'b',
  label: '模拟 B',
  login: 1002,
  server: 'S1',
  terminalPath: 'C:\\MT5\\terminal64.exe',
  active: false,
  connected: false,
  hasPassword: false,
  configured: true,
};

const CREATED: AccountOption = {
  id: 'c',
  label: '模拟 C',
  login: 1003,
  server: 'S1',
  terminalPath: 'C:\\MT5\\terminal64.exe',
  active: false,
  connected: false,
  hasPassword: false,
  configured: true,
};

function health(accounts: AccountOption[], activeAccountId = 'a'): GatewayHealth {
  return {
    connected: true,
    terminal: null,
    account: ACCOUNT,
    accounts,
    activeAccountId,
    tradeMode: 'readonly',
    config: { allow_live: false } as never,
    risk: null,
    lastError: null,
    serverTime: 1_763_200_000,
    serverOffset: 0,
    version: '0.9.38',
  };
}

function setup(accounts: AccountOption[] = [ACTIVE, OTHER]) {
  useApp.setState({
    conn: 'open',
    health: health(accounts),
    account: ACCOUNT,
    positions: [],
    page: 'desk' as never,
    settingsSection: 'appearance',
    toast: null,
  });
}

async function openMenu() {
  await userEvent.click(screen.getByRole('button', { name: /主账户/ }));
  return screen.findByText('切换 MT5 账户');
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  setup();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('AccountSwitcher 账户菜单', () => {
  it('提供管理入口并跳到设置里的 MT5 账户页', async () => {
    render(<AccountSwitcher />);
    await openMenu();

    await userEvent.click(screen.getByRole('menuitem', { name: '管理账户…' }));
    expect(useApp.getState().page).toBe('settings');
    expect(useApp.getState().settingsSection).toBe('accounts');
  });

  it('未保存密码的账户标注终端登录，切换前弹出应用内确认，取消则不发请求', async () => {
    const call = vi.spyOn(gateway, 'call');
    render(<AccountSwitcher />);
    await openMenu();

    expect(screen.getByText('终端登录')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('menuitem', { name: /模拟 B/ }));

    expect(await screen.findByText(/没有保存密码/)).toBeInTheDocument();
    expect(window.confirm).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: '取消' }));
    await waitFor(() =>
      expect(screen.queryByText(/没有保存密码/)).not.toBeInTheDocument(),
    );
    expect(call).not.toHaveBeenCalled();
  });

  it('有持仓时切换弹出应用内确认并说明移动止损/自动保本停止管理', async () => {
    setup([ACTIVE, { ...OTHER, hasPassword: true }]);
    useApp.setState({ positions: [{ ticket: 1 }, { ticket: 2 }] as never });
    const call = vi.spyOn(gateway, 'call').mockResolvedValue({
      activeId: 'b',
      account: ACCOUNT,
      accounts: [ACTIVE, { ...OTHER, hasPassword: true }],
      health: health([ACTIVE, OTHER], 'b'),
    } as never);

    render(<AccountSwitcher />);
    await openMenu();
    await userEvent.click(screen.getByRole('menuitem', { name: /模拟 B/ }));

    expect(await screen.findByText(/还有 2 个持仓/)).toBeInTheDocument();
    expect(screen.getByText(/移动止损和自动保本将停止管理/)).toBeInTheDocument();
    expect(window.confirm).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('button', { name: '继续切换' }));
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('account.switch', { id: 'b', force: true }, 90_000),
    );
  });

  it('添加账户弹窗默认沿用当前终端并提示共用终端，保存并切换', async () => {
    const createdHealth = health([ACTIVE, OTHER, CREATED]);
    const switchedHealth = health([ACTIVE, OTHER, CREATED], 'c');
    const call = vi.spyOn(gateway, 'call').mockImplementation((async (
      method: string,
      params: Record<string, unknown>,
    ) => {
      if (method === 'accounts.create') {
        const result: AccountMutationResult = {
          activeId: 'a',
          accounts: [ACTIVE, OTHER, CREATED],
          health: createdHealth,
        };
        return result;
      }
      if (method === 'account.switch') {
        expect(params).toEqual({ id: 'c', force: true });
        const result: SwitchAccountResult = {
          activeId: 'c',
          account: ACCOUNT,
          accounts: [ACTIVE, OTHER, CREATED],
          health: switchedHealth,
        };
        return result;
      }
      throw new Error(`unexpected ${method}`);
    }) as never);

    render(<AccountSwitcher />);
    await openMenu();
    await userEvent.click(screen.getByRole('menuitem', { name: '添加账户…' }));

    expect(await screen.findByText('添加 MT5 账户')).toBeInTheDocument();
    expect(
      screen.getByText(/该终端路径与当前账户「主账户」相同/),
    ).toBeInTheDocument();

    await userEvent.type(screen.getByLabelText('账户名称'), '模拟 C');
    await userEvent.type(screen.getByLabelText('MT5 登录号'), '1003');
    await userEvent.click(screen.getByRole('button', { name: '保存并切换' }));

    await waitFor(() =>
      expect(call).toHaveBeenCalledWith(
        'accounts.create',
        expect.objectContaining({
          label: '模拟 C',
          login: 1003,
          server: 'S1',
          terminalPath: ACTIVE.terminalPath,
        }),
      ),
    );
    // 新账户没填密码，切换前先走应用内确认
    await userEvent.click(await screen.findByRole('button', { name: '继续切换' }));
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('account.switch', { id: 'c', force: true }, 90_000),
    );
    expect(useApp.getState().toast?.text).toContain('已切换到 模拟 C');
    expect(useApp.getState().toast?.text).toContain('模拟账户可直接交易');
  });

  it('仅保存不发起切换并关闭弹窗', async () => {
    const call = vi.spyOn(gateway, 'call').mockResolvedValue({
      activeId: 'a',
      accounts: [ACTIVE, OTHER, CREATED],
      health: health([ACTIVE, OTHER, CREATED]),
    } as never);

    render(<AccountSwitcher />);
    await openMenu();
    await userEvent.click(screen.getByRole('menuitem', { name: '添加账户…' }));
    await userEvent.type(await screen.findByLabelText('账户名称'), '模拟 C');
    await userEvent.type(screen.getByLabelText('MT5 登录号'), '1003');
    await userEvent.click(screen.getByRole('button', { name: '仅保存' }));

    await waitFor(() =>
      expect(call).toHaveBeenCalledWith(
        'accounts.create',
        expect.objectContaining({ label: '模拟 C', login: 1003 }),
      ),
    );
    expect(call).not.toHaveBeenCalledWith('account.switch', expect.anything(), expect.anything());
    await waitFor(() =>
      expect(screen.queryByText('添加 MT5 账户')).not.toBeInTheDocument(),
    );
  });

  it('切换期间菜单保持打开并显示切换中', async () => {
    setup([ACTIVE, { ...OTHER, hasPassword: true }]);
    let resolveSwitch: (value: SwitchAccountResult) => void = () => {};
    vi.spyOn(gateway, 'call').mockImplementation(
      (() => new Promise<SwitchAccountResult>((resolve) => (resolveSwitch = resolve))) as never,
    );

    render(<AccountSwitcher />);
    await openMenu();
    await userEvent.click(screen.getByRole('menuitem', { name: /模拟 B/ }));

    expect(await screen.findByText('切换中…')).toBeInTheDocument();
    expect(screen.getByText('切换 MT5 账户')).toBeInTheDocument();

    resolveSwitch({
      activeId: 'b',
      account: ACCOUNT,
      accounts: [ACTIVE, { ...OTHER, hasPassword: true }],
      health: health([ACTIVE, OTHER], 'b'),
    });
    await waitFor(() =>
      expect(useApp.getState().toast?.text).toContain('已切换到 模拟 B'),
    );
    expect(useApp.getState().toast?.text).toContain('模拟账户可直接交易');
  });
});
