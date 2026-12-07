import { cn } from '@/lib/utils';
import { Card } from './ui/card';

export interface StatRow {
  label: string;
  value: string;
  hint?: string;
  tone?: string;
}

export interface StatGroupData {
  title: string;
  rows: StatRow[];
}

/** 页面主指标：一页只放一个，用字号和位置建立锚点 */
export function PrimaryStat({
  label,
  value,
  hint,
  tone,
}: {
  label: string;
  value: string;
  hint?: string;
  tone?: string;
}) {
  return (
    <Card data-primary="true" className="justify-between px-5 py-4">
      <div className="text-[13px] text-muted-foreground">{label}</div>
      <div
        className={cn(
          'num mt-3 font-mono text-[30px] font-medium leading-none tracking-[-0.02em]',
          tone,
        )}
      >
        {value}
      </div>
      <div className="mt-2 truncate text-[11px] text-muted-foreground" title={hint}>
        {hint ?? ' '}
      </div>
    </Card>
  );
}

/** 次级指标：按钱、过程、风险分栏，同一栏内只用一种数值字号 */
export function StatGroups({ groups }: { groups: StatGroupData[] }) {
  return (
    <Card className="overflow-hidden">
      <div className="grid sm:grid-cols-3">
        {groups.map((group, index) => (
          <div
            key={group.title}
            className={cn(
              'px-4 py-3',
              index > 0 && 'border-t border-border sm:border-l sm:border-t-0',
            )}
          >
            <div className="text-[11px] font-medium text-muted-foreground">{group.title}</div>
            <div className="mt-1 divide-y divide-border/70">
              {group.rows.map((row) => (
                <div key={row.label} className="py-2 first:pt-1.5 last:pb-1">
                  <div className="flex items-baseline justify-between gap-3">
                    <span className="shrink-0 text-[12px] text-muted-foreground">{row.label}</span>
                    <span
                      className={cn(
                        'num font-mono text-[15px] font-medium text-foreground',
                        row.tone,
                      )}
                    >
                      {row.value}
                    </span>
                  </div>
                  {row.hint && (
                    <div
                      className="mt-0.5 truncate text-[11px] text-muted-foreground"
                      title={row.hint}
                    >
                      {row.hint}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </Card>
  );
}
