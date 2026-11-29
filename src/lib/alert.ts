/**
 * 告警的本机提醒：提示音 + 系统桌面通知。
 * 桌面端（Tauri）走 plugin-notification，WebView2 自带的 Notification 不会弹系统通知；
 * 浏览器开发态继续用 Web Notification API。
 */

import {
  isPermissionGranted,
  requestPermission,
  sendNotification,
} from '@tauri-apps/plugin-notification';

let audio: AudioContext | null = null;

/** 是否运行在 Tauri 桌面壳里 */
function inTauri(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/** 不同事件用不同音型，光靠听也能分出成交、止盈、止损 */
export type BeepKind = 'alert' | 'fill' | 'tp' | 'sl' | 'close';

type Tone = { frequency: number; offset: number; duration: number; gain: number };

const TONES: Record<BeepKind, Tone[]> = {
  // 价格告警：沿用原来的两声上行
  alert: [
    { frequency: 880, offset: 0, duration: 0.14, gain: 0.18 },
    { frequency: 1180, offset: 0.18, duration: 0.14, gain: 0.18 },
  ],
  // 成交：短促两声，确认单子进了市场
  fill: [
    { frequency: 784, offset: 0, duration: 0.09, gain: 0.16 },
    { frequency: 1046, offset: 0.1, duration: 0.1, gain: 0.14 },
  ],
  // 止盈：三声上行，偏明亮
  tp: [
    { frequency: 784, offset: 0, duration: 0.1, gain: 0.14 },
    { frequency: 988, offset: 0.12, duration: 0.1, gain: 0.16 },
    { frequency: 1319, offset: 0.24, duration: 0.16, gain: 0.18 },
  ],
  // 止损：三声下行，明显偏低
  sl: [
    { frequency: 988, offset: 0, duration: 0.1, gain: 0.16 },
    { frequency: 740, offset: 0.12, duration: 0.12, gain: 0.18 },
    { frequency: 523, offset: 0.26, duration: 0.2, gain: 0.2 },
  ],
  // 手动/其它平仓：两声同音，只表示仓位没了
  close: [
    { frequency: 698, offset: 0, duration: 0.1, gain: 0.14 },
    { frequency: 698, offset: 0.14, duration: 0.12, gain: 0.12 },
  ],
};

/** 提示音；没有音频设备或被浏览器策略限制时静默。不传参数等于价格告警音。 */
export function beep(kind: BeepKind = 'alert'): void {
  try {
    audio ??= new AudioContext();
    void audio.resume();
    const start = audio.currentTime;
    for (const tone of TONES[kind] ?? TONES.alert) {
      const at = start + tone.offset;
      const osc = audio!.createOscillator();
      const gain = audio!.createGain();
      osc.type = 'sine';
      osc.frequency.value = tone.frequency;
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(tone.gain, at + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + tone.duration);
      osc.connect(gain);
      gain.connect(audio!.destination);
      osc.start(at);
      osc.stop(at + tone.duration + 0.01);
    }
  } catch {
    /* 静默失败，不影响告警本身 */
  }
}

export function desktopSupported(): boolean {
  return inTauri() || typeof Notification !== 'undefined';
}

export async function desktopPermission(): Promise<NotificationPermission> {
  if (inTauri()) {
    try {
      return (await isPermissionGranted()) ? 'granted' : 'default';
    } catch {
      return 'denied';
    }
  }
  return typeof Notification === 'undefined' ? 'denied' : Notification.permission;
}

/** 用户点开「桌面通知」时调用；必须由点击触发才会弹权限框 */
export async function requestDesktopPermission(): Promise<boolean> {
  if (inTauri()) {
    try {
      if (await isPermissionGranted()) return true;
      return (await requestPermission()) === 'granted';
    } catch {
      return false;
    }
  }
  if (typeof Notification === 'undefined') return false;
  if (Notification.permission === 'granted') return true;
  if (Notification.permission === 'denied') return false;
  try {
    return (await Notification.requestPermission()) === 'granted';
  } catch {
    return false;
  }
}

export function desktopNotify(title: string, body: string): void {
  try {
    if (inTauri()) {
      // 插件会注入 window.Notification；权限没落定前不发，避免后端拒绝产生未处理异常
      if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
      sendNotification({ title, body });
      return;
    }
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    new Notification(title, { body, tag: 'mytrade-alert' });
  } catch {
    /* 系统关闭了通知、或页面非活动时创建失败，忽略 */
  }
}
