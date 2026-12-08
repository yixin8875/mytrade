import type {
  IChartWidgetApi,
  IChartingLibraryWidget,
  IStudyApi,
} from '../../../public/charting_library/charting_library';
import { useApp } from '../../store/useApp';
import { measurePane, timeMapper } from './geometry';
import { SessionProfileData } from './profileData';
import {
  buildTpoProfile,
  buildVolumeProfile,
  layoutSvp,
  layoutTpo,
  type ProfileBar,
  type ProfileLabel,
  type ProfileLine,
  type SvpLayout,
  type TpoLayout,
  type TpoProfile,
  type VolumeProfile,
} from './profileMath';
import {
  readProfileSettings,
  SVP_DESCRIPTION,
  TPO_DESCRIPTION,
  type ProfileSettings,
} from './profileStudies';
import { autoSessionSpec, enumerateSessions, type SessionWindow } from './sessionTime';
import { chartServerOffset } from './studies';

/**
 * 会话成交量分布 / TPO 的画布覆盖层。
 *
 * 两个自定义指标只提供设置和图例；这个管理器把画布绝对定位在主图 iframe 上，
 * 每 50ms 读一次图表几何和可视范围，按会话拉 M1 数据、算分布、画直方图/字母。
 * 画布 pointer-events:none，不挡鼠标；z-index 在 K 线之上、ChartChips（z-20）之下。
 *
 * 会话边界、服务器时差、数据缓存分别由 sessionTime / profileData 负责，
 * 这里只做生命周期、取样和绘制。
 */

const FRAME_MS = 50;
/** 指标输入/显示状态轮询：设置对话框改动后最多半秒生效 */
const POLL_MS = 500;
const MAX_SESSIONS_SINGLE = 8;
const MAX_SESSIONS_BOTH = 6;
const MAX_BARS_ENTRIES = 40;
const MAX_PROFILES = 96;
const MIN_SESSION_PX = 44;

interface StudyHandle {
  api: IStudyApi;
}

interface BarEntry {
  bars: ProfileBar[];
  version: number;
}

interface CachedProfile {
  sig: string;
  value: VolumeProfile | TpoProfile | null;
}

type Theme = 'light' | 'dark';

interface Palette {
  up: string;
  down: string;
  upVa: string;
  downVa: string;
  vaBand: string;
  pocBand: string;
  poc: string;
  vaLine: string;
  label: string;
  muted: string;
  session: string;
  font: string;
}

/**
 * 图表弹框（布局菜单、指标设置、右键菜单等）在 iframe 内部，而覆盖层画布
 * 挂在宿主页面上、z-index 高于 iframe，所以画布会整块压住弹框。
 * 检测到可见弹框时先隐藏画布，弹框关闭后下一帧自动恢复绘制。
 */
function chartPopupOpen(host: HTMLElement): boolean {
  const frame = host.querySelector('iframe') ?? document.querySelector('iframe');
  let doc: Document | null = null;
  try {
    doc = frame?.contentDocument ?? null;
  } catch {
    return false;
  }
  if (!doc) return false;
  const nodes = doc.querySelectorAll(
    '[role="grid"],[role="dialog"],[role="menu"],[role="listbox"]',
  );
  for (const node of nodes) {
    const el = node as HTMLElement;
    const rect = el.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) continue;
    const style = doc.defaultView?.getComputedStyle(el);
    if (!style) continue;
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      continue;
    }
    return true;
  }
  return false;
}

function palette(theme: Theme): Palette {
  if (theme === 'dark') {
    return {
      up: 'rgba(38, 166, 154, 0.40)',
      down: 'rgba(239, 83, 80, 0.36)',
      upVa: 'rgba(38, 166, 154, 0.60)',
      downVa: 'rgba(239, 83, 80, 0.54)',
      vaBand: 'rgba(120, 123, 134, 0.10)',
      pocBand: 'rgba(240, 185, 11, 0.10)',
      poc: '#f0b90b',
      vaLine: 'rgba(178, 181, 190, 0.60)',
      label: '#d1d4dc',
      muted: 'rgba(209, 212, 220, 0.50)',
      session: '#787b86',
      font: '10px Inter, system-ui, sans-serif',
    };
  }
  return {
    up: 'rgba(38, 166, 154, 0.32)',
    down: 'rgba(239, 83, 80, 0.28)',
    upVa: 'rgba(38, 166, 154, 0.50)',
    downVa: 'rgba(239, 83, 80, 0.44)',
    vaBand: 'rgba(120, 123, 134, 0.08)',
    pocBand: 'rgba(217, 154, 0, 0.10)',
    poc: '#d99a00',
    vaLine: 'rgba(120, 123, 134, 0.65)',
    label: '#131722',
    muted: 'rgba(19, 23, 34, 0.50)',
    session: '#787b86',
    font: '10px Inter, system-ui, sans-serif',
  };
}

function paintLevels(
  ctx: CanvasRenderingContext2D,
  lines: ProfileLine[],
  labels: ProfileLabel[],
  colors: Palette,
): void {
  ctx.save();
  for (const line of lines) {
    ctx.strokeStyle = line.kind === 'poc' ? colors.poc : colors.vaLine;
    ctx.lineWidth = line.kind === 'poc' ? 1.5 : 1;
    ctx.setLineDash(line.kind === 'poc' ? [] : [3, 3]);
    ctx.beginPath();
    ctx.moveTo(line.x1, line.y);
    ctx.lineTo(line.x2, line.y);
    ctx.stroke();
  }
  ctx.setLineDash([]);
  ctx.font = colors.font;
  ctx.textBaseline = 'middle';
  for (const label of labels) {
    ctx.textAlign = label.align;
    ctx.fillStyle =
      label.kind === 'poc' ? colors.poc : label.kind === 'session' ? colors.session : colors.label;
    ctx.fillText(label.text, label.x, label.y);
  }
  ctx.restore();
}

function paintSvp(ctx: CanvasRenderingContext2D, layout: SvpLayout, colors: Palette): void {
  for (const bar of layout.bars) {
    ctx.fillStyle = bar.inVa ? colors.downVa : colors.down;
    ctx.fillRect(bar.x, bar.y, bar.downWidth, bar.height);
    ctx.fillStyle = bar.inVa ? colors.upVa : colors.up;
    ctx.fillRect(bar.x + bar.downWidth, bar.y, bar.upWidth, bar.height);
  }
  paintLevels(ctx, layout.lines, layout.labels, colors);
}

function paintTpo(ctx: CanvasRenderingContext2D, layout: TpoLayout, colors: Palette): void {
  if (layout.vaBand) {
    ctx.fillStyle = colors.vaBand;
    ctx.fillRect(layout.vaBand.x, layout.vaBand.y, layout.vaBand.width, layout.vaBand.height);
  }
  if (layout.pocBand) {
    ctx.fillStyle = colors.pocBand;
    ctx.fillRect(layout.pocBand.x, layout.pocBand.y, layout.pocBand.width, layout.pocBand.height);
  }
  for (const block of layout.blocks) {
    ctx.fillStyle = block.inVa ? colors.upVa : colors.muted;
    ctx.fillRect(block.x, block.y, block.width, block.height);
  }
  if (layout.letters.length > 0) {
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (const letter of layout.letters) {
      ctx.font = `${letter.fontSize}px Inter, system-ui, sans-serif`;
      ctx.fillStyle = letter.poc ? colors.poc : letter.inVa ? colors.label : colors.muted;
      ctx.fillText(letter.text, letter.x + letter.width / 2, letter.y);
    }
    ctx.restore();
  }
  paintLevels(ctx, layout.lines, layout.labels, colors);
}

export class ProfileOverlayManager {
  private readonly widget: IChartingLibraryWidget;
  private readonly host: HTMLElement;
  private readonly data = new SessionProfileData();

  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private raf = 0;
  private disposed = false;
  private lastFrame = 0;
  private lastPoll = 0;

  private symbol = '';
  private offset = Number.NaN;
  private bars = new Map<string, BarEntry>();
  private barsVersion = 0;
  private profiles = new Map<string, CachedProfile>();

  private svpValues: Record<string, unknown> = {};
  private tpoValues: Record<string, unknown> = {};
  private svpSettings: ProfileSettings | null = null;
  private tpoSettings: ProfileSettings | null = null;
  private svpVisible = false;
  private tpoVisible = false;

  private width = 0;
  private height = 0;
  private lastLeft = Number.NaN;
  private lastTop = Number.NaN;
  private lastSignature = '';
  /** 画布后备尺寸变化会清空内容，必须强制重画一次 */
  private backingChanged = false;

  constructor(widget: IChartingLibraryWidget, host: HTMLElement) {
    this.widget = widget;
    this.host = host;
  }

  start(): void {
    if (this.disposed || this.canvas) return;
    const canvas = document.createElement('canvas');
    canvas.setAttribute('aria-hidden', 'true');
    canvas.style.position = 'absolute';
    canvas.style.left = '0px';
    canvas.style.top = '0px';
    canvas.style.width = '0px';
    canvas.style.height = '0px';
    canvas.style.zIndex = '6';
    canvas.style.pointerEvents = 'none';
    canvas.style.display = 'none';
    this.host.appendChild(canvas);
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');

    const loop = (time: number) => {
      if (this.disposed) return;
      if (time - this.lastFrame >= FRAME_MS) {
        this.lastFrame = time;
        try {
          this.draw();
        } catch {
          // 图表切换/销毁瞬间内部对象可能暂时不可用，下一帧再试
          this.hide();
        }
      }
      this.raf = window.requestAnimationFrame(loop);
    };
    this.raf = window.requestAnimationFrame(loop);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    window.cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.data.dispose();
    this.canvas?.remove();
    this.canvas = null;
    this.ctx = null;
    this.bars.clear();
    this.profiles.clear();
  }

  private chart(): IChartWidgetApi | null {
    try {
      return this.widget.activeChart();
    } catch {
      return null;
    }
  }

  private findStudy(chart: IChartWidgetApi, description: string): StudyHandle | null {
    let studies;
    try {
      studies = chart.getAllStudies();
    } catch {
      return null;
    }
    const info = studies.find((item) => item.name === description);
    if (!info) return null;
    try {
      return { api: chart.getStudyById(info.id) };
    } catch {
      return null;
    }
  }

  private isVisible(handle: StudyHandle): boolean {
    try {
      return handle.api.isVisible();
    } catch {
      return true;
    }
  }

  private readInputs(handle: StudyHandle, kind: 'svp' | 'tpo'): void {
    let values: Record<string, unknown>;
    try {
      values = {};
      for (const item of handle.api.getInputValues()) values[String(item.id)] = item.value;
    } catch {
      return;
    }
    const previous = kind === 'svp' ? this.svpValues : this.tpoValues;
    if (JSON.stringify(previous) === JSON.stringify(values)) return;
    if (kind === 'svp') {
      this.svpValues = values;
      this.svpSettings = readProfileSettings(values, 'svp');
    } else {
      this.tpoValues = values;
      this.tpoSettings = readProfileSettings(values, 'tpo');
    }
    // 行数/价值区变了，旧的分布结果不能再复用
    this.profiles.clear();
  }

  private pollStudies(chart: IChartWidgetApi): void {
    const svp = this.findStudy(chart, SVP_DESCRIPTION);
    const tpo = this.findStudy(chart, TPO_DESCRIPTION);
    this.svpVisible = svp ? this.isVisible(svp) : false;
    this.tpoVisible = tpo ? this.isVisible(tpo) : false;
    if (svp) this.readInputs(svp, 'svp');
    if (tpo) this.readInputs(tpo, 'tpo');
  }

  private draw(): void {
    const chart = this.chart();
    if (!chart) {
      this.hide();
      return;
    }
    // 弹框在 iframe 内，宿主画布会整块盖住它；弹框关闭后下一帧自动恢复
    if (chartPopupOpen(this.host)) {
      this.hide();
      return;
    }
    const now = Date.now();
    if (now - this.lastPoll >= POLL_MS) {
      this.lastPoll = now;
      this.pollStudies(chart);
    }
    if (!this.svpVisible && !this.tpoVisible) {
      this.hide();
      return;
    }

    let resolution = '';
    try {
      resolution = String(chart.resolution());
    } catch {
      resolution = '';
    }
    // 日线及以上没有盘内会话，分布没有意义
    if (!/^\d+$/.test(resolution)) {
      this.hide();
      return;
    }

    let symbol = '';
    try {
      symbol = chart.symbol();
    } catch {
      symbol = '';
    }
    if (!symbol) {
      this.hide();
      return;
    }
    if (symbol !== this.symbol) {
      this.symbol = symbol;
      this.bars.clear();
      this.profiles.clear();
      this.barsVersion = 0;
      this.lastSignature = '';
    }

    const offset = chartServerOffset();
    if (offset !== this.offset) {
      this.offset = offset;
      this.bars.clear();
      this.profiles.clear();
      this.barsVersion = 0;
      this.lastSignature = '';
    }

    let ext: ReturnType<IChartWidgetApi['symbolExt']> = null;
    try {
      ext = chart.symbolExt();
    } catch {
      ext = null;
    }
    const spec = autoSessionSpec(ext?.type ?? 'forex');
    const tickSize =
      ext && Number.isFinite(ext.pricescale) && ext.pricescale > 0 ? 1 / ext.pricescale : 1e-5;

    let range: { from: number; to: number } | null = null;
    try {
      const visible = chart.getVisibleRange();
      const from = Number(visible.from);
      const to = Number(visible.to);
      if (Number.isFinite(from) && Number.isFinite(to) && to > from) range = { from, to };
    } catch {
      range = null;
    }
    if (!range) {
      this.hide();
      return;
    }

    const pane = measurePane(this.host, chart);
    if (!pane) {
      this.hide();
      return;
    }
    const toX = timeMapper(chart, pane.width);
    if (!toX) {
      this.hide();
      return;
    }

    const hostRect = this.host.getBoundingClientRect();
    this.place(pane.left - hostRect.left, pane.top - hostRect.top, pane.width, pane.height);

    const maxSessions =
      this.svpVisible && this.tpoVisible ? MAX_SESSIONS_BOTH : MAX_SESSIONS_SINGLE;
    const sessions = enumerateSessions(range.from, range.to, spec, offset, maxSessions);
    const nowChart = now / 1000 + offset;
    const targets: { session: SessionWindow; live: boolean; draw: SessionWindow }[] = [];
    for (const session of sessions) {
      const live = session.end > nowChart;
      // 正在进行的会话只画到「现在」，否则会锚到未来的会话终点、跑到画布外
      const draw = live ? { ...session, end: Math.max(session.start, nowChart) } : session;
      const a = toX(draw.start);
      const b = toX(draw.end);
      if (a == null || b == null) continue;
      const x1 = Math.max(0, Math.min(a, b));
      const x2 = Math.min(pane.width, Math.max(a, b));
      if (x2 - x1 >= MIN_SESSION_PX) targets.push({ session, live, draw });
    }

    if (targets.length === 0) {
      this.clearCanvas();
      this.show();
      this.lastSignature = '';
      this.backingChanged = false;
      return;
    }

    const visibleSessions = targets.map((target) => target.session);
    for (const target of targets) {
      const entry = this.bars.get(target.session.key);
      if (entry && !target.live) continue;
      void this.data
        .get(symbol, target.session, target.live)
        .then((bars) => {
          if (this.disposed || bars.length === 0) return;
          const existing = this.bars.get(target.session.key);
          if (existing?.bars === bars) return;
          this.bars.set(target.session.key, { bars, version: ++this.barsVersion });
          this.trimBars(visibleSessions);
        })
        .catch(() => {
          /* 网关离线时下一轮再试 */
        });
    }

    const theme = useApp.getState().theme;
    // 有进行中的会话时按分钟参与签名：即使没有新 K 线，分布也要跟着「现在」走
    const liveMinute = targets.some((target) => target.live) ? Math.round(nowChart / 60) : 0;
    const signature = [
      Math.round(pane.left - hostRect.left),
      Math.round(pane.top - hostRect.top),
      Math.round(pane.width),
      Math.round(pane.height),
      Math.round(range.from),
      Math.round(range.to),
      // 价格轴缩放/自动缩放时时间范围和画布尺寸可能都不变，必须把价格区间算进来
      pane.range ? `${Math.round(pane.range.from * 1e8)}:${Math.round(pane.range.to * 1e8)}` : 'x',
      // 页面缩放会改 DPR；即使 CSS 尺寸没变，也要按新的像素比重画
      window.devicePixelRatio,
      this.barsVersion,
      liveMinute,
      this.svpVisible ? JSON.stringify(this.svpSettings) : 'x',
      this.tpoVisible ? JSON.stringify(this.tpoSettings) : 'x',
      theme,
      spec.tz,
      spec.boundaryHour,
      targets.map((target) => target.draw.key).join(','),
    ].join('|');
    if (signature === this.lastSignature && !this.backingChanged) return;
    this.backingChanged = false;
    this.lastSignature = signature;

    const view = {
      width: pane.width,
      height: pane.height,
      timeToX: toX,
      priceToY: pane.coord,
    };
    const formatPrice = (price: number) => {
      try {
        return chart.priceFormatter().format(price);
      } catch {
        return price.toFixed(2);
      }
    };

    const svpLayouts: SvpLayout[] = [];
    const tpoLayouts: TpoLayout[] = [];
    for (const target of targets) {
      const entry = this.bars.get(target.session.key);
      if (!entry) continue;

      if (this.svpVisible && this.svpSettings) {
        const profile = this.volumeProfile(
          target.session.key,
          entry,
          this.svpSettings,
          tickSize,
        );
        if (profile) {
          const layout = layoutSvp(profile, target.draw, view, {
            placement: this.svpSettings.placement,
            showLevels: this.svpSettings.showLevels,
            showSessionLabel: this.svpSettings.showSessionLabel,
            formatPrice,
          });
          if (layout) svpLayouts.push(layout);
        }
      }

      if (this.tpoVisible && this.tpoSettings) {
        const profile = this.tpoProfile(
          target.session.key,
          target.session.start,
          entry,
          this.tpoSettings,
          tickSize,
        );
        if (profile) {
          const layout = layoutTpo(profile, target.draw, view, {
            placement: this.tpoSettings.placement,
            showLevels: this.tpoSettings.showLevels,
            showSessionLabel: this.tpoSettings.showSessionLabel,
            formatPrice,
          });
          if (layout) tpoLayouts.push(layout);
        }
      }
    }

    this.paint(svpLayouts, tpoLayouts, theme);
    this.show();
  }

  private volumeProfile(
    key: string,
    entry: BarEntry,
    settings: ProfileSettings,
    tickSize: number,
  ): VolumeProfile | null {
    const sig = `v|${entry.version}|${settings.rows}|${settings.vaPercent}`;
    const cacheKey = `svp:${key}`;
    const cached = this.profiles.get(cacheKey);
    if (cached && cached.sig === sig) return cached.value as VolumeProfile | null;

    const profile = buildVolumeProfile(
      entry.bars,
      settings.rows,
      tickSize,
      settings.vaPercent,
    );
    this.profiles.set(cacheKey, { sig, value: profile });
    this.trimProfiles();
    return profile;
  }

  private tpoProfile(
    key: string,
    start: number,
    entry: BarEntry,
    settings: ProfileSettings,
    tickSize: number,
  ): TpoProfile | null {
    const sig = `t|${entry.version}|${settings.rows}|${settings.vaPercent}|${settings.periodMinutes}`;
    const cacheKey = `tpo:${key}`;
    const cached = this.profiles.get(cacheKey);
    if (cached && cached.sig === sig) return cached.value as TpoProfile | null;

    const profile = buildTpoProfile(
      entry.bars,
      start,
      settings.periodMinutes,
      settings.rows,
      tickSize,
      settings.vaPercent,
    );
    this.profiles.set(cacheKey, { sig, value: profile });
    this.trimProfiles();
    return profile;
  }

  private trimBars(keep: SessionWindow[]): void {
    if (this.bars.size <= MAX_BARS_ENTRIES) return;
    const keepKeys = new Set(keep.map((session) => session.key));
    for (const key of this.bars.keys()) {
      if (this.bars.size <= MAX_BARS_ENTRIES / 2) break;
      if (!keepKeys.has(key)) this.bars.delete(key);
    }
  }

  private trimProfiles(): void {
    while (this.profiles.size > MAX_PROFILES) {
      const oldest = this.profiles.keys().next().value;
      if (oldest == null) break;
      this.profiles.delete(oldest);
    }
  }

  private place(left: number, top: number, width: number, height: number): void {
    const canvas = this.canvas;
    if (!canvas) return;
    const cssWidth = Math.max(1, Math.round(width));
    const cssHeight = Math.max(1, Math.round(height));
    const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
    const pixelWidth = Math.round(cssWidth * dpr);
    const pixelHeight = Math.round(cssHeight * dpr);
    if (canvas.width !== pixelWidth) {
      canvas.width = pixelWidth;
      this.backingChanged = true;
    }
    if (canvas.height !== pixelHeight) {
      canvas.height = pixelHeight;
      this.backingChanged = true;
    }
    const ctx = this.ctx;
    if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    if (left !== this.lastLeft) {
      canvas.style.left = `${Math.round(left)}px`;
      this.lastLeft = left;
    }
    if (top !== this.lastTop) {
      canvas.style.top = `${Math.round(top)}px`;
      this.lastTop = top;
    }
    if (cssWidth !== this.width) {
      canvas.style.width = `${cssWidth}px`;
      this.width = cssWidth;
    }
    if (cssHeight !== this.height) {
      canvas.style.height = `${cssHeight}px`;
      this.height = cssHeight;
    }
  }

  private paint(svpLayouts: SvpLayout[], tpoLayouts: TpoLayout[], theme: Theme): void {
    const ctx = this.ctx;
    if (!ctx) return;
    ctx.clearRect(0, 0, this.width, this.height);
    const colors = palette(theme);
    for (const layout of svpLayouts) paintSvp(ctx, layout, colors);
    for (const layout of tpoLayouts) paintTpo(ctx, layout, colors);
  }

  private clearCanvas(): void {
    if (!this.ctx) return;
    this.ctx.clearRect(0, 0, this.width, this.height);
  }

  private show(): void {
    const canvas = this.canvas;
    if (canvas && canvas.style.display !== 'block') canvas.style.display = 'block';
  }

  private hide(): void {
    const canvas = this.canvas;
    if (!canvas) return;
    if (canvas.style.display !== 'none') {
      canvas.style.display = 'none';
      this.clearCanvas();
    }
    this.lastSignature = '';
  }
}
