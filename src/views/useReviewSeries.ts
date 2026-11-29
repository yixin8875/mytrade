import { useCallback, useEffect, useState } from 'react';
import { gateway } from '../gateway/client';
import { statsScopeArg, statsScopeKey, useApp } from '../store/useApp';
import type { TrendSeries } from '../gateway/types';

/**
 * 复盘的区间数据只取一次：绩效趋势与深度分析共用同一份 review.trades，
 * 切换区间或账户时重新拉取。
 */
export function useReviewSeries(days: number) {
  const activeLogin = useApp((s) => s.account?.login ?? 0);
  const statsScope = useApp((s) => s.statsScope);
  const scopeKey = statsScopeKey(statsScope);
  const [series, setSeries] = useState<TrendSeries | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await gateway.call<TrendSeries>('review.trades', {
        days,
        ...statsScopeArg(statsScope),
      });
      setSeries(data);
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [days, statsScope]);

  useEffect(() => {
    void load();
  }, [load, activeLogin, scopeKey]);

  return { series, loading, error, reload: load };
}
