import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Account } from '../gateway/types';
import { useApp } from '../store/useApp';
import { StatsScopePicker } from './StatsScopePicker';

const ACCOUNT: Account = {
  login: 1000123,
  server: 'Synthetic-Server',
  company: 'Synthetic',
  name: '合成账户',
  currency: 'USD',
  leverage: 100,
  balance: 10000,
  equity: 10000,
  margin: 0,
  freeMargin: 10000,
  marginLevel: 0,
  marginMode: 'hedging',
  tradeAllowed: true,
  accountType: 'demo',
};

describe('StatsScopePicker', () => {
  beforeEach(() => {
    window.localStorage.clear();
    useApp.setState({
      privacy: false,
      page: 'reports',
      account: ACCOUNT,
      statsScope: { mode: 'current', logins: [] },
    });
  });

  it('当前账户优先显示登录号而不是服务器名', () => {
    render(<StatsScopePicker />);

    const trigger = screen.getByRole('button', { name: /^统计范围/ });
    expect(trigger).toHaveTextContent('当前账户 · 1000123');
    expect(trigger).not.toHaveTextContent('Synthetic-Server');
  });

  it('隐私模式遮住范围标签里的登录号', () => {
    useApp.setState({ privacy: true });
    render(<StatsScopePicker />);

    const trigger = screen.getByRole('button', { name: /^统计范围/ });
    expect(trigger).toHaveTextContent('当前账户 · ••••');
    expect(trigger).not.toHaveTextContent('1000123');
  });
});
