import { useEffect, useState } from 'react';
import { Sparkles, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { gateway } from '../gateway/client';
import { parseAiReview } from '../lib/aiReviewText';
import { useApp } from '../store/useApp';
import type {
  AiCoachResult,
  AiPreviewResult,
  AiStatus,
  AiViewResult,
  AiViewsResult,
} from '../gateway/types';
import { Button } from './ui/button';
import { Empty, EmptyDescription } from './ui/empty';

const HORIZON_BARS = 24;

function SectionList({ text }: { text: string }) {
  const sections = parseAiReview(text);
  return (
    <div className="space-y-2">
      {sections.map((section, index) => (
        <div key={`${section.title}-${index}`} className="space-y-0.5">
          {section.title && (
            <div className="text-[11px] font-medium text-foreground">{section.title}</div>
          )}
          {section.lines.map((line, lineIndex) => (
            <div
              key={`${line}-${lineIndex}`}
              className="text-[11px] leading-4 text-muted-foreground"
            >
              {line}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

function FieldList({ fields, bytes }: { fields: AiPreviewResult['fields']; bytes: number }) {
  return (
    <div className="rounded-lg border border-border bg-muted/30 px-2.5 py-2">
      <div className="mb-1 flex items-center justify-between text-[10px] text-muted-foreground">
        <span>将发送的字段</span>
        <span className="num font-mono">{bytes} B</span>
      </div>
      <div className="space-y-1">
        {fields.map((field) => (
          <div key={field.key} className="text-[10px] leading-4">
            <span className="text-muted-foreground">{field.label}：</span>
            <span className="text-foreground">{field.text}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function ResultMeta({
  provider,
  model,
  cached,
  generatedAt,
}: {
  provider: string;
  model: string;
  cached: boolean;
  generatedAt: number;
}) {
  return (
    <div className="text-[10px] text-muted-foreground/70">
      {provider} · {model} · {cached ? '缓存' : '新生成'} ·{' '}
      {new Date(generatedAt * 1000).toLocaleTimeString()}
    </div>
  );
}

/** 交易台右侧的 AI 盘面 / 研判：默认关闭，所有调用都由按钮触发。 */
export function AiMarketPanel() {
  const setOpen = useApp((s) => s.setAiOpen);
  const symbol = useApp((s) => s.symbol);
  const resolution = useApp((s) => s.resolution);

  const [tab, setTab] = useState<'market' | 'view'>('market');
  const [status, setStatus] = useState<AiStatus | null>(null);
  const [disabled, setDisabled] = useState(false);

  const [market, setMarket] = useState<AiCoachResult | null>(null);
  const [marketBusy, setMarketBusy] = useState(false);
  const [marketError, setMarketError] = useState('');
  const [marketPreview, setMarketPreview] = useState<AiPreviewResult | null>(null);
  const [marketKey, setMarketKey] = useState('');
  const [showMarketFields, setShowMarketFields] = useState(false);

  const [view, setView] = useState<AiViewResult | null>(null);
  const [viewBusy, setViewBusy] = useState(false);
  const [viewError, setViewError] = useState('');
  const [viewPreview, setViewPreview] = useState<AiPreviewResult | null>(null);
  const [showViewFields, setShowViewFields] = useState(false);
  const [views, setViews] = useState<AiViewsResult | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);

  const key = `${symbol}|${resolution}`;
  const stale = !!market && !!marketKey && marketKey !== key;

  useEffect(() => {
    let alive = true;
    gateway
      .call<AiStatus>('ai.status')
      .then((data) => {
        if (alive) setStatus(data);
      })
      .catch(() => {
        if (alive) setDisabled(true);
      });
    return () => {
      alive = false;
    };
  }, []);

  const ready = !!status?.enabled && !!status?.hasKey;

  const runMarket = async () => {
    if (!symbol || !resolution) return;
    setMarketBusy(true);
    setMarketError('');
    try {
      const next = await gateway.call<AiCoachResult>('ai.market', {
        symbol,
        timeframe: resolution,
      });
      setMarket(next);
      setMarketKey(key);
    } catch (error) {
      setMarketError((error as Error).message);
    } finally {
      setMarketBusy(false);
    }
  };

  const previewMarket = async () => {
    if (!symbol || !resolution) return;
    try {
      setMarketPreview(
        await gateway.call<AiPreviewResult>('ai.market', {
          symbol,
          timeframe: resolution,
          preview: true,
        }),
      );
    } catch (error) {
      setMarketError((error as Error).message);
    }
  };

  const refreshViews = async () => {
    try {
      setViews(await gateway.call<AiViewsResult>('ai.views', {}));
    } catch {
      /* 历史读取失败不阻塞研判生成 */
    }
  };

  const runView = async () => {
    if (!symbol || !resolution) return;
    setViewBusy(true);
    setViewError('');
    try {
      const next = await gateway.call<AiViewResult>('ai.view', {
        symbol,
        timeframe: resolution,
        horizonBars: HORIZON_BARS,
      });
      setView(next);
      await refreshViews();
    } catch (error) {
      setViewError((error as Error).message);
    } finally {
      setViewBusy(false);
    }
  };

  const previewView = async () => {
    if (!symbol || !resolution) return;
    try {
      setViewPreview(
        await gateway.call<AiPreviewResult>('ai.view', {
          symbol,
          timeframe: resolution,
          preview: true,
        }),
      );
    } catch (error) {
      setViewError((error as Error).message);
    }
  };

  useEffect(() => {
    if (tab === 'view' && ready) void refreshViews();
    // 只在切到研判页签时读取本地历史，不触发模型
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, ready]);

  return (
    <aside
      data-panel="ai"
      className="fixed right-4 top-14 z-30 flex max-h-[min(680px,calc(100vh-80px))] w-[380px] flex-col overflow-hidden rounded-xl border border-border bg-card shadow-lg"
    >
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-3">
        <Sparkles size={14} strokeWidth={1.5} className="text-muted-foreground" />
        <span className="text-[12px] font-medium text-foreground">AI 盘面</span>
        <div className="ml-1 flex items-center gap-0.5 rounded-md bg-muted/60 p-0.5">
          <button
            onClick={() => setTab('market')}
            aria-pressed={tab === 'market'}
            className={cn(
              'rounded px-2 py-1 text-[11px] transition-colors',
              tab === 'market'
                ? 'bg-card text-foreground shadow-sm'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            盘面
          </button>
          <button
            onClick={() => setTab('view')}
            aria-pressed={tab === 'view'}
            className={cn(
              'rounded px-2 py-1 text-[11px] transition-colors',
              tab === 'view'
                ? 'bg-card text-foreground shadow-sm'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            研判
          </button>
        </div>
        <div className="ml-auto flex items-center gap-1">
          <span className="num font-mono text-[10px] text-muted-foreground">
            {symbol || '—'} · {resolution || '—'}
          </span>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="关闭 AI 盘面"
            onClick={() => setOpen(false)}
            className="h-6 w-6 text-muted-foreground"
          >
            <X size={13} strokeWidth={1.5} />
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-3">
        {disabled || (status && !ready) ? (
          <Empty className="gap-1 px-2 py-8">
            <EmptyDescription className="text-[11px] leading-relaxed text-muted-foreground">
              AI 未开启或还没有保存 Key。
              <br />
              请到「设置 → AI」开启后再使用。
            </EmptyDescription>
          </Empty>
        ) : tab === 'market' ? (
          <>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                onClick={() => void runMarket()}
                disabled={marketBusy || !symbol}
                className="h-7 px-2.5 text-[11px]"
              >
                {marketBusy ? '分析中…' : '分析当前盘面'}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setShowMarketFields((value) => !value);
                  if (!marketPreview) void previewMarket();
                }}
                className="h-7 px-2 text-[11px] font-normal text-muted-foreground"
              >
                将发送哪些内容
              </Button>
            </div>

            {stale && (
              <div className="rounded-lg border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-[11px] text-warning-foreground">
                快照已过期：品种或周期变了，请重新分析。
              </div>
            )}

            {showMarketFields && marketPreview && (
              <FieldList fields={marketPreview.fields} bytes={marketPreview.bytes} />
            )}

            {marketError && (
              <div className="text-[11px] leading-4 text-destructive-foreground">{marketError}</div>
            )}

            {!market && !marketBusy && !marketError && (
              <Empty className="gap-1 px-2 py-6">
                <EmptyDescription className="text-[11px] leading-relaxed text-muted-foreground">
                  只解释结构与执行风险，不预测方向。
                  <br />
                  点上方按钮生成，图表变化后需要手动重新分析。
                </EmptyDescription>
              </Empty>
            )}

            {market && (
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setShowMarketFields((value) => !value)}
                    className="h-6 px-1 text-[10px] font-normal text-muted-foreground"
                  >
                    {showMarketFields ? '收起发送内容' : '查看发送内容'}
                  </Button>
                  <span className="num font-mono text-[10px] text-muted-foreground">
                    {market.timeframe} · {market.asOf || ''}
                  </span>
                </div>
                {showMarketFields && <FieldList fields={market.fields} bytes={market.bytes} />}
                <SectionList text={market.text} />
                <div className="border-t border-border/60 pt-1.5 text-[10px] text-muted-foreground">
                  {market.disclaimer}
                </div>
                <ResultMeta
                  provider={market.provider}
                  model={market.model}
                  cached={market.cached}
                  generatedAt={market.generatedAt}
                />
              </div>
            )}
          </>
        ) : (
          <>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                onClick={() => void runView()}
                disabled={viewBusy || !symbol}
                className="h-7 px-2.5 text-[11px]"
              >
                {viewBusy ? '研判中…' : '生成研判'}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setShowViewFields((value) => !value);
                  if (!viewPreview) void previewView();
                }}
                className="h-7 px-2 text-[11px] font-normal text-muted-foreground"
              >
                将发送哪些内容
              </Button>
            </div>
            <div className="text-[10px] leading-4 text-muted-foreground">
              概率性参考，不是交易信号；{HORIZON_BARS} 根所选周期 K 线后自动评估。
            </div>

            {showViewFields && viewPreview && (
              <FieldList fields={viewPreview.fields} bytes={viewPreview.bytes} />
            )}

            {viewError && (
              <div className="text-[11px] leading-4 text-destructive-foreground">{viewError}</div>
            )}

            {!view && !viewBusy && !viewError && (
              <Empty className="gap-1 px-2 py-6">
                <EmptyDescription className="text-[11px] leading-relaxed text-muted-foreground">
                  偏多 / 中性 / 偏空，附带依据、反方证据与失效条件。
                  <br />
                  把握度按信号一致性给出，不给百分比。
                </EmptyDescription>
              </Empty>
            )}

            {view && (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="rounded border border-border bg-muted px-1.5 py-0.5 text-[11px] text-foreground">
                    {view.direction}
                  </span>
                  <span className="rounded border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground">
                    把握度 {view.confidence}
                  </span>
                  <span className="rounded border border-border px-1.5 py-0.5 text-[10px] text-muted-foreground">
                    {view.horizon}
                  </span>
                  <span className="num ml-auto font-mono text-[10px] text-muted-foreground">
                    {view.timeframeLabel} · {view.cached ? '缓存' : '新生成'}
                  </span>
                </div>
                <SectionList text={view.text} />
                <div className="border-t border-border/60 pt-1.5 text-[10px] text-muted-foreground">
                  {view.disclaimer}
                </div>
                <ResultMeta
                  provider={view.provider}
                  model={view.model}
                  cached={view.cached}
                  generatedAt={view.generatedAt}
                />
              </div>
            )}

            {views && (
              <div className="space-y-2 border-t border-border/60 pt-2">
                <button
                  onClick={() => setHistoryOpen((value) => !value)}
                  aria-expanded={historyOpen}
                  className="flex w-full items-center justify-between text-[11px] text-foreground"
                >
                  <span>研判记录</span>
                  <span className="num font-mono text-[10px] text-muted-foreground">
                    {views.history.length} 条 · 待评估 {views.pending.length}
                  </span>
                </button>
                {views.stats.shown ? (
                  <div className="rounded-lg border border-border bg-muted/30 px-2.5 py-1.5 text-[10px] leading-4 text-muted-foreground">
                    命中率 {Math.round((views.stats.hitRate ?? 0) * 100)}% · 样本{' '}
                    {views.stats.sample}（命中 {views.stats.hits} / 相反 {views.stats.misses} /
                    震荡 {views.stats.ranges}）
                  </div>
                ) : (
                  <div className="text-[10px] leading-4 text-muted-foreground">
                    样本不足：方向性已评估 {views.stats.sample}/{views.stats.minSample}，暂不展示命中率。
                  </div>
                )}
                {historyOpen && (
                  <div className="space-y-1.5">
                    {views.history.slice(0, 8).map((item) => (
                      <div
                        key={item.id}
                        className="rounded-lg border border-border/60 px-2 py-1.5 text-[10px] leading-4"
                      >
                        <div className="flex items-center gap-1.5">
                          <span className="font-mono text-foreground">{item.symbol}</span>
                          <span className="text-muted-foreground">{item.timeframe}</span>
                          <span className="rounded bg-muted px-1 text-foreground">
                            {item.direction}
                          </span>
                          <span className="ml-auto text-muted-foreground">
                            {item.outcome === 'hit'
                              ? '命中'
                              : item.outcome === 'miss'
                                ? '相反'
                                : item.outcome === 'range'
                                  ? '震荡'
                                  : '待评估'}
                            {item.realizedMove != null
                              ? ` · ${item.realizedMove > 0 ? '+' : ''}${item.realizedMove} ATR`
                              : ''}
                          </span>
                        </div>
                        <div className="text-muted-foreground/70">
                          {new Date(item.createdAt * 1000).toLocaleString()} · {item.model}
                        </div>
                      </div>
                    ))}
                    {views.history.length === 0 && (
                      <div className="text-[10px] text-muted-foreground">还没有研判记录。</div>
                    )}
                  </div>
                )}
                <div className="text-[10px] text-muted-foreground/70">{views.disclaimer}</div>
              </div>
            )}
          </>
        )}
      </div>
    </aside>
  );
}
