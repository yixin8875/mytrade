import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterEach } from 'vitest';

// 组件测试统一在用例结束后卸载，避免上一个用例的 DOM 被下一个用例查到
afterEach(() => {
  cleanup();
});

// jsdom 没有 ResizeObserver；coss 的 SegmentedControl / Tabs 用它做指示器测量
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

if (!('ResizeObserver' in globalThis)) {
  Object.defineProperty(globalThis, 'ResizeObserver', {
    writable: true,
    configurable: true,
    value: ResizeObserverStub,
  });
}

// jsdom 也没有 getAnimations；coss Dialog/ScrollArea 关闭动画会调用它
if (typeof Element !== 'undefined' && !('getAnimations' in Element.prototype)) {
  Object.defineProperty(Element.prototype, 'getAnimations', {
    writable: true,
    configurable: true,
    value: () => [],
  });
}
