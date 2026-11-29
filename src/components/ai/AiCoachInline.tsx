import { useEffect, useState } from 'react';
import { Sparkles } from 'lucide-react';
import { gateway } from '../../gateway/client';
import { parseAiReview } from '../../lib/aiReviewText';
import type { AiCoachResult, AiPreviewResult, AiStatus } from '../../gateway/types';
import { Button } from '../ui/button';

function Sections({ text }: { text: string }) {
  return (
    <div className="space-y-1.5">
      {parseAiReview(text).map((section, index) => (
        <div key={`${section.title}-${index}`} className="space-y-0.5">
          {section.title && (
            <div className="text-[10px] font-medium text-foreground">{section.title}</div>
          )}
          {section.lines.map((line, lineIndex) => (
            <div
              key={`${line}-${lineIndex}`}
              className="text-[10px] leading-4 text-muted-foreground"
            >
              {line}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

/** 持仓体检 / 告警解释：只读、手动触发，AI 未开启时整块隐藏。 */
export function AiCoachInline({
  method,
  params,
  title,
  buttonLabel,
}: {
  method: 'ai.position' | 'ai.alert';
  params: Record<string, unknown>;
  title: string;
  buttonLabel: string;
}) {
  const [ready, setReady] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<AiCoachResult | null>(null);
  const [preview, setPreview] = useState<AiPreviewResult | null>(null);
  const [showPreview, setShowPreview] = useState(false);

  useEffect(() => {
    let alive = true;
    gateway
      .call<AiStatus>('ai.status')
      .then((data) => {
        if (alive) setReady(!!data.enabled && !!data.hasKey);
      })
      .catch(() => {
        if (alive) setReady(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  if (!ready) return null;

  const run = async () => {
    setBusy(true);
    setError('');
    try {
      setResult(await gateway.call<AiCoachResult>(method, params));
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const loadPreview = async () => {
    setShowPreview((value) => !value);
    if (preview) return;
    try {
      setPreview(await gateway.call<AiPreviewResult>(method, { ...params, preview: true }));
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <div className="mt-2 rounded-lg border border-border bg-muted/30 px-2.5 py-2">
      <div className="flex items-center gap-1.5">
        <Sparkles size={12} strokeWidth={1.5} className="text-muted-foreground" />
        <span className="text-[10px] font-medium text-foreground">{title}</span>
        <Button
          variant="ghost"
          size="xs"
          onClick={() => void run()}
          disabled={busy}
          className="ml-auto h-6 px-1.5 text-[10px] text-muted-foreground"
        >
          {busy ? '检查中…' : buttonLabel}
        </Button>
        <Button
          variant="ghost"
          size="xs"
          onClick={() => void loadPreview()}
          className="h-6 px-1 text-[10px] font-normal text-muted-foreground/70"
        >
          发送内容
        </Button>
      </div>

      {showPreview && preview && (
        <div className="mt-1.5 rounded border border-border bg-card px-2 py-1 text-[10px] leading-4">
          {preview.fields.map((field) => (
            <div key={field.key}>
              <span className="text-muted-foreground">{field.label}：</span>
              <span className="text-foreground">{field.text}</span>
            </div>
          ))}
          <div className="num mt-1 text-right font-mono text-[9px] text-muted-foreground/70">
            {preview.bytes} B
          </div>
        </div>
      )}

      {error && (
        <div className="mt-1.5 text-[10px] leading-4 text-destructive-foreground">{error}</div>
      )}

      {result && (
        <div className="mt-1.5 space-y-1.5 border-t border-border/60 pt-1.5">
          <Sections text={result.text} />
          <div className="text-[9px] text-muted-foreground/70">
            {result.disclaimer} · {result.provider} / {result.model}
            {result.cached ? ' · 缓存' : ''}
          </div>
        </div>
      )}
    </div>
  );
}
