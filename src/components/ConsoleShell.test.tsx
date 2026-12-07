import { useEffect } from 'react';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Order, Position } from '../gateway/types';
import { useApp } from '../store/useApp';
import { ConsoleShell } from './ConsoleShell';

function resetApp() {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  useApp.setState({
    page: 'overview',
    conn: 'closed',
    health: null,
    account: null,
    positions: [],
    orders: [],
    riskStatus: null,
    privacy: false,
    paletteOpen: false,
    settingsSection: 'appearance',
    settingsReturn: null,
    recordsTab: 'list',
    insightsTab: 'reports',
    disciplineTab: 'strategy',
    exportDays: 30,
    toast: null,
  });
}

function renderShell() {
  return render(
    <ConsoleShell>
      <div>页面内容</div>
    </ConsoleShell>,
  );
}

describe('ConsoleShell', () => {
  beforeEach(resetApp);

  it('显示五个分组标题和六个顶层入口', () => {
    renderShell();

    for (const label of ['工作台', '复盘', '记录', '分析', '纪律']) {
      const matches = screen.getAllByText(label);
      // 分组标题是纯文本，不在任何按钮里；「分析」「纪律」同时是入口按钮
      expect(matches.some((el) => el.closest('button') === null)).toBe(true);
    }

    for (const label of ['概览', '交易台', '历史复盘', '交易日志', '分析', '纪律']) {
      expect(screen.getByRole('button', { name: new RegExp(label) })).toBeInTheDocument();
    }
  });

  it('点击顶层入口调用 setPage 切换页面', async () => {
    const user = userEvent.setup();
    renderShell();

    const entries: [string, string][] = [
      ['概览', 'overview'],
      ['交易台', 'trade'],
      ['历史复盘', 'replay'],
      ['交易日志', 'records'],
      ['分析', 'insights'],
      ['纪律', 'discipline'],
    ];

    for (const [label, page] of entries) {
      await user.click(screen.getByRole('button', { name: new RegExp(label) }));
      expect(useApp.getState().page).toBe(page);
    }
  });

  // 概览 ↔ 交易台来回切时，图表所在的子树必须保持挂载：
  // 一旦被卸载重建，图表 widget 会重新创建，指标/画线跟着丢。
  it('切页与导航浮层开合都不卸载内容容器', () => {
    let mounts = 0;
    function ChartStub() {
      useEffect(() => {
        mounts += 1;
      }, []);
      return <div>chart-stub</div>;
    }

    render(
      <ConsoleShell>
        <ChartStub />
      </ConsoleShell>,
    );
    expect(mounts).toBe(1);

    act(() => useApp.getState().setPage('trade'));
    act(() => useApp.getState().setPage('overview'));
    act(() => useApp.getState().setPage('trade'));
    act(() => useApp.getState().setRailPinned(true));
    act(() => useApp.getState().setRailPinned(false));

    expect(mounts).toBe(1);
    expect(screen.getByText('chart-stub')).toBeInTheDocument();
  });

  it('复盘页侧栏显示「复盘模式 · 不连接实盘」', () => {
    useApp.setState({ page: 'replay' });
    renderShell();

    expect(screen.getByText('复盘模式 · 不连接实盘')).toBeInTheDocument();
    expect(screen.getByText('未选择复盘会话')).toBeInTheDocument();
  });

  it('更多菜单里切换隐私模式', async () => {
    const user = userEvent.setup();
    useApp.setState({ privacy: false });
    renderShell();

    await user.click(screen.getByRole('button', { name: '更多' }));
    const item = await screen.findByRole('menuitem', { name: /隐私模式/ });
    await user.click(item);

    expect(useApp.getState().privacy).toBe(true);
  });

  it('徽标数量进入读屏名称', () => {
    useApp.setState({
      positions: [{ ticket: 1 }] as unknown as Position[],
      orders: [{ ticket: 2 }] as unknown as Order[],
    });
    renderShell();

    const trade = screen.getByRole('button', { name: '交易台，1 个持仓' });
    expect(within(trade).getByText('1')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '概览，1 个挂单' })).toBeInTheDocument();
  });
});
