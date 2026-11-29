import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { gateway } from '../gateway/client';
import { useApp } from '../store/useApp';
import type { ProcessScore } from '../gateway/types';
import { ScoreView } from './Score';

/** 合成评分：日期为 2026 年，样本与分数为合成数字 */
function makeScore(days: number): ProcessScore {
  return {
    version: 1,
    score: 72,
    sample: { trades: 30, rTrades: 20, days },
    windowStart: '2026-09-01',
    windowEnd: '2026-11-29',
    components: [],
    note: null,
  };
}

function mockScore() {
  return vi
    .spyOn(gateway, 'call')
    .mockImplementation((async (method: string, params: { days?: number }) => {
      if (method === 'score.get') return makeScore(params.days ?? 90);
      throw new Error(`未预置的方法：${method}`);
    }) as typeof gateway.call);
}

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  useApp.setState({
    account: null,
    privacy: false,
    conn: 'open',
    statsScope: { mode: 'current', logins: [] },
  });
});

describe('ScoreView', () => {
  it('默认按当前账户请求', async () => {
    const call = mockScore();
    render(<ScoreView />);

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('score.get', { days: 90 });
    });
    expect(screen.queryByRole('button', { name: /统计范围/ })).toBeNull();
  });

  it('全部账户时请求携带 scope 并显示范围标记', async () => {
    useApp.setState({ statsScope: { mode: 'all', logins: [] } });
    const call = mockScore();
    render(<ScoreView />);

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('score.get', {
        days: 90,
        scope: { mode: 'all', logins: [] },
      });
    });
    expect(
      screen.getByRole('button', { name: /统计范围：全部账户/ }),
    ).toBeInTheDocument();
  });
});
