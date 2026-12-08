import { Check, CircleAlert, CircleHelp, Minus, X } from 'lucide-react';
import { Badge } from '../../ui/badge';
import { cn } from '../../../lib/utils';
import { resultLabel } from './criterionLabels';

const resultStyle = {
  PASSED: { variant: 'success', icon: Check, cell: 'text-[var(--color-success)]' },
  FAILED: { variant: 'danger', icon: X, cell: 'bg-[var(--color-danger)]/10 text-[var(--color-danger)]' },
  ERROR: { variant: 'warning', icon: CircleAlert, cell: 'text-[var(--color-warning)]' },
  INSUFFICIENT_EVIDENCE: { variant: 'warning', icon: CircleHelp, cell: 'text-[var(--color-warning)]' },
  NOT_APPLICABLE: { variant: 'outline', icon: Minus, cell: 'text-[var(--color-text-disabled)]' },
};
const styleFor = value => resultStyle[value] || resultStyle.NOT_APPLICABLE;

export function ResultChip({ value, className }) {
  const { variant, icon: Icon } = styleFor(value);
  return <Badge variant={variant} className={className}><Icon aria-hidden="true" />{resultLabel(value)}</Badge>;
}

// One square in the results matrix.
export function ResultCell({ value, label }) {
  const { cell, icon: Icon } = styleFor(value);
  return (
    <span title={label ? `${label}: ${resultLabel(value)}` : resultLabel(value)}
      className={cn('mx-auto flex h-7 w-full max-w-14 items-center justify-center rounded-md', cell)}>
      <Icon className="size-3.5" aria-label={resultLabel(value)} />
    </span>
  );
}

export function ReportMetric({ label, value, children, danger = false }) {
  return (
    <div className="min-w-0 space-y-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-5">
      <p className="text-xs text-[var(--color-text-muted)]">
        {label}
      </p>
      <p className={cn('break-words font-mono text-2xl font-medium tabular-nums', danger && 'text-[var(--color-danger)]')}>{value}</p>
      {children && <div className="space-y-1.5 text-xs text-[var(--color-text-muted)]">{children}</div>}
    </div>
  );
}
