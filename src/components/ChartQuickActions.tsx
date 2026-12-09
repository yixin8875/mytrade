import { useEffect, useRef, useState, type RefObject } from 'react';
import { measurePriceAxis } from './ChartChips';
import { Kbd } from './ui/kbd';
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from './ui/menu';
import { useApp } from '../store/useApp';
import { buildQuickActionItems, type QuickActionItem } from '../lib/chartQuickActions';
import type { IChartWidgetApi } from '../../public/charting_library/charting_library';

/** 与原生价格轴「+」的视觉高度对齐，菜单贴着它展开 */
const ANCHOR = 20;

interface Anchor {
  /** 原生「+」点击时的价格 */
  price: number;
  /** 容器内 top */
  top: number;
  /** 容器内 right */
  right: number;
}

/**
 * 原生价格轴「+」的菜单：图表库在这个构建里只发 onPlusClick，
 * 自带菜单是空实现，所以点击后由这里按库给的价格弹出交易台菜单。
 *
 * 覆盖层整体 pointer-events-none，只有菜单本身可点；
 * 定位交给库的价格标尺（measurePriceAxis），不再监听 iframe 的 mousemove。
 */
export function ChartQuickActions({
  host,
  chart,
  symbol,
  spot,
  onClose,
}: {
  host: RefObject<HTMLDivElement | null>;
  chart: IChartWidgetApi | null;
  symbol: string;
  /** 原生「+」点击的价格；null 表示没有待打开的菜单 */
  spot: { price: number } | null;
  /** 收起菜单（由父组件清掉 spot） */
  onClose: () => void;
}) {
  const alertsOpen = useApp((s) => s.alertsOpen);
  const calendarOpen = useApp((s) => s.calendarOpen);
  const quote = useApp((s) => s.quote);
  const symbols = useApp((s) => s.symbols);
  const draftVolume = useApp((s) => s.draft.volume);
  const runQuickAction = useApp((s) => s.chartQuickAction);

  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const hidden = alertsOpen || calendarOpen;

  // 点击发生在 iframe 里，坐标是 iframe 本地坐标；价格轴的 top/right 也是
  // 相对图表容器算的，两者同一套坐标，直接拿来做菜单锚点。
  useEffect(() => {
    if (!spot) {
      setAnchor(null);
      return;
    }
    const hostEl = host.current;
    const box = hostEl && chart ? measurePriceAxis(hostEl, chart) : null;
    const y = box?.yFor(spot.price) ?? null;
    if (!box || y == null) {
      // 价格标尺还没就绪或量不到：不把菜单弹到错误位置，直接收起
      setAnchor(null);
      onCloseRef.current();
      return;
    }
    setAnchor({
      price: spot.price,
      top: Math.min(
        Math.max(y - ANCHOR / 2, box.top + 2),
        box.top + box.height - ANCHOR - 2,
      ),
      right: box.right,
    });
  }, [spot, chart, host]);

  // 告警 / 日历面板打开时让位，避免两层浮层叠在一起
  useEffect(() => {
    if (hidden && spot) onCloseRef.current();
  }, [hidden, spot]);

  // 菜单开着时点图表（iframe 内的点击不会冒泡到父文档）要能关掉
  useEffect(() => {
    if (!anchor) return;
    const doc = host.current?.querySelector('iframe')?.contentDocument;
    if (!doc) return;
    const close = () => onCloseRef.current();
    doc.addEventListener('pointerdown', close, true);
    return () => doc.removeEventListener('pointerdown', close, true);
  }, [anchor, host]);

  const info = symbols.find((item) => item.name === symbol);
  const digits = info?.digits ?? 5;
  const items = anchor
    ? buildQuickActionItems({
        price: anchor.price,
        symbol,
        volume: draftVolume,
        digits,
        step: info?.volumeStep ?? 0.01,
        // 全局 quote 可能属于别的品种（多图/刚切换），不能拿来判断限价停损
        quote: quote?.symbol === symbol ? quote : null,
        info,
      })
    : [];

  const execute = (item: QuickActionItem) => {
    runQuickAction(item.action, item.price, symbol);
    onCloseRef.current();
  };

  return (
    <div className="pointer-events-none absolute inset-0 z-30">
      {anchor && !hidden && (
        <Menu
          open
          onOpenChange={(next) => {
            if (!next) onCloseRef.current();
          }}
        >
          {/* 原生「+」画在 iframe 的 canvas 里，没有可复用的 DOM：
              这里放一个 0×0 的锚点，让 Base UI 把菜单贴到价格轴同一高度。 */}
          <MenuTrigger
            aria-hidden
            className="pointer-events-none absolute size-0"
            style={{ top: anchor.top, right: anchor.right }}
            tabIndex={-1}
          />
          <MenuPopup side="left" align="center" sideOffset={6} className="w-[360px]">
            <div className="px-2 py-1 font-mono text-[11px] text-muted-foreground">
              {symbol} · {anchor.price.toFixed(digits)}
            </div>
            <MenuSeparator />
            {items.map((item) => (
              <MenuItem
                key={item.action}
                disabled={item.disabled}
                onClick={() => execute(item)}
                className="gap-3 text-[13px]"
              >
                <span className="min-w-0 flex-1 truncate">{item.text}</span>
                <Kbd className="shrink-0">{item.hint}</Kbd>
              </MenuItem>
            ))}
          </MenuPopup>
        </Menu>
      )}
    </div>
  );
}
