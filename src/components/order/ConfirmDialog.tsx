import { cn } from '@/lib/utils';
import { fmtMoney, fmtPrice, fmtVolume } from '../../lib/format';
import { fmtNum, templateRiskLabel } from '../../lib/template';
import type {
  DisciplineGate,
  DisciplineRule,
  DraftOrder,
  Playbook,
  TradePreview,
  TradeTemplate,
} from '../../gateway/types';
import {
  AlertDialog,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from '../ui/alert-dialog';
import { Button } from '../ui/button';
import { Checkbox } from '../ui/checkbox';
import { Input } from '../ui/input';
import { AiPrecheck } from '../ai/AiPrecheck';
import { ConfirmRow, RuleButton, inputClass } from './primitives';

/** 下单确认弹窗：订单摘要 + 开仓清单门禁 */
export function ConfirmDialog({
  symbol,
  live = false,
  draft,
  pendingLabel,
  digits,
  step,
  preview,
  orderTag,
  templateArmed,
  template,
  steps,
  currency = '',
  riskDeviated,
  tpManual,
  disciplineEnabled,
  gate,
  gatePlaybooks,
  gateLoading,
  gateError,
  gateRules,
  gateMissing,
  gateViolated,
  gateShowConfirm,
  gateShowReason,
  gateProblem,
  gateConfirmed,
  gateReason,
  setGateConfirmed,
  setGateReason,
  busy,
  onSwitchPlaybook,
  onCheckRule,
  onOpenSettings,
  onCancel,
  onSend,
}: {
  symbol: string;
  /** 实盘下单：标题明确提示真实资金 */
  live?: boolean;
  draft: DraftOrder;
  pendingLabel: string;
  digits: number;
  step: number;
  preview: TradePreview | null;
  orderTag: string;
  templateArmed: boolean;
  template: TradeTemplate;
  /** 账户货币，风险金额模式显示在模板参数里 */
  currency?: string;
  steps: string;
  riskDeviated: boolean;
  tpManual: boolean;
  disciplineEnabled: boolean;
  gate: DisciplineGate | null;
  gatePlaybooks: Playbook[];
  gateLoading: boolean;
  gateError: string | null;
  gateRules: DisciplineRule[];
  gateMissing: string[];
  gateViolated: string[];
  gateShowConfirm: boolean;
  gateShowReason: boolean;
  gateProblem: string | null;
  gateConfirmed: boolean;
  gateReason: string;
  setGateConfirmed: (value: boolean) => void;
  setGateReason: (value: string) => void;
  busy: boolean;
  onSwitchPlaybook: (playbookId: string) => void;
  onCheckRule: (rule: string, followed: boolean | null) => void;
  onOpenSettings: () => void;
  onCancel: () => void;
  onSend: () => void;
}) {
  const hasSl = draft.sl != null && draft.sl > 0;
  const hasTp = draft.tp != null && draft.tp > 0;
  const actionLabel = draft.side === 'buy' ? '买入' : '卖出';

  return (
    <AlertDialog
      open
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
    >
      <AlertDialogPopup data-confirm="order" className="w-[420px] max-w-[92vw]">
        <AlertDialogHeader className="pb-2">
          <AlertDialogTitle>{live ? '确认实盘下单' : '确认下单'}</AlertDialogTitle>
          <AlertDialogDescription className="num font-mono text-[11px]">
            {symbol}
          </AlertDialogDescription>
        </AlertDialogHeader>

        <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-4 text-[13px]">
          <dl className="space-y-2">
            <ConfirmRow
              label="方向"
              value={draft.side === 'buy' ? '买入' : '卖出'}
              accent={draft.side === 'buy' ? 'text-success-foreground' : 'text-destructive-foreground'}
            />
            <ConfirmRow label="类型" value={draft.type === 'market' ? '市价' : pendingLabel} />
            <ConfirmRow label="手数" value={fmtVolume(draft.volume, step)} />
            <ConfirmRow
              label="价格"
              value={draft.type === 'market' ? '市价成交' : fmtPrice(draft.price, digits)}
            />
            {hasSl && <ConfirmRow label="止损" value={fmtPrice(draft.sl, digits)} />}
            {hasTp && <ConfirmRow label="止盈" value={fmtPrice(draft.tp, digits)} />}
            {!hasSl && !hasTp && (
              <ConfirmRow label="保护" value="未设置止损 / 止盈" accent="text-warning-foreground" />
            )}
            {preview?.riskAmount != null && (
              <ConfirmRow label="预估风险" value={fmtMoney(preview.riskAmount)} />
            )}
            {orderTag.trim() && <ConfirmRow label="策略标签" value={orderTag.trim()} />}
            {templateArmed && (
              <>
                <ConfirmRow label="模板" value={template.name} />
                <ConfirmRow
                  label="模板参数"
                  value={`${templateRiskLabel(template, currency)} 风险 · ${
                    template.rewardR > 0 ? `止盈 ${fmtNum(template.rewardR)}R` : '不自动设止盈'
                  }`}
                />
                {steps.trim() && <ConfirmRow label="模板阶段" value={steps} />}
              </>
            )}
            {templateArmed && (riskDeviated || tpManual) && (
              <ConfirmRow
                label="模板偏离"
                value={[riskDeviated ? '风险已改' : '', tpManual ? '止盈已改' : '']
                  .filter(Boolean)
                  .join(' · ')}
                accent="text-warning-foreground"
              />
            )}
          </dl>

          {disciplineEnabled && (
            <div className="mt-4 rounded-lg border border-border bg-muted/40 px-2.5 py-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-foreground">开仓清单</span>
                <select
                  value={gate?.playbookId ?? ''}
                  onChange={(event) => onSwitchPlaybook(event.target.value)}
                  disabled={gateLoading}
                  aria-label="切换开仓清单"
                  className="h-6 max-w-[180px] rounded border border-input bg-card px-1 text-[11px] text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:cursor-not-allowed disabled:bg-muted disabled:text-muted-foreground"
                >
                  <option value="">不关联清单</option>
                  {gatePlaybooks.map((book) => (
                    <option key={book.id} value={book.id}>
                      {book.name}
                    </option>
                  ))}
                </select>
              </div>

              {gateLoading && !gate ? (
                <div className="mt-2 text-[11px] text-muted-foreground">读取清单…</div>
              ) : gateError ? (
                <div className="mt-2 text-[11px] leading-4 text-warning-foreground">{gateError}</div>
              ) : gateRules.length === 0 ? (
                <div className="mt-2 space-y-1.5 text-[11px] text-muted-foreground">
                  <div>{gate?.playbookId ? '当前清单没有规则' : '未关联清单'}</div>
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={onOpenSettings}
                    className="h-6 px-1.5 text-[11px] font-normal"
                  >
                    去设置开仓纪律
                  </Button>
                </div>
              ) : (
                <>
                  <div className="mt-2 space-y-1">
                    {gateRules.map((item) => (
                      <div key={item.rule} className="flex items-center gap-1.5">
                        <span
                          className="min-w-0 flex-1 truncate text-[11px] text-foreground"
                          title={item.rule}
                        >
                          {item.rule}
                        </span>
                        <div className="flex shrink-0 gap-0.5">
                          <RuleButton
                            active={item.evaluated && item.followed === true}
                            tone="up"
                            onClick={() => onCheckRule(item.rule, true)}
                          >
                            遵守
                          </RuleButton>
                          <RuleButton
                            active={item.evaluated && item.followed === false}
                            tone="down"
                            onClick={() => onCheckRule(item.rule, false)}
                          >
                            违反
                          </RuleButton>
                          <RuleButton
                            active={item.evaluated && item.followed === null}
                            tone="na"
                            onClick={() => onCheckRule(item.rule, null)}
                          >
                            不适用
                          </RuleButton>
                        </div>
                      </div>
                    ))}
                  </div>
                  <div className="mt-1.5 text-[11px] text-muted-foreground">
                    已评估 {gateRules.length - gateMissing.length}/{gateRules.length} · 违反{' '}
                    {gateViolated.length}
                  </div>
                </>
              )}

              {gateShowConfirm && (
                <label className="mt-2 flex items-start gap-1.5 text-[11px] leading-4 text-foreground">
                  <Checkbox
                    checked={gateConfirmed}
                    onCheckedChange={(checked) => setGateConfirmed(checked === true)}
                    className="mt-0.5"
                  />
                  我已复核清单，仍然下单
                </label>
              )}
              {gateShowReason && (
                <Input
                  type="text"
                  value={gateReason}
                  maxLength={500}
                  placeholder="强行下单理由（写入审计）"
                  onChange={(event) => setGateReason(event.target.value)}
                  className={cn(inputClass, 'mt-2 h-7 text-[11px]')}
                />
              )}
              {gateProblem && (
                <div className="mt-1.5 text-[11px] leading-4 text-warning-foreground">
                  {gateProblem}
                </div>
              )}
            </div>
          )}

          <AiPrecheck
            symbol={symbol}
            draft={draft}
            preview={preview}
            rules={gateRules.map((item) => item.rule)}
            tag={orderTag}
          />
        </div>

        <AlertDialogFooter>
          <Button variant="outline" onClick={onCancel}>
            取消
          </Button>
          <Button
            onClick={onSend}
            disabled={busy || !!gateProblem}
            className={cn(
              busy || gateProblem
                ? 'cursor-not-allowed border border-border bg-muted text-muted-foreground'
                : draft.side === 'buy'
                  ? 'bg-success-solid text-white hover:bg-success-solid-hover'
                  : 'bg-destructive-solid text-white hover:bg-destructive-solid-hover',
            )}
          >
            {busy ? '发送中…' : gateProblem ? '清单未完成' : `确认${actionLabel} ${fmtVolume(draft.volume, step)} 手 ${symbol}`}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
