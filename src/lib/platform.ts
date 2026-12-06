/** 当前是否运行在 macOS；快捷键提示与 ⌘/Ctrl 文案共用。 */
export const isMac =
  typeof navigator !== 'undefined' &&
  /Mac|iPhone|iPad|iPod/.test(`${navigator.platform} ${navigator.userAgent}`);

/** `K` → `⌘K` / `Ctrl K`；只用于展示，不改变快捷键监听。 */
export function modKey(key: string): string {
  return isMac ? `⌘${key}` : `Ctrl ${key}`;
}

/** 单独的修饰键标签，给菜单和提示用。 */
export const modLabel = isMac ? '⌘' : 'Ctrl';
