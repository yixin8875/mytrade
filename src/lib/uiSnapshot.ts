import { gateway } from '../gateway/client';
import { applyUiSnapshot, settingsSnapshot } from './dataExport';

/** 快照缺模板键说明 localStorage 刚被清空，不能拿默认值覆盖网关里的好副本 */
const REQUIRED_KEY = 'mytrade.templates';
/** 指标组合缺失是“这次读到的存储不完整”的信号：图表会静默退回默认的成交量 */
const CHART_STATE_KEY = 'mytrade.chartStates';
const RELOAD_MARK = 'mytrade.uiRestoreReloaded';

export interface UiSnapshotRestore {
  /** 从网关写回 localStorage 的键数 */
  restored: number;
  /** 网关副本里有没有指标组合；没有的话推送降级快照不会丢东西 */
  remoteHadChartStates: boolean;
}

/** 本地的指标组合能不能用：缺失、坏 JSON、空对象都算“这一轮存储不完整”。 */
function usableLocalChartStates(): boolean {
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(CHART_STATE_KEY);
  } catch {
    return false;
  }
  if (raw == null) return false;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return (
      !!parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      Object.keys(parsed).length > 0
    );
  } catch {
    return false;
  }
}

/**
 * 启动时本地指标组合不可用，说明这个会话读到的 localStorage 是空的/不完整的。
 * 网关里留着一份完整副本时，把本地不可用的键补回来；其它已有的键保持不动，
 * 避免旧副本盖掉本次启动后刚做的修改。
 */
export async function restoreMissingUiSnapshot(timeoutMs = 3000): Promise<UiSnapshotRestore> {
  const none = { restored: 0, remoteHadChartStates: false };
  if (usableLocalChartStates()) return none;
  try {
    const snapshot = await gateway.call<Record<string, string>>('ui.snapshot.get', {}, timeoutMs);
    if (!snapshot || typeof snapshot !== 'object') return none;
    const missing: Record<string, string> = {};
    for (const [key, value] of Object.entries(snapshot)) {
      if (!key.startsWith('mytrade.') || typeof value !== 'string') continue;
      // chartStates 已确认不可用，用副本替换；其它键只在本地缺失时补
      if (window.localStorage.getItem(key) == null || key === CHART_STATE_KEY) missing[key] = value;
    }
    return {
      restored: applyUiSnapshot(missing),
      remoteHadChartStates: typeof snapshot[CHART_STATE_KEY] === 'string',
    };
  } catch {
    // 网关离线/旧版网关没有这个方法：按默认值启动，下次再试
    return none;
  }
}

/**
 * 回填后要整页刷新一次，store 才会用回填值重新初始化。
 * 同一会话只放行一次，避免存储写不进去时无限刷新。
 */
export function claimUiRestoreReload(): boolean {
  try {
    if (window.sessionStorage.getItem(RELOAD_MARK) === '1') return false;
    window.sessionStorage.setItem(RELOAD_MARK, '1');
    return true;
  } catch {
    return false;
  }
}

export interface UiSnapshotSyncOptions {
  /** 网关已有指标组合时，本地缺 chartStates 的降级快照不要覆盖它 */
  protectChartStates?: boolean;
}

/**
 * 连上网关后立即推一次界面设置，之后定时补推；内容没变就不重复发送。
 * 返回停止函数，断线或卸载时调用。
 */
export function startUiSnapshotSync(
  intervalMs = 60_000,
  options: UiSnapshotSyncOptions = {},
): () => void {
  let stopped = false;
  let pushed = '';
  const push = () => {
    if (stopped) return;
    const snapshot = settingsSnapshot();
    if (!snapshot[REQUIRED_KEY]) return;
    if (options.protectChartStates && !snapshot[CHART_STATE_KEY]) return;
    const body = JSON.stringify(snapshot);
    if (body === pushed) return;
    gateway
      .call('ui.snapshot.set', { snapshot })
      .then(() => {
        pushed = body;
      })
      .catch(() => {
        /* 网关离线时下一轮再试 */
      });
  };
  push();
  const timer = window.setInterval(push, intervalMs);
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') push();
  };
  document.addEventListener('visibilitychange', onVisibility);
  return () => {
    stopped = true;
    window.clearInterval(timer);
    document.removeEventListener('visibilitychange', onVisibility);
  };
}
