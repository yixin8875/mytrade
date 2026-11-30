import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { gateway } from '../gateway/client';
import { useApp } from '../store/useApp';
import type { StabilitySummary } from '../gateway/types';
import { StabilityPanel } from './Stability';

type CallImpl = (
  method: string,
  params?: Record<string, unknown>,
  timeoutMs?: number,
) => Promise<unknown>;

function summary(overrides: Partial<StabilitySummary> = {}): StabilitySummary {
  return {
    generatedAt: 1764500000,
    days: 7,
    timezone: 'local',
    process: {
      version: '0.9.16',
      bootId: 'boot-1',
      startedAt: 1764000000,
      uptimeSec: 500000,
      starts: 2,
      restartsDuringSession: 1,
    },
    connection: {
      connected: true,
      connects: 3,
      disconnects: 1,
      disconnectSec: 125,
      connectFailed: 0,
    },
    commands: {
      total: 40,
      errors: 2,
      timeouts: 1,
      unknown: 1,
      slow: 3,
      p50Ms: 20,
      p95Ms: 120,
      maxMs: 200,
    },
    reconcile: { runs: 4, notFound: 1, notApplied: 1, skipped: 0 },
    plans: { stepFailures: 1, intentsRecovered: 2, intentsDropped: 1 },
    risk: {
      unavailable: 1,
      blocked: 5,
      topReasons: [{ reason: 'daily_loss', count: 3 }],
    },
    byDay: [
      {
        day: '2026-11-30',
        starts: 2,
        restarts: 1,
        connects: 3,
        disconnects: 1,
        disconnectSec: 125,
        connectFailed: 0,
        commands: 40,
        errors: 2,
        timeouts: 1,
        unknown: 1,
        slow: 3,
        p50Ms: 20,
        p95Ms: 120,
        reconcileRuns: 4,
        reconcileNotFound: 1,
        reconcileNotApplied: 1,
        reconcileSkipped: 0,
        planFailures: 1,
        intentsRecovered: 2,
        intentsDropped: 1,
        riskUnavailable: 1,
        riskBlocked: 5,
      },
    ],
    recent: [
      {
        ts: 1764500000,
        kind: 'mt5.disconnect',
        severity: 'warn',
        method: null,
        durationMs: null,
        detail: { reason: '掉线' },
      },
    ],
    ...overrides,
  };
}

function resetApp() {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  useApp.setState({ conn: 'open', toast: null });
}

function mockGateway(values: Record<string, unknown>) {
  const impl: CallImpl = (method) =>
    Promise.resolve(method in values ? values[method] : null);
  return vi.spyOn(gateway, 'call').mockImplementation(impl as unknown as typeof gateway.call);
}

describe('StabilityPanel', () => {
  beforeEach(resetApp);

  it('连接后自动拉取 7 天数据并渲染关键指标', async () => {
    const spy = mockGateway({ 'system.stability': summary() });
    render(<StabilityPanel />);

    expect(await screen.findByText('v0.9.16')).toBeInTheDocument();
    expect(spy).toHaveBeenCalledWith('system.stability', { days: 7 });
    expect(screen.getByText('已连接')).toBeInTheDocument();
    expect(screen.getByText('daily_loss × 3')).toBeInTheDocument();
    expect(screen.getByText('11-30')).toBeInTheDocument();
    expect(screen.getByText('mt5.disconnect')).toBeInTheDocument();
  });

  it('切换到 14 天重新查询', async () => {
    const user = userEvent.setup();
    const spy = mockGateway({ 'system.stability': summary({ days: 14 }) });
    render(<StabilityPanel />);
    await screen.findByText('v0.9.16');

    await user.click(screen.getByRole('button', { name: '14 天' }));

    await waitFor(() =>
      expect(spy).toHaveBeenCalledWith('system.stability', { days: 14 }),
    );
    expect(await screen.findByText('本机时区 · 14 天')).toBeInTheDocument();
  });

  it('命令耗时为 0 时显示 <1 ms', async () => {
    mockGateway({
      'system.stability': summary({
        commands: {
          total: 3,
          errors: 0,
          timeouts: 0,
          unknown: 0,
          slow: 0,
          p50Ms: 0,
          p95Ms: 0,
          maxMs: 0,
        },
      }),
    });
    render(<StabilityPanel />);

    await screen.findByText('v0.9.16');
    expect(screen.getAllByText('<1 ms')).toHaveLength(3);
  });

  it('没有告警时显示空态', async () => {
    mockGateway({ 'system.stability': summary({ recent: [] }) });
    render(<StabilityPanel />);

    expect(await screen.findByText('这段时间没有 warn / error 事件')).toBeInTheDocument();
  });

  it('导出 JSON 触发下载并提示', async () => {
    const user = userEvent.setup();
    mockGateway({ 'system.stability': summary() });
    const createObjectURL = vi.fn(() => 'blob:stability');
    const revokeObjectURL = vi.fn();
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    render(<StabilityPanel />);
    await screen.findByText('v0.9.16');

    await user.click(screen.getByRole('button', { name: '导出 JSON' }));

    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(click).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(useApp.getState().toast?.text).toBe('稳定性数据已导出');
    click.mockRestore();
  });
});
