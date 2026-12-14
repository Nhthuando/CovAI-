import { useEffect, useId, useRef, useState } from 'react';
import { Check, Circle, Copy, KeyRound, X } from 'lucide-react';
import { Button } from '../../ui/button';
import { Badge } from '../../common/Badge';
import { Card, CardHeader, CardContent } from '../../common/Card';
import { cn } from '../../../lib/utils';
import { buttonClass, inputClass, tones } from './evaluationTheme';

const liveDotTone = {
  emerald: 'bg-emerald-400',
  rose: 'bg-rose-400',
  amber: 'bg-amber-400',
  sky: 'bg-sky-400',
  muted: 'bg-[var(--color-text-disabled)]',
};

export function LiveDot({ tone = 'sky', pulse = false, className = '' }) {
  const color = liveDotTone[tone] || liveDotTone.muted;
  return (
    <span aria-hidden="true" className={cn('relative inline-flex size-2 shrink-0', className)}>
      {pulse && <span className={cn('absolute inline-flex size-full animate-ping rounded-full opacity-75', color)} />}
      <span className={cn('relative inline-flex size-2 rounded-full', color)} />
    </span>
  );
}

export function StepStatusIcon({ done, current }) {
  const Icon = done ? Check : Circle;
  return <Icon role="img" aria-label={done ? 'Done' : current ? 'Current or next step' : 'Not ready'}
    fill={!done && current ? 'currentColor' : 'none'}
    className={`h-4 w-4 shrink-0 ${done ? 'text-[var(--color-success)]' : current ? 'text-[var(--color-primary)]' : 'text-[var(--color-text-muted)]'}`} />;
}

export function StatusBadge({ value }) {
  const status = String(value || 'NOT_EVALUATED').toUpperCase();
  let tone;
  if (['PASSED', 'COMPLETED', 'READY'].includes(status)) tone = 'emerald';
  else if (['FAILED', 'ERROR', 'CRITICAL'].includes(status)) tone = 'rose';
  else if (['INCOMPLETE', 'WARNING', 'QUEUED', 'HIGH', 'MEDIUM', 'UNVERIFIED REFERENCE'].includes(status)) {
    tone = 'amber';
  } else if (status === 'RUNNING') tone = 'sky';
  return (
    <Badge variant="default" size="sm"
      className={`rounded-md duration-150 ${tones[tone] || ''}`}>
      {status === 'RUNNING' && <LiveDot tone="sky" pulse className="mr-1" />}
      {status.replaceAll('_', ' ')}
    </Badge>
  );
}

export function Panel({ title, description, actions, children, className = '' }) {
  return (
    <Card className={`min-w-0 rounded-lg ${className}`}>
      {(title || actions) && (
        <CardHeader className="flex-wrap px-5 py-4">
          <div className="min-w-0">
            <h2 className="text-sm font-medium">{title}</h2>
            {description && <p className="mt-1 text-sm text-[var(--color-text-muted)]">{description}</p>}
          </div>
          {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
        </CardHeader>
      )}
      <CardContent className="space-y-4 p-5">{children}</CardContent>
    </Card>
  );
}

export function SectionLabel({ children, className = '' }) {
  return <h3 className={`text-xs font-medium text-[var(--color-text-muted)] ${className}`}>{children}</h3>;
}

export function Field({ label, hint, children }) {
  return (
    <label className="flex min-w-0 flex-col gap-2 text-sm">
      <span className="font-medium text-[var(--color-text-secondary)]">{label}</span>
      {children}
      {hint && <span className="text-xs text-[var(--color-text-muted)]">{hint}</span>}
    </label>
  );
}

export function MetricCard({ label, value, sub, tone }) {
  return (
    <Card className={`rounded-lg p-5 ${tones[tone] || ''}`}>
      <p className="text-sm text-[var(--color-text-secondary)]">{label}</p>
      <div className="my-2 text-4xl font-medium font-mono tabular-nums">{value}</div>
      {sub && <div className="text-sm text-[var(--color-text-muted)]">{sub}</div>}
    </Card>
  );
}

export function EmptyState({ icon: Icon, title, description, action }) {
  return (
    <div className="flex flex-col items-center gap-3 rounded-lg border border-dashed border-[var(--color-border)] bg-[var(--color-surface)] px-6 py-10 text-center">
      {Icon && <Icon aria-hidden="true" className="size-6 text-[var(--color-text-muted)]" />}
      <h2 className="text-sm font-medium">{title}</h2>
      {description && <p className="max-w-md text-sm text-[var(--color-text-muted)]">{description}</p>}
      {action && <div className="pt-1">{action}</div>}
    </div>
  );
}

export function JsonEditor({ label, value, onChange, disabled }) {
  const [text, setText] = useState(() => JSON.stringify(value, null, 2));
  const [error, setError] = useState('');
  return (
    <Field label={label}>
      <textarea className={`${inputClass} font-mono tabular-nums`} disabled={disabled}
        rows={8} value={text} spellCheck={false} onChange={event => {
          setText(event.target.value);
          try {
            const parsed = JSON.parse(event.target.value);
            const invalid = Array.isArray(value)
              ? !Array.isArray(parsed)
              : !parsed || typeof parsed !== 'object' || Array.isArray(parsed);
            if (invalid) throw new Error('Invalid shape');
            onChange(parsed);
            setError('');
          } catch {
            setError('Invalid JSON or configuration. These edits have not been applied.');
          }
        }} />
      {error && <span role="alert" className="text-[var(--color-danger)]">{error}</span>}
    </Field>
  );
}

export function CopyCommand({ command }) {
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const timer = useRef(null);
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <div>
      <div className="flex items-center gap-3 rounded-md border border-[var(--color-border)] p-3">
        <code className="min-w-0 flex-1 break-all text-xs font-mono tabular-nums">{command}</code>
        <Button className={buttonClass} variant="ghost" size="sm" onClick={async () => {
          try {
            await navigator.clipboard.writeText(command);
            setCopied(true);
            setError('');
            clearTimeout(timer.current);
            timer.current = setTimeout(() => setCopied(false), 2000);
          } catch (failure) {
            setError(failure.message || 'Could not copy the command.');
          }
        }}>
          <Copy aria-hidden="true" />{copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      {error && <p role="alert" className="text-sm text-[var(--color-danger)]">{error}</p>}
    </div>
  );
}

export function SecretInput({ label, value, onChange, hint, sessionStored = false, onClearSession, placeholder }) {
  const id = useId();
  return (
    <Field label={label}>
      <div className="relative flex items-center">
        <input className={cn(inputClass, sessionStored && 'pr-24')} type="password" autoComplete="new-password"
          value={value} placeholder={placeholder}
          onChange={event => onChange(event.target.value)} aria-describedby={hint ? id : undefined} />
        {sessionStored && value && onClearSession && (
          <button type="button" onClick={onClearSession}
            title="Clear key from current tab memory"
            className="absolute right-2 inline-flex items-center gap-1 rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-2 py-0.5 text-xs text-[var(--color-text-muted)] transition-colors duration-150 hover:border-[var(--color-border-strong)] hover:text-[var(--color-text)]">
            <KeyRound className="size-3 text-[var(--color-success)]" aria-hidden="true" />
            <span>Clear</span>
            <X className="size-3" aria-hidden="true" />
          </button>
        )}
      </div>
      {hint && <span id={id} className="text-xs text-[var(--color-text-muted)]">{hint}</span>}
    </Field>
  );
}


export function ScoreBar({ value, passMark, className = '' }) {
  const has = Number.isFinite(value);
  const width = has ? Math.min(100, Math.max(value, 1)) : 0;
  const mark = Number.isFinite(passMark) ? Math.min(100, Math.max(0, passMark)) : null;
  const below = has && mark != null && value < mark;
  return (
    <div className={`relative h-1.5 rounded-sm bg-[var(--color-surface-muted)] ${className}`}>
      {has && <div className={`h-full rounded-sm transition-[width] duration-150 ${below ? 'bg-[var(--color-danger)]' : 'bg-[var(--color-text-primary)]'}`} style={{ width: `${width}%` }} />}
      {mark != null && <span aria-hidden="true" className="absolute -top-1 -bottom-1 w-px bg-[var(--color-text-secondary)]" style={{ left: `${mark}%` }} />}
    </div>
  );
}
