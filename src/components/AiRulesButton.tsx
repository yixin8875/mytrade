import { useEffect, useState } from 'react';
import { Loader2, Sparkles, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { gateway } from '../gateway/client';
import type { AiRulesResult, AiStatus, Playbook } from '../gateway/types';
import { useApp } from '../store/useApp';

interface Props {
  books: Playbook[];
  defaultBookId: string | null;
  onSaved: () => void | Promise<void>;
}

/**
 * 从最近复盘归纳规则候选；候选默认全不勾选，用户编辑并确认后才通过
 * strategy.save 写入策略手册。AI 不直接写库。
 */
export function AiRulesButton({ books, defaultBookId, onSaved }: Props) {
  const notify = useApp((s) => s.notify);
  const [status, setStatus] = useState<AiStatus | null>(null);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<AiRulesResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [bookId, setBookId] = useState('');
  const [edits, setEdits] = useState<Record<number, string>>({});
  const [checked, setChecked] = useState<Record<number, boolean>>({});

  useEffect(() => {
    let alive = true;
    gateway
      .call<AiStatus>('ai.status')
      .then((next) => {
        if (alive) setStatus(next);
      })
      .catch(() => {
        if (alive) setStatus(null);
      });
    return () => {
      alive = false;
    };
  }, []);

  const run = async () => {
    setOpen(true);
    setLoading(true);
    setError(null);
    setResult(null);
    setEdits({});
    setChecked({});
    setBookId((prev) => prev || defaultBookId || books[0]?.id || '');
    try {
      const next = await gateway.call<AiRulesResult>('ai.rules', { days: 90 });
      setResult(next);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const book = books.find((item) => item.id === bookId) ?? null;
  const candidates = result?.candidates ?? [];
  const selected = candidates
    .map((candidate, index) => ({ candidate, index }))
    .filter(({ index }) => checked[index]);

  const write = async () => {
    if (!book || selected.length === 0) return;
    const texts = selected
      .map(({ candidate, index }) => (edits[index] ?? candidate.text).trim())
      .filter(Boolean);
    const rules = [...book.rules];
    for (const text of texts) {
      if (!rules.includes(text)) rules.push(text);
    }
    setSaving(true);
    try {
      await gateway.call('strategy.save', {
        id: book.id,
        name: book.name,
        description: book.description,
        rules,
      });
      notify('success', `已写入 ${texts.length} 条候选规则`);
      setOpen(false);
      await onSaved();
    } catch (err) {
      notify('error', (err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  if (!status?.enabled || !status.hasKey) return null;

  return (
    <>
      <Button variant="outline" onClick={() => void run()}>
        <Sparkles size={14} strokeWidth={1.5} />
        AI 候选规则
      </Button>

      {open && (
        <Dialog open onOpenChange={(next) => !next && setOpen(false)}>
          <DialogPopup showCloseButton={false} className="max-w-[640px]">
            <DialogHeader className="flex-row items-center justify-between">
              <DialogTitle>从最近复盘生成候选规则</DialogTitle>
              <DialogClose
                render={<Button size="icon-sm" variant="ghost" aria-label="关闭" />}
                onClick={() => setOpen(false)}
              >
                <X size={18} strokeWidth={1.6} />
              </DialogClose>
            </DialogHeader>

            <DialogPanel className="space-y-3">
              <p className="text-[11px] leading-relaxed text-muted-foreground/70">
                只读取本机最近 90 天的复盘「问题」与「下次怎么做」、被违反的规则和亏损标签；
                候选默认不勾选，确认后才会写入策略手册。
              </p>

              {loading && (
                <div className="flex items-center gap-2 rounded-lg border border-border bg-muted px-3 py-4 text-[12px] text-muted-foreground">
                  <Loader2 size={15} strokeWidth={1.6} className="animate-spin" />
                  正在归纳最近复盘…
                </div>
              )}

              {error && (
                <div className="rounded-lg border border-warning/30 bg-warning/5 px-3 py-2 text-[11px] text-warning-foreground">
                  {error}
                  <button
                    type="button"
                    onClick={() => void run()}
                    className="ml-2 underline-offset-2 hover:underline"
                  >
                    重试
                  </button>
                </div>
              )}

              {result && !loading && (
                <>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground/60">
                    <span>
                      参考 {result.sourceCount} 份复盘 · {result.days} 天 · {result.model}
                    </span>
                    <span className="num font-mono">
                      入 {(result.usage?.input ?? 0).toLocaleString()} / 出{' '}
                      {(result.usage?.output ?? 0).toLocaleString()} tokens
                    </span>
                  </div>

                  <label className="flex flex-wrap items-center gap-2">
                    <span className="text-[11px] font-medium text-muted-foreground">
                      写入策略手册
                    </span>
                    <Select
                      value={bookId}
                      onValueChange={(value) => {
                        if (value) setBookId(value);
                      }}
                    >
                      <SelectTrigger className="w-56 text-[11px]">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectPopup>
                        {books.map((item) => (
                          <SelectItem key={item.id} value={item.id}>
                            {item.name}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </label>
                  {books.length === 0 && (
                    <p className="text-[11px] text-warning-foreground">
                      还没有策略手册，先创建一份再写入候选规则。
                    </p>
                  )}

                  <div className="space-y-2">
                    {candidates.map((candidate, index) => (
                      <div key={index} className="rounded-lg border border-border p-3">
                        <div className="flex items-start gap-2">
                          <Checkbox
                            checked={Boolean(checked[index])}
                            onCheckedChange={(value) =>
                              setChecked((prev) => ({ ...prev, [index]: Boolean(value) }))
                            }
                            aria-label={`选择规则 ${index + 1}`}
                            className="mt-1"
                          />
                          <div className="min-w-0 flex-1 space-y-1.5">
                            <Input
                              value={edits[index] ?? candidate.text}
                              onChange={(event) =>
                                setEdits((prev) => ({ ...prev, [index]: event.target.value }))
                              }
                              maxLength={120}
                              aria-label={`规则 ${index + 1}`}
                              className="text-[12px]"
                            />
                            {candidate.reason && (
                              <p className="text-[11px] leading-snug text-muted-foreground">
                                依据：{candidate.reason}
                              </p>
                            )}
                            <div className="flex flex-wrap gap-1.5">
                              {candidate.sources.map((source) => (
                                <span
                                  key={source}
                                  className="rounded-md border border-border/60 bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
                                >
                                  {source}
                                </span>
                              ))}
                              {candidate.sources.length === 0 && (
                                <span className="text-[10px] text-muted-foreground/60">
                                  来源：最近复盘
                                </span>
                              )}
                            </div>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </DialogPanel>

            <DialogFooter>
              <Button variant="outline" onClick={() => setOpen(false)}>
                取消
              </Button>
              <Button
                onClick={() => void write()}
                disabled={saving || selected.length === 0 || !book}
              >
                {saving ? '写入中…' : `写入策略手册（${selected.length}）`}
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      )}
    </>
  );
}
