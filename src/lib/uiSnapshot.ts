import { gateway } from '../gateway/client';
import { settingsSnapshot } from './dataExport';

/** 快照缺模板键说明 localStorage 刚被清空，不能拿默认值覆盖网关里的好副本 */
const REQUIRED_KEY = 'mytrade.templates';

/**
 * 连上网关后立即推一次界面设置，之后定时补推；内容没变就不重复发送。
 * 返回停止函数，断线或卸载时调用。
 */
export function startUiSnapshotSync(intervalMs = 60_000): () => void {
  let stopped = false;
  let pushed = '';
  const push = () => {
    if (stopped) return;
    const snapshot = settingsSnapshot();
    if (!snapshot[REQUIRED_KEY]) return;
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
