import { ChevronRight, CircleAlert } from 'lucide-react';
import { Button } from '../../ui/button';
import { cn } from '../../../lib/utils';
import { OWNER_LABELS } from './errorExplain';

export function TechnicalDetails({ text, className }) {
  if (!text) return null;
  return (
    <details className={cn('group', className)}>
      <summary className="inline-flex cursor-pointer list-none items-center gap-1 rounded-md text-xs text-[var(--color-text-muted)] transition-colors duration-150 hover:text-[var(--color-text)] focus-visible:ring-2 focus-visible:ring-[var(--color-focus)]/50">
        <ChevronRight className="size-3.5 transition-transform duration-150 group-open:rotate-90" aria-hidden="true" />Technical details
      </summary>
      <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-md border border-[var(--color-border)] bg-[var(--color-surface-secondary)] p-3 font-mono text-xs leading-relaxed text-[var(--color-text-muted)]">{text}</pre>
    </details>
  );
}

export default function ErrorNotice({ error, compact = false, className, onAction }) {
  if (!error) return null;
  return (
    <div role="alert" className={cn('flex gap-3 rounded-lg border border-[var(--color-danger)]/25 bg-[var(--color-danger)]/[0.06]', compact ? 'px-3 py-2.5' : 'p-4', className)}>
      <CircleAlert className="mt-0.5 size-4 shrink-0 text-[var(--color-danger)]" aria-hidden="true" />
      <div className="min-w-0 flex-1 space-y-1">
        {OWNER_LABELS[error.owner] && <p className="text-xs text-[var(--color-text-muted)]">{OWNER_LABELS[error.owner]}</p>}
        <p className="text-sm font-medium text-[var(--color-text)]">{error.title}</p>
        {error.hint && <p className="text-sm leading-relaxed text-[var(--color-text-secondary)]">{error.hint}</p>}
        {error.action && onAction && (
          <Button type="button" size="sm" variant="secondary" className="mt-2" onClick={() => onAction(error.action.view)}>{error.action.label}</Button>
        )}
        <TechnicalDetails text={error.detail} className="pt-1" />
      </div>
    </div>
  );
}
