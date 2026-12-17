import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gateway } from '../gateway/client';
import type { Position, PositionPlan, SymbolInfo } from '../gateway/types';
import { useApp } from '../store/useApp';
import { TradeDock } from './TradeDock';

const POSITION = {
  ticket: 1,
  identifier: 1,
  symbol: 'XAUUSD',
  side: 'buy',
  volume: 0.1,
  openPrice: 2000,
  sl: 1990,
  tp: 2020,
  profit: 12.5,
  swap: 0,
  commission: -0.5,
  magic: 0,
  comment: '',
  openTime: 1_763_200_000,
} as Position;

const USTEC_INFO = {
  name: 'USTEC',
  description: 'US 100 Index Cash',
  digits: 2,
  point: 0.01,
  tickSize: 0.01,
  tickValue: 0.01,
  contractSize: 1,
  minVolume: 0.01,
  maxVolume: 100,
  volumeStep: 0.01,
  stopsLevelPoints: 5,
  freezeLevelPoints: 0,
  spreadPoints: 173,
  tradeMode: 4,
  fillingMode: 2,
  visible: true,
  currency: 'USD',
  marginMode: 'hedging',
} as SymbolInfo;

const USTEC_POSITION = {
  ...POSITION,
  ticket: 2,
  identifier: 2,
  symbol: 'USTEC',
  side: 'sell',
  volume: 0.5,
  openPrice: 26713,
  sl: 26938.19,
  tp: 26202.91,
  profit: -10.2,
  swap: 0,
  commission: 0,
  magic: 260511,
} as Position;

function reset() {
  window.localStorage.clear();
  useApp.setState({
    positions: [],
    orders: [],
    symbols: [],
    symbol: 'XAUUSD',
    quote: null,
    dockTab: 'positions',
    dockCollapsed: false,
    dockHeight: 208,
    planDraft: null,
  });
}

describe('TradeDock', () => {
  beforeEach(reset);
  afterEach(() => vi.restoreAllMocks());

  it('显示四个页签和空态', () => {
    render(<TradeDock />);

    expect(screen.getByRole('tab', { name: /持仓/ })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /挂单/ })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /成交/ })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /已平仓/ })).toBeInTheDocument();
    expect(screen.getByText('当前没有持仓')).toBeInTheDocument();
  });

  it('切到挂单页签显示挂单空态', async () => {
    const user = userEvent.setup();
    render(<TradeDock />);

    await user.click(screen.getByRole('tab', { name: /挂单/ }));

    expect(screen.getByText('当前没有挂单')).toBeInTheDocument();
    expect(useApp.getState().dockTab).toBe('orders');
  });

  it('持仓行显示方向、手数与盈亏，并可展开设置', async () => {
    useApp.setState({ positions: [POSITION] });
    const user = userEvent.setup();
    render(<TradeDock />);

    expect(screen.getByText('XAUUSD')).toBeInTheDocument();
    expect(screen.getByText('+12.50')).toBeInTheDocument();
    expect(screen.getByText('平掉一半')).toBeInTheDocument();

    await user.click(screen.getByText('XAUUSD'));

    expect(screen.getByLabelText('XAUUSD 止损价')).toHaveValue('1990.00000');
    expect(screen.getByLabelText('XAUUSD 止盈价')).toHaveValue('2020.00000');
  });

  it('平掉一半只平仓，不改动止损', async () => {
    useApp.setState({ positions: [POSITION] });
    const call = vi.spyOn(gateway, 'call').mockResolvedValue({});
    const user = userEvent.setup();
    render(<TradeDock />);

    await user.click(screen.getByRole('button', { name: '平掉一半' }));
    await user.click(screen.getByRole('button', { name: '确认？' }));

    const closes = call.mock.calls.filter(([method]) => method === 'position.close');
    expect(closes).toHaveLength(1);
    expect(closes[0][1]).toEqual({ ticket: 1, volume: 0.05 });
    expect(useApp.getState().toast?.text).toBe('已平 0.05 手');
  });

  it('展开后可填写任意比例，按步长向下取整', async () => {
    useApp.setState({ positions: [POSITION] });
    const call = vi.spyOn(gateway, 'call').mockResolvedValue({});
    const user = userEvent.setup();
    render(<TradeDock />);

    await user.click(screen.getByText('XAUUSD'));
    const input = screen.getByLabelText('XAUUSD 平仓比例（%）');
    await user.clear(input);
    await user.type(input, '25');

    expect(screen.getByText('将平 0.02 手 · 剩 0.08 手')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '平 0.02 手' }));
    await user.click(screen.getByRole('button', { name: '确认？' }));

    const closes = call.mock.calls.filter(([method]) => method === 'position.close');
    expect(closes).toHaveLength(1);
    expect(closes[0][1]).toEqual({ ticket: 1, volume: 0.02 });
  });

  it('勾选平后移保本时带上保本偏移', async () => {
    useApp.setState({ positions: [POSITION], breakevenOffset: 6 });
    const call = vi.spyOn(gateway, 'call').mockResolvedValue({});
    const user = userEvent.setup();
    render(<TradeDock />);

    await user.click(screen.getByText('XAUUSD'));
    const input = screen.getByLabelText('XAUUSD 平仓比例（%）');
    await user.clear(input);
    await user.type(input, '30');
    await user.click(screen.getByRole('checkbox', { name: '平后移保本' }));

    await user.click(screen.getByRole('button', { name: '平 0.03 手' }));
    await user.click(screen.getByRole('button', { name: '确认？' }));

    const closes = call.mock.calls.filter(([method]) => method === 'position.close');
    expect(closes).toHaveLength(1);
    expect(closes[0][1]).toEqual({
      ticket: 1,
      volume: 0.03,
      moveToBe: true,
      beOffsetPoints: 6,
    });
  });

  it('比例超出 1–99% 时禁用提交', async () => {
    useApp.setState({ positions: [POSITION] });
    const user = userEvent.setup();
    render(<TradeDock />);

    await user.click(screen.getByText('XAUUSD'));
    const input = screen.getByLabelText('XAUUSD 平仓比例（%）');
    await user.clear(input);
    await user.type(input, '100');

    expect(screen.getByText('比例需在 1–99% 之间')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '平 0.00 手' })).toBeDisabled();
  });

  it('加一档先出预览，确认后才提交', async () => {
    const plan: PositionPlan = {
      entry: 2000,
      risk: 10,
      side: 'buy',
      initialVolume: 0.1,
      volumeBase: 'initial',
      steps: [
        {
          id: 'done-1r',
          price: 2010,
          closePercent: 50,
          moveBreakeven: false,
          done: true,
          skipped: false,
          atR: 1,
        },
      ],
      source: 'manual',
    };
    useApp.setState({ positions: [{ ...POSITION, tp: 2040, plan }] });
    const call = vi.spyOn(gateway, 'call').mockResolvedValue({});
    const user = userEvent.setup();
    render(<TradeDock />);

    await user.click(screen.getByText('XAUUSD'));
    await user.click(screen.getByRole('button', { name: /加一档/ }));

    // 默认价跳过已完成的 1R，落在 2R；比例只分剩余预算，与最终止盈平分
    expect(screen.getByText('2020.00000')).toBeInTheDocument();
    expect(screen.getByLabelText('新档平仓比例')).toHaveValue('25');
    expect(call.mock.calls.some(([method]) => method === 'position.plan.add')).toBe(
      false,
    );

    await user.click(screen.getByRole('button', { name: '确认' }));

    const adds = call.mock.calls.filter(([method]) => method === 'position.plan.add');
    expect(adds).toHaveLength(1);
    expect(adds[0][1]).toEqual({
      ticket: 1,
      price: 2020,
      closePercent: 25,
      breakevenOffsetPoints: expect.any(Number),
      rebalance: false,
    });
    // 加档不再重排已有档位，前端也不单独 update
    expect(call.mock.calls.some(([method]) => method === 'position.plan.update')).toBe(
      false,
    );
  });

  it('只移保本档提交空比例并勾上保本', async () => {
    const plan: PositionPlan = {
      entry: 2000,
      risk: 10,
      side: 'buy',
      initialVolume: 0.1,
      volumeBase: 'initial',
      steps: [],
      source: 'manual',
    };
    useApp.setState({ positions: [{ ...POSITION, plan }] });
    const call = vi.spyOn(gateway, 'call').mockResolvedValue({});
    const user = userEvent.setup();
    render(<TradeDock />);

    await user.click(screen.getByText('XAUUSD'));
    await user.click(screen.getByRole('button', { name: /只移保本/ }));

    expect(screen.getByLabelText('新增分批预览')).toBeInTheDocument();
    expect(screen.getByText('只移保本', { selector: 'span' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '确认' }));

    const adds = call.mock.calls.filter(([method]) => method === 'position.plan.add');
    expect(adds).toHaveLength(1);
    expect(adds[0][1]).toMatchObject({
      ticket: 1,
      closePercent: null,
      moveBreakeven: true,
      rebalance: false,
    });
    expect(useApp.getState().toast?.text).toMatch(/已添加只移保本/);
  });

  it('只移保本档显示文字而不是空比例输入框', async () => {
    const plan: PositionPlan = {
      entry: 2000,
      risk: 10,
      side: 'buy',
      initialVolume: 0.1,
      volumeBase: 'initial',
      steps: [
        {
          id: 'be',
          price: 2015,
          closePercent: null,
          moveBreakeven: true,
          done: false,
          skipped: false,
          atR: 1.5,
        },
      ],
      source: 'template',
    };
    useApp.setState({ positions: [{ ...POSITION, plan }] });
    const user = userEvent.setup();
    render(<TradeDock />);

    await user.click(screen.getByText('XAUUSD'));

    expect(screen.getByText('只移保本')).toBeInTheDocument();
    expect(screen.queryByLabelText('2015.00000 分批比例')).toBeNull();
  });

  it('加档只新增这一档，不改动已有档位', async () => {
    const plan: PositionPlan = {
      entry: 2000,
      risk: 10,
      side: 'buy',
      initialVolume: 0.1,
      volumeBase: 'initial',
      steps: [
        {
          id: 'live-1r',
          price: 2010,
          closePercent: 50,
          moveBreakeven: false,
          done: false,
          skipped: false,
          atR: 1,
        },
      ],
      source: 'manual',
    };
    useApp.setState({ positions: [{ ...POSITION, tp: 2040, plan }] });
    const call = vi.spyOn(gateway, 'call').mockResolvedValue({});
    const user = userEvent.setup();
    render(<TradeDock />);

    await user.click(screen.getByText('XAUUSD'));
    await user.click(screen.getByRole('button', { name: /加一档/ }));

    const input = screen.getByLabelText('新档平仓比例');
    expect(input).toHaveValue('25');
    expect(input).not.toHaveAttribute('readonly');

    await user.click(screen.getByRole('button', { name: '确认' }));

    const adds = call.mock.calls.filter(([method]) => method === 'position.plan.add');
    expect(adds).toHaveLength(1);
    expect(adds[0][1]).toEqual({
      ticket: 1,
      price: 2020,
      closePercent: 25,
      breakevenOffsetPoints: expect.any(Number),
      rebalance: false,
    });
    expect(call.mock.calls.some(([method]) => method === 'position.plan.update')).toBe(
      false,
    );
  });

  it('删除一档只删这一档，不重排其它档位', async () => {
    const plan: PositionPlan = {
      entry: 2000,
      risk: 10,
      side: 'buy',
      initialVolume: 0.1,
      volumeBase: 'initial',
      steps: [
        {
          id: 'a',
          price: 2010,
          closePercent: 25,
          moveBreakeven: false,
          done: false,
          skipped: false,
          atR: 1,
        },
        {
          id: 'b',
          price: 2020,
          closePercent: 25,
          moveBreakeven: false,
          done: false,
          skipped: false,
          atR: 2,
        },
        {
          id: 'c',
          price: 2030,
          closePercent: 25,
          moveBreakeven: false,
          done: false,
          skipped: false,
          atR: 3,
        },
      ],
      source: 'manual',
    };
    useApp.setState({ positions: [{ ...POSITION, tp: 2040, plan }] });
    const call = vi.spyOn(gateway, 'call').mockResolvedValue({});
    const user = userEvent.setup();
    render(<TradeDock />);

    await user.click(screen.getByText('XAUUSD'));
    await user.click(screen.getByRole('button', { name: '删除 2020 分批' }));

    const removes = call.mock.calls.filter(([method]) => method === 'position.plan.remove');
    expect(removes).toHaveLength(1);
    expect(removes[0][1]).toEqual({ ticket: 1, stepId: 'b', rebalance: false });
    expect(useApp.getState().toast?.text).toBe('已删除该分批档位');
  });

  it('新档比例可以按输入值提交', async () => {
    useApp.setState({ positions: [{ ...POSITION, tp: 2040 }] });
    const call = vi.spyOn(gateway, 'call').mockResolvedValue({});
    const user = userEvent.setup();
    render(<TradeDock />);

    await user.click(screen.getByText('XAUUSD'));
    await user.click(screen.getByRole('button', { name: /加一档/ }));

    const input = screen.getByLabelText('新档平仓比例');
    await user.clear(input);
    await user.type(input, '30');
    await user.click(screen.getByRole('button', { name: '确认' }));

    const adds = call.mock.calls.filter(([method]) => method === 'position.plan.add');
    expect(adds).toHaveLength(1);
    expect(adds[0][1]).toMatchObject({ closePercent: 30, rebalance: false });
  });

  it('可以单独修改某一档的平仓比例', async () => {
    const plan: PositionPlan = {
      entry: 2000,
      risk: 10,
      side: 'buy',
      initialVolume: 0.1,
      volumeBase: 'initial',
      steps: [
        {
          id: 'a',
          price: 2010,
          closePercent: 50,
          moveBreakeven: false,
          done: false,
          skipped: false,
          atR: 1,
        },
        {
          id: 'b',
          price: 2020,
          closePercent: 25,
          moveBreakeven: false,
          done: false,
          skipped: false,
          atR: 2,
        },
      ],
      source: 'manual',
    };
    useApp.setState({ positions: [{ ...POSITION, tp: 2040, plan }] });
    const call = vi.spyOn(gateway, 'call').mockResolvedValue({});
    const user = userEvent.setup();
    render(<TradeDock />);

    await user.click(screen.getByText('XAUUSD'));
    const input = screen.getByLabelText('2010.00000 分批比例');
    await user.clear(input);
    await user.type(input, '40{Enter}');

    await waitFor(() =>
      expect(
        call.mock.calls.filter(([method]) => method === 'position.plan.update'),
      ).toHaveLength(1),
    );
    const updates = call.mock.calls.filter(([method]) => method === 'position.plan.update');
    expect(updates[0][1]).toEqual({ ticket: 1, stepId: 'a', closePercent: 40 });
    expect(useApp.getState().toast?.text).toBe('已改为平 40%');
  });

  it('单档比例超过剩余预算时拒绝并还原输入', async () => {
    const plan: PositionPlan = {
      entry: 2000,
      risk: 10,
      side: 'buy',
      initialVolume: 0.1,
      volumeBase: 'initial',
      steps: [
        {
          id: 'a',
          price: 2010,
          closePercent: 50,
          moveBreakeven: false,
          done: false,
          skipped: false,
          atR: 1,
        },
        {
          id: 'b',
          price: 2020,
          closePercent: 25,
          moveBreakeven: false,
          done: false,
          skipped: false,
          atR: 2,
        },
      ],
      source: 'manual',
    };
    useApp.setState({ positions: [{ ...POSITION, tp: 2040, plan }] });
    const call = vi.spyOn(gateway, 'call').mockResolvedValue({});
    const user = userEvent.setup();
    render(<TradeDock />);

    await user.click(screen.getByText('XAUUSD'));
    const input = screen.getByLabelText('2010.00000 分批比例');
    await user.clear(input);
    await user.type(input, '80{Enter}');

    expect(
      call.mock.calls.some(([method]) => method === 'position.plan.update'),
    ).toBe(false);
    expect(useApp.getState().toast?.text).toBe('各档合计不能超过 100%');
    expect(input).toHaveValue(50);
  });

  it('图上拖出的草稿会自动展开持仓，确认后清掉共享草稿', async () => {
    const plan: PositionPlan = {
      entry: 2000,
      risk: 10,
      side: 'buy',
      initialVolume: 0.1,
      volumeBase: 'initial',
      steps: [
        {
          id: 'done-1r',
          price: 2010,
          closePercent: 50,
          moveBreakeven: false,
          done: true,
          skipped: false,
          atR: 1,
        },
      ],
      source: 'manual',
    };
    useApp.setState({
      positions: [{ ...POSITION, tp: 2040, plan }],
      planDraft: { ticket: 1, price: 2020, percent: '25' },
    });
    const call = vi.spyOn(gateway, 'call').mockResolvedValue({});
    const user = userEvent.setup();
    render(<TradeDock />);

    // 不需要手动点开持仓：草稿一到就展开并显示预览
    expect(screen.getByLabelText('新增分批预览')).toBeInTheDocument();
    expect(screen.getByLabelText('新档平仓比例')).toHaveValue('25');
    // 自动展开也要同步止损/止盈，否则点保存会拿空值把止损止盈清掉
    expect(screen.getByLabelText('XAUUSD 止损价')).toHaveValue('1990.00000');
    expect(screen.getByLabelText('XAUUSD 止盈价')).toHaveValue('2040.00000');

    await user.click(screen.getByRole('button', { name: '确认' }));

    const adds = call.mock.calls.filter(([method]) => method === 'position.plan.add');
    expect(adds).toHaveLength(1);
    expect(adds[0][1]).toEqual({
      ticket: 1,
      price: 2020,
      closePercent: 25,
      breakevenOffsetPoints: expect.any(Number),
      rebalance: false,
    });
    expect(useApp.getState().planDraft).toBeNull();
  });

  it('持仓止损被外部更新时同步输入，但不覆盖正在编辑的值', async () => {
    useApp.setState({ positions: [POSITION] });
    const user = userEvent.setup();
    render(<TradeDock />);

    await user.click(screen.getByText('XAUUSD'));
    act(() => useApp.getState().setPositions([{ ...POSITION, sl: 1995 }]));
    expect(screen.getByLabelText('XAUUSD 止损价')).toHaveValue('1995.00000');

    const sl = screen.getByLabelText('XAUUSD 止损价');
    await user.clear(sl);
    await user.type(sl, '1985');
    act(() => useApp.getState().setPositions([{ ...POSITION, sl: 1997 }]));
    expect(sl).toHaveValue('1985');
  });

  it('保存只在输入变化后可用，不允许清空止损但可清空止盈', async () => {
    useApp.setState({ positions: [POSITION] });
    const call = vi.spyOn(gateway, 'call').mockResolvedValue({});
    const user = userEvent.setup();
    render(<TradeDock />);

    await user.click(screen.getByText('XAUUSD'));

    const save = screen.getByRole('button', { name: '保存' });
    expect(save).toBeDisabled();

    await user.clear(screen.getByLabelText('XAUUSD 止损价'));
    expect(save).toBeEnabled();

    await user.click(save);
    expect(useApp.getState().toast?.text).toBe('不允许清除止损，持仓必须保留止损');
    expect(call.mock.calls.some(([method]) => method === 'position.modify')).toBe(false);

    // 恢复止损、只清空止盈即可保存
    await user.type(screen.getByLabelText('XAUUSD 止损价'), '1990');
    await user.clear(screen.getByLabelText('XAUUSD 止盈价'));
    await user.click(save);

    const modifies = call.mock.calls.filter(([method]) => method === 'position.modify');
    expect(modifies).toHaveLength(1);
    expect(modifies[0][1]).toEqual({ ticket: 1, sl: 1990, tp: 0 });
  });

  it('清空分批计划要二次确认', async () => {
    const plan: PositionPlan = {
      entry: 2000,
      risk: 10,
      side: 'buy',
      initialVolume: 0.1,
      volumeBase: 'initial',
      steps: [
        {
          id: 'live-1r',
          price: 2010,
          closePercent: 50,
          moveBreakeven: false,
          done: false,
          skipped: false,
          atR: 1,
        },
      ],
      source: 'manual',
    };
    useApp.setState({ positions: [{ ...POSITION, plan }] });
    const call = vi.spyOn(gateway, 'call').mockResolvedValue({});
    const user = userEvent.setup();
    render(<TradeDock />);

    await user.click(screen.getByText('XAUUSD'));
    await user.click(screen.getByRole('button', { name: '清空计划' }));

    expect(screen.getByRole('button', { name: '确认清空？' })).toBeInTheDocument();
    expect(call.mock.calls.some(([method]) => method === 'position.plan.clear')).toBe(false);

    await user.click(screen.getByRole('button', { name: '确认清空？' }));

    const clears = call.mock.calls.filter(([method]) => method === 'position.plan.clear');
    expect(clears).toHaveLength(1);
    expect(clears[0][1]).toEqual({ ticket: 1 });
  });

  it('清仓按钮写清作用域，二次点击才确认', async () => {
    const user = userEvent.setup();
    render(<TradeDock />);

    const flatten = screen.getByRole('button', { name: '平掉 XAUUSD 全部' });
    const closeAll = screen.getByRole('button', { name: '平掉账户全部' });
    expect(flatten).toHaveAttribute('title', '平掉 XAUUSD 的全部持仓，并撤销该品种挂单');

    await user.click(flatten);
    expect(screen.getByRole('button', { name: '确认平掉 XAUUSD 全部？' })).toBeInTheDocument();

    await user.click(closeAll);
    expect(screen.getByRole('button', { name: '确认平掉所有品种？' })).toBeInTheDocument();
  });

  it('USTEC 移动止损按指数点输入，并换算成网关点数', async () => {
    useApp.setState({
      symbols: [USTEC_INFO],
      positions: [USTEC_POSITION],
      quote: {
        symbol: 'USTEC',
        bid: 26730.03,
        ask: 26731.78,
        time: 1,
        timeMs: 1,
      },
    });
    const call = vi.spyOn(gateway, 'call').mockResolvedValue({ distancePoints: 10_000 });
    const user = userEvent.setup();
    render(<TradeDock />);

    await user.click(screen.getByText('USTEC'));

    const input = screen.getByLabelText('USTEC 移动止损距离（指数点）');
    expect(input).toHaveValue('100');
    expect(screen.getByText(/10,000 点/)).toBeInTheDocument();
    expect(screen.getByText(/上方止损 26831.78/)).toBeInTheDocument();
    expect(screen.getByText(/若触发约 -59.39/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '启动' }));

    const sets = call.mock.calls.filter(([method]) => method === 'position.trailing.set');
    expect(sets).toHaveLength(1);
    expect(sets[0][1]).toEqual({ ticket: 2, distancePoints: 10_000, stepPoints: 1 });
    expect(useApp.getState().toast?.text).toBe('移动止损已启动：跟随 100 指数点');
  });

  it('移动止损单位可在指数点和点之间切换', async () => {
    useApp.setState({ symbols: [USTEC_INFO], positions: [USTEC_POSITION] });
    const user = userEvent.setup();
    render(<TradeDock />);

    await user.click(screen.getByText('USTEC'));
    expect(screen.getByLabelText('USTEC 移动止损距离（指数点）')).toHaveValue('100');

    await user.click(screen.getByRole('button', { name: '指数点' }));
    expect(screen.getByLabelText('USTEC 移动止损距离（点）')).toHaveValue('10000');

    await user.click(screen.getByRole('button', { name: '点' }));
    expect(screen.getByLabelText('USTEC 移动止损距离（指数点）')).toHaveValue('100');
  });

  it('已有移损计划用自然单位显示', async () => {
    useApp.setState({
      symbols: [USTEC_INFO],
      positions: [
        {
          ...USTEC_POSITION,
          trailing: { distancePoints: 10_000, stepPoints: 1, activatedAt: 1 },
        },
      ],
    });
    const user = userEvent.setup();
    render(<TradeDock />);

    await user.click(screen.getByText('USTEC'));

    expect(screen.getByText(/跟随 100 指数点/)).toBeInTheDocument();
    expect(screen.getByLabelText('USTEC 移动止损距离（指数点）')).toHaveValue('100');
    expect(screen.getByRole('button', { name: '更新' })).toBeInTheDocument();
  });

  it('黄金按美元输入，并给出下方止损与风险', async () => {
    const gold = {
      ...USTEC_INFO,
      name: 'XAUUSD',
      description: 'Gold vs US Dollar',
      stopsLevelPoints: 0,
      spreadPoints: 25,
      tickValue: 1,
    } as SymbolInfo;
    useApp.setState({
      symbols: [gold],
      positions: [POSITION],
      quote: { symbol: 'XAUUSD', bid: 2000, ask: 2000.2, time: 1, timeMs: 1 },
    });
    const user = userEvent.setup();
    render(<TradeDock />);

    await user.click(screen.getByText('XAUUSD'));

    expect(screen.getByLabelText('XAUUSD 移动止损距离（美元）')).toHaveValue('2');
    expect(screen.getByText(/= 200 点/)).toBeInTheDocument();
    expect(screen.getByText(/下方止损 1998.00/)).toBeInTheDocument();
    expect(screen.getByText(/若触发约 -20.00/)).toBeInTheDocument();
  });

  it('收起后只留一条摘要，展开恢复原高度', async () => {
    const user = userEvent.setup();
    render(<TradeDock />);

    await user.click(screen.getByRole('button', { name: '收起托盘' }));

    expect(useApp.getState().dockCollapsed).toBe(true);
    expect(document.querySelector('[data-dock]')).toHaveStyle({ height: '32px' });
    expect(window.localStorage.getItem('mytrade.dockCollapsed')).toBe('1');
    // 收起后只留一条摘要：页签行和清仓按钮都不能再渲染出来，
    // 否则会被 32px 的托盘高度撑到状态栏上
    expect(screen.queryByRole('tab')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '收起托盘' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '展开托盘' }));
    expect(useApp.getState().dockCollapsed).toBe(false);
  });

  it('高度会被夹在 120–480 之间并持久化', () => {
    useApp.getState().setDockHeight(300);
    expect(useApp.getState().dockHeight).toBe(300);
    expect(window.localStorage.getItem('mytrade.dockHeight')).toBe('300');

    useApp.getState().setDockHeight(9999);
    expect(useApp.getState().dockHeight).toBe(480);

    useApp.getState().setDockHeight(10);
    expect(useApp.getState().dockHeight).toBe(120);
  });
});
