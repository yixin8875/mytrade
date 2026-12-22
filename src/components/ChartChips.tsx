import {
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import { clsx } from 'clsx';
import { subscribeCrosshair, type CrosshairState } from '../chart/tv/sync';
import type { IChartWidgetApi } from '../../public/charting_library/charting_library';
import { measurePane, timeToX, type PaneBox } from '../chart/tv/geometry';

export interface ChartChip {
  key: string;
  price: number;
  text: string;
  color: string;
  /** 有值时显示 ✕，点击执行（撤单 / 去掉止损等） */
  onRemove?: () => void;
  /** 拖动标签时回调；价格未取整，由调用方按 tick 对齐 */
  onMove?: (price: number) => void;
  /** 价格前的小徽标（TP / SL）；muted = 尚未设置，pull = 按住上下拖动生成对应保护线 */
  tags?: {
    text: string;
    muted?: boolean;
    color?: string;
    onClick?: () => void;
    /** 按住徽标上下拖动：虚线跟随指针，松手时回调一次最终价格（只点不拖不触发） */
    pull?: {
      /** 预览小块的颜色，一般与保护线一致 */
      color: string;
      /** 预览小块上的价格文字 */
      format?: (price: number) => string;
      onPull: (price: number) => void;
    };
    title?: string;
  }[];
  /** 用覆盖层画一条横线（市价线跟随现价，不能落成图表绘图对象） */
  drawLine?: boolean;
  /** 横线用实线（默认虚线）；MT5 式买卖价线用实线 */
  lineSolid?: boolean;
  /** 价格标签渲染在右侧价格轴刻度列里（MT5 式买卖价签），不与图上的订单标签同列 */
  axisLabel?: boolean;
  /** 不参与防重叠错行，始终贴合价格坐标 */
  fixed?: boolean;
}

/** 图上从 from 到 to 的半透明区间（风险/盈利带），可带 R 倍数刻度 */
export interface ChartBand {
  key: string;
  from: number;
  to: number;
  color: string;
  /** R 刻度线与价格文字的颜色 */
  labelColor?: string;
  /** 区间内的刻度线，例如 1R/2R/3R；priceText 是该价位在价格轴旁的精确价格 */
  marks?: { price: number; text: string; priceText?: string }[];
  /** 拖动这些标签时加深本区间（例如 draft:sl） */
  keys?: string[];
  /** 拖动时使用的更深颜色 */
  activeColor?: string;
  /** 外部触发加深（直接拖图上的价格线时） */
  highlight?: boolean;
}

interface Position {
  y: number;
  right: number;
}

interface BandPosition {
  top: number;
  left: number;
  width: number;
  height: number;
  marks: { key: string; y: number; text: string; priceText?: string }[];
}

interface GhostPosition {
  y: number;
  top: number;
  left: number;
  width: number;
  height: number;
  /** 垂直线在容器内的 x，时间映射不出来时为 null */
  vx: number | null;
  price: number;
}

interface LinePosition {
  y: number;
  left: number;
  width: number;
}

interface Layout {
  chips: Record<string, Position | null>;
  bands: Record<string, BandPosition | null>;
  ghost: GhostPosition | null;
  lines: Record<string, LinePosition | null>;
}

// 坐标换算已抽到 chart/tv/geometry.ts，会话分布覆盖层与图表小块共用。
export { measurePane, timeToX, measurePriceAxis } from '../chart/tv/geometry';
export type { PriceAxisBox } from '../chart/tv/geometry';

export function ChartChips({
  chips,
  bands = [],
  host,
  chart = null,
  slot = 'main',
  syncCrosshair = true,
}: {
  chips: ChartChip[];
  bands?: ChartBand[];
  host: RefObject<HTMLDivElement | null>;
  chart?: IChartWidgetApi | null;
  /** 用于过滤自己发出的十字线联动 */
  slot?: string;
  /** 关闭时不再显示其他图表的十字线 */
  syncCrosshair?: boolean;
}) {
  const [layout, setLayout] = useState<Layout>({ chips: {}, bands: {}, ghost: null, lines: {} });
  const chipsRef = useRef(chips);
  chipsRef.current = chips;
  const bandsRef = useRef(bands);
  bandsRef.current = bands;
  const chartRef = useRef(chart);
  chartRef.current = chart;
  const ghostRef = useRef<CrosshairState | null>(null);
  const lastRef = useRef('');
  const [drag, setDrag] = useState<{ key: string; y: number; right: number } | null>(null);
  // 按住徽标/小块后铺一层透明接收层：图表是 iframe，指针一旦移出去事件就被它吃掉
  const [armed, setArmed] = useState(false);
  // 按住 TP/SL 徽标上下拉：松手前只在覆盖层画预览线，不进草稿
  const [pull, setPull] = useState<{
    label: string;
    text: string;
    y: number;
    left: number;
    width: number;
    right: number;
    color: string;
  } | null>(null);
  const pullRef = useRef<{
    pointerId: number;
    box: PaneBox;
    paneTop: number;
    left: number;
    width: number;
    right: number;
    startY: number;
    label: string;
    color: string;
    format?: (price: number) => string;
    onPull: (price: number) => void;
    price: number | null;
    /** 解除 window 上的 pointer 监听 */
    cleanup: () => void;
  } | null>(null);
  const dragRef = useRef<{
    key: string;
    pointerId: number;
    box: PaneBox;
    paneTop: number;
    right: number;
    startY: number;
    startPriceY: number;
    lastMove: number;
    onMove: (price: number) => void;
    cleanup: () => void;
  } | null>(null);

  const stopChipDrag = () => {
    const current = dragRef.current;
    if (!current) return;
    current.cleanup();
    dragRef.current = null;
    setDrag(null);
    setArmed(false);
  };

  const startChipDrag = (chip: ChartChip, event: ReactPointerEvent<HTMLDivElement>) => {
    if (!chip.onMove) return;
    if ((event.target as HTMLElement).closest('button')) return;
    const hostEl = host.current;
    const box = hostEl ? measurePane(hostEl, chartRef.current) : null;
    const hostRect = hostEl?.getBoundingClientRect();
    if (!box || !hostRect) return;
    const startPriceY = box.coord(chip.price);
    if (startPriceY == null) return;
    const paneTop = box.top - hostRect.top;
    const right = hostRect.right - box.right + 6;
    event.preventDefault();
    event.stopPropagation();
    // 小块只有 20px 高，指针一动就滑出去：监听挂 window，不依赖 setPointerCapture
    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== current.pointerId) return;
      moveEvent.preventDefault();
      const targetY = current.startPriceY + (moveEvent.clientY - current.startY);
      const price = current.box.priceAt(targetY);
      if (price == null) return;
      setDrag({
        key: current.key,
        y: current.paneTop + Math.min(Math.max(targetY, 8), current.box.height - 8),
        right: current.right,
      });
      const now = performance.now();
      if (now - current.lastMove >= 90) {
        current.lastMove = now;
        current.onMove(price);
      }
    };
    const onUp = (upEvent: PointerEvent) => {
      if (upEvent.pointerId !== current.pointerId) return;
      const targetY = current.startPriceY + (upEvent.clientY - current.startY);
      const price = current.box.priceAt(targetY);
      if (price != null) current.onMove(price);
      stopChipDrag();
    };
    const onCancel = (cancelEvent: PointerEvent) => {
      if (cancelEvent.pointerId !== current.pointerId) return;
      stopChipDrag();
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
    };
    const current = {
      key: chip.key,
      pointerId: event.pointerId,
      box,
      paneTop,
      right,
      startY: event.clientY,
      startPriceY,
      lastMove: 0,
      onMove: chip.onMove,
      cleanup,
    };
    stopChipDrag();
    dragRef.current = current;
    setArmed(true);
    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    setDrag({ key: chip.key, y: paneTop + startPriceY, right });
  };

  type PullState = NonNullable<typeof pullRef.current>;

  const stopTagPull = () => {
    const current = pullRef.current;
    if (!current) return;
    current.cleanup();
    pullRef.current = null;
    setPull(null);
    setArmed(false);
  };

  /** 按指针位置更新预览；3px 内不动算点击，不生成保护线 */
  const trackTagPull = (current: PullState, clientY: number) => {
    if (current.price == null && Math.abs(clientY - current.startY) < 3) return;
    const y = Math.min(Math.max(clientY - current.box.top, 8), current.box.height - 8);
    const price = current.box.priceAt(y);
    if (price == null) return;
    current.price = price;
    setPull({
      label: current.label,
      text: current.format ? current.format(price) : price.toFixed(5),
      y: current.paneTop + y,
      left: current.left,
      width: current.width,
      right: current.right,
      color: current.color,
    });
  };

  const startTagPull = (
    tag: NonNullable<ChartChip['tags']>[number],
    event: ReactPointerEvent<HTMLButtonElement>,
  ) => {
    const spec = tag.pull;
    if (!spec) return;
    // 按钮很窄，按住后很容易滑出去：监听挂在 window 上，不依赖 setPointerCapture
    event.preventDefault();
    event.stopPropagation();
    stopTagPull();
    const hostEl = host.current;
    const box = hostEl ? measurePane(hostEl, chartRef.current) : null;
    const hostRect = hostEl?.getBoundingClientRect();
    if (!box || !hostRect) return;

    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== current.pointerId) return;
      moveEvent.preventDefault();
      trackTagPull(current, moveEvent.clientY);
    };
    const onUp = (upEvent: PointerEvent) => {
      if (upEvent.pointerId !== current.pointerId) return;
      trackTagPull(current, upEvent.clientY);
      const price = current.price;
      stopTagPull();
      // 3px 内算点按：有 onClick 就执行；拖出去了才生成价格
      if (price != null) spec.onPull(price);
      else tag.onClick?.();
    };
    const onCancel = (cancelEvent: PointerEvent) => {
      if (cancelEvent.pointerId !== current.pointerId) return;
      stopTagPull();
    };
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
    };

    const current: PullState = {
      pointerId: event.pointerId,
      box,
      paneTop: box.top - hostRect.top,
      left: box.left - hostRect.left,
      width: box.width,
      right: hostRect.right - box.right + 6,
      startY: event.clientY,
      label: tag.text,
      color: spec.color,
      format: spec.format,
      onPull: spec.onPull,
      price: null,
      cleanup,
    };
    pullRef.current = current;
    setArmed(true);
    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    // 预览线先不出现：点了不动等于什么都没做
    setPull(null);
  };

  // 卸载时清掉 window 上的拖动监听
  useEffect(
    () => () => {
      stopChipDrag();
      stopTagPull();
    },
    [],
  );

  // 其他图表的十字线：订阅后写进 ref，由下面的动画帧循环读取
  useEffect(() => {
    if (!syncCrosshair) {
      ghostRef.current = null;
      return;
    }
    return subscribeCrosshair((state) => {
      ghostRef.current = !state || state.from === slot ? null : state;
    });
  }, [slot, syncCrosshair]);

  useEffect(() => {
    let raf = 0;
    let last = 0;

    const tick = (time: number) => {
      if (time - last >= 50) {
        last = time;
        let next: Layout = { chips: {}, bands: {}, ghost: null, lines: {} };
        try {
          const hostEl = host.current;
          const box = hostEl ? measurePane(hostEl, chartRef.current) : null;
          const hostRect = hostEl?.getBoundingClientRect();

          if (box && hostRect) {
            const paneTop = box.top - hostRect.top;
            const right = hostRect.right - box.right + 6;
            // 价格轴刻度列：贴容器右侧；轴签放这里，订单标签留在上面的绘图区右缘列
            const axisRight = 4;
            const left = box.left - hostRect.left;
            const raw: { key: string; y: number }[] = [];
            const axisRaw: { key: string; y: number }[] = [];
            for (const chip of chipsRef.current) {
              const value = box.coord(chip.price);
              const outsideRange = !!box.range &&
                (chip.price < box.range.from || chip.price > box.range.to);
              if (outsideRange || value == null || value < -2 || value > box.height + 2) {
                next.chips[chip.key] = null;
                continue;
              }
              // 贴边时把小块往里收一点，别被图表顶栏/底栏切掉
              const y = Math.min(Math.max(value, 10), box.height - 10);
              if (chip.axisLabel) {
                axisRaw.push({ key: chip.key, y });
                continue;
              }
              if (chip.fixed || chip.drawLine) {
                // 市价线这类要贴着价格坐标，不参与下面的错行
                next.chips[chip.key] = { y: paneTop + y, right };
                continue;
              }
              raw.push({ key: chip.key, y });
            }
            // 同一价格附近有多笔持仓/挂单时，小块竖直错行，避免叠在一起看不清
            const CHIP_GAP = 18;
            const placeRows = (items: { key: string; y: number }[], atRight: number) => {
              items.sort((a, b) => a.y - b.y);
              let start = 0;
              while (start < items.length) {
                let end = start + 1;
                while (end < items.length && items[end].y - items[end - 1].y < CHIP_GAP) end += 1;
                const group = items.slice(start, end);
                const center = group.reduce((sum, item) => sum + item.y, 0) / group.length;
                const top = center - ((group.length - 1) * CHIP_GAP) / 2;
                group.forEach((item, offset) => {
                  const y = Math.min(Math.max(top + offset * CHIP_GAP, 10), box.height - 10);
                  next.chips[item.key] = { y: paneTop + y, right: atRight };
                });
                start = end;
              }
            };
            placeRows(raw, right);
            // 轴签只和同列的另一条轴签错开，不再受订单信息/止损等小块影响
            placeRows(axisRaw, axisRight);

            for (const band of bandsRef.current) {
              const a = box.coord(band.from);
              const b = box.coord(band.to);
              if (a == null || b == null) {
                next.bands[band.key] = null;
                continue;
              }
              const topRaw = Math.min(a, b);
              const bottomRaw = Math.max(a, b);
              const top = Math.max(0, topRaw);
              const bottom = Math.min(box.height, bottomRaw);
              if (bottom - top < 1) {
                next.bands[band.key] = null;
                continue;
              }
              next.bands[band.key] = {
                top: paneTop + top,
                left,
                width: box.width,
                height: bottom - top,
                marks: (band.marks ?? []).flatMap((mark) => {
                  const y = box.coord(mark.price);
                  if (y == null || y < top - 1 || y > bottom + 1) return [];
                  return [
                    {
                      key: `${band.key}:${mark.text}`,
                      y: paneTop + y,
                      text: mark.text,
                      priceText: mark.priceText,
                    },
                  ];
                }),
              };
            }

            // 覆盖层横线：市价线跟随现价，不落成图表绘图对象
            for (const chip of chipsRef.current) {
              if (!chip.drawLine) continue;
              const value = box.coord(chip.price);
              const outsideRange = !!box.range &&
                (chip.price < box.range.from || chip.price > box.range.to);
              if (outsideRange || value == null) {
                next.lines[chip.key] = null;
                continue;
              }
              next.lines[chip.key] = { y: paneTop + value, left, width: box.width };
            }

            // 其他图表的十字线：横向按价格画，纵向按时间换算到本图坐标
            const ghost = ghostRef.current;
            if (ghost) {
              const y = box.coord(ghost.price);
              const insideRange = !box.range ||
                (ghost.price >= box.range.from && ghost.price <= box.range.to);
              if (y != null && insideRange && y >= -2 && y <= box.height + 2) {
                const left = box.left - hostRect.left;
                const timeX = ghost.time != null ? timeToX(chartRef.current, ghost.time, box.width) : null;
                next.ghost = {
                  y: paneTop + Math.min(Math.max(y, 0), box.height),
                  top: paneTop,
                  left,
                  width: box.width,
                  height: box.height,
                  vx: timeX == null ? null : left + timeX,
                  price: ghost.price,
                };
              }
            }
          }
        } catch {
          // 图表切换/销毁瞬间内部对象可能暂时不可用，下一帧再试
          next = { chips: {}, bands: {}, ghost: null, lines: {} };
        }

        const fingerprint = JSON.stringify(next);
        if (fingerprint !== lastRef.current) {
          lastRef.current = fingerprint;
          setLayout(next);
        }
      }
      raf = window.requestAnimationFrame(tick);
    };

    raf = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(raf);
  }, [host]);

  return (
    <div className="pointer-events-none absolute inset-0 z-20">
      {armed && (
        // 拖动期间盖住整张图：指针移到 iframe 上方也不会丢失 pointermove
        <div
          data-drag-shield
          className="pointer-events-auto absolute inset-0 cursor-ns-resize"
          style={{ touchAction: 'none' }}
        />
      )}
      {layout.ghost && (
        <>
          <div
            data-ghost="price"
            className="pointer-events-none absolute border-t border-dashed border-brand/50"
            style={{
              top: layout.ghost.y,
              left: layout.ghost.left,
              width: layout.ghost.width,
            }}
          />
          {layout.ghost.vx != null && (
            <div
              data-ghost="time"
              className="pointer-events-none absolute border-l border-dashed border-brand/30"
              style={{
                left: layout.ghost.vx,
                top: layout.ghost.top,
                height: layout.ghost.height,
              }}
            />
          )}
        </>
      )}
      {bands.map((band) => {
        const pos = layout.bands[band.key];
        if (!pos) return null;
        const active = band.highlight || (!!drag && !!band.keys?.includes(drag.key));
        return (
          <div
            key={band.key}
            data-band={band.key}
            className="pointer-events-none absolute"
            style={{
              top: pos.top,
              left: pos.left,
              width: pos.width,
              height: pos.height,
              backgroundColor: active ? (band.activeColor ?? band.color) : band.color,
            }}
          >
            {pos.marks.map((mark, index) => {
              // 刻度挨得太近时不标价格，免得两行数字叠在一起
              const prev = pos.marks[index - 1];
              const next = pos.marks[index + 1];
              const tight =
                (prev != null && Math.abs(mark.y - prev.y) < 13) ||
                (next != null && Math.abs(next.y - mark.y) < 13);
              return (
                <div
                  key={mark.key}
                  className="absolute inset-x-0 border-t border-white/15"
                  style={{ top: mark.y - pos.top }}
                >
                  <span className="absolute left-2 -top-[9px] font-mono text-[11px] text-muted-foreground">
                    {mark.text}
                  </span>
                  {/* 贴住价格轴一侧的短横线：明确点出这个 R 对应的价位 */}
                  <span
                    className="absolute right-0 top-0 w-7 border-t"
                    style={{
                      borderColor: band.labelColor ?? 'rgba(255,255,255,0.55)',
                      opacity: 0.7,
                    }}
                  />
                  {mark.priceText && !tight && (
                    <span
                      data-r-price={mark.text}
                      className="absolute right-9 -top-[7px] whitespace-nowrap font-mono text-[11px] tabular-nums text-muted-foreground"
                    >
                      {mark.priceText}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        );
      })}
      {chips.map((chip) => {
        const pos = layout.lines[chip.key];
        if (!chip.drawLine || !pos) return null;
        return (
          <div
            key={`line:${chip.key}`}
            data-line={chip.key}
            className={clsx(
              'pointer-events-none absolute border-t',
              chip.lineSolid ? 'border-solid' : 'border-dashed',
            )}
            style={{
              top: pos.y,
              left: pos.left,
              width: pos.width,
              borderColor: chip.color,
            }}
          />
        );
      })}
      {pull && (
        <>
          <div
            data-pull="line"
            className="pointer-events-none absolute border-t border-dashed"
            style={{
              top: pull.y,
              left: pull.left,
              width: pull.width,
              borderColor: pull.color,
            }}
          />
          <div
            data-pull="chip"
            className="pointer-events-none absolute flex h-5 -translate-y-1/2 items-center rounded pl-1.5 font-mono text-[11px] font-medium text-white shadow-sm"
            style={{ top: pull.y, right: pull.right, backgroundColor: pull.color }}
          >
            <span
              className="mr-1 rounded-[2px] px-1 text-[11px] font-semibold leading-[13px]"
              style={{ backgroundColor: 'rgba(255,255,255,0.92)', color: pull.color }}
            >
              {pull.label}
            </span>
            <span className="whitespace-nowrap pr-1.5">{pull.text}</span>
          </div>
        </>
      )}
      {chips.map((chip) => {
        const pos = layout.chips[chip.key];
        const dragging = drag?.key === chip.key;
        const top = dragging && drag ? drag.y : pos?.y;
        if (top == null) return null;
        const right = dragging && drag ? drag.right : pos?.right ?? 6;
        return (
          <div
            key={chip.key}
            data-chip={chip.key}
            className={clsx(
              'absolute flex -translate-y-1/2 select-none items-center font-mono text-white tabular-nums',
              chip.axisLabel
                ? 'pointer-events-none h-4 justify-center rounded-[2px] px-1 text-[10px] font-semibold leading-none'
                : 'pointer-events-auto h-5 rounded pl-1.5 text-[11px] font-medium shadow-sm',
            )}
            style={{
              top,
              right,
              backgroundColor: chip.color,
              touchAction: 'none',
              cursor: chip.onMove ? 'ns-resize' : undefined,
            }}
            onPointerDown={chip.onMove ? (event) => startChipDrag(chip, event) : undefined}
          >
            {chip.tags?.map((tag) => {
              const tagClass = clsx(
                'mr-1 rounded-[2px] px-1 text-[11px] font-semibold leading-[13px]',
                tag.muted ? 'bg-black/20 text-white' : undefined,
                (tag.onClick || tag.pull) && 'hover:bg-white/40',
                tag.onClick && 'cursor-pointer',
                tag.pull && 'cursor-ns-resize',
              );
              const tagStyle = tag.muted
                ? undefined
                : { backgroundColor: 'rgba(255,255,255,0.92)', color: tag.color ?? chip.color };
              if (tag.pull) {
                return (
                  <button
                    key={tag.text}
                    type="button"
                    title={tag.title}
                    onPointerDown={(event) => startTagPull(tag, event)}
                    className={tagClass}
                    style={{ ...tagStyle, touchAction: 'none' }}
                  >
                    {tag.text}
                  </button>
                );
              }
              return tag.onClick ? (
                <button
                  key={tag.text}
                  type="button"
                  title={tag.title}
                  onPointerDown={(event) => event.stopPropagation()}
                  onClick={(event) => {
                    event.stopPropagation();
                    tag.onClick?.();
                  }}
                  className={tagClass}
                  style={tagStyle}
                >
                  {tag.text}
                </button>
              ) : (
                <span key={tag.text} className={tagClass} style={tagStyle}>
                  {tag.text}
                </span>
              );
            })}
            <span className="whitespace-nowrap pr-1">{chip.text}</span>
            {chip.onRemove && (
              <button
                onClick={(event) => {
                  event.stopPropagation();
                  chip.onRemove?.();
                }}
                className="ml-0.5 flex h-full items-center rounded-r-sm border-l border-white/30 px-1 text-white/75 hover:bg-black/15 hover:text-white"
                title="移除"
              >
                ✕
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
