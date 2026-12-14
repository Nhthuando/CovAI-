import { useState } from 'react';
import { AlertCircle, CheckCircle2, KeyRound, X } from 'lucide-react';
import { Button } from '../../ui/button.jsx';
import UnifiedExecutionBanner from '../shared/UnifiedExecutionBanner.jsx';

const buttonMotion = 'transition-colors duration-150 active:scale-[0.98] focus-visible:ring-2 focus-visible:ring-[var(--color-focus)]/40';

export default function GenerationProgressStrip({ task, plan, onCancel, onReview, onRetry, onDismiss, onOpenSetup, onApply, applying = false }) {
  const running = task.state === 'RUNNING' || task.state === 'QUEUED';
  const [canceling, setCanceling] = useState(false);

  if (running) {
    const percent = Math.max(4, Math.min(100, task.percent ?? 5));
    return (
      <UnifiedExecutionBanner
        title={
          task.state === 'QUEUED'
            ? 'Queued System Test Generation...'
            : 'Generating AI System Test Scenarios...'
        }
        subtitle={task.message || 'Preparing application environment and live page verification...'}
        progress={percent}
        jobId={task.jobId || task.id || null}
        startedAt={task.startedAt || null}
        isCanceling={canceling}
        onCancel={
          onCancel
            ? async () => {
                setCanceling(true);
                try {
                  await onCancel();
                } finally {
                  setCanceling(false);
                }
              }
            : null
        }
      />
    );
  }

  const succeeded = task.state === 'SUCCEEDED';
  const message = task.error?.code === 'AI_PROVIDER_BUSY'
    ? 'The AI service is busy. Try again in a minute.'
    : task.error?.message;
  const incomplete = succeeded && plan && plan.covered < plan.total;
  const externalReqs = Array.isArray(task.externalRequirements) ? task.externalRequirements : [];
  const externalVars = [...new Set(externalReqs.flatMap((r) => r?.variables || []).filter(Boolean))];
  const needsExternalKeys = succeeded && (externalVars.length > 0 || Boolean(task.disabledControls));
  const tone = incomplete ? 'bg-[var(--color-surface)] border-[var(--color-border)]' : succeeded
    ? 'bg-emerald-500/10 border-emerald-500/25'
    : 'bg-rose-500/10 border-rose-500/25';
  const Icon = succeeded && !incomplete ? CheckCircle2 : AlertCircle;

  return (
    <div role="status" aria-live="polite" className={`w-full rounded-lg border px-3 py-2 text-sm ${tone}`}>
      <div className="flex flex-wrap items-center gap-2">
        <Icon size={16} className={incomplete ? 'shrink-0 text-[var(--color-text-secondary)]' : succeeded ? 'shrink-0 text-[color:color-mix(in_srgb,var(--color-text)_65%,#10b981)]' : 'shrink-0 text-[var(--color-danger)]'} aria-hidden="true" />
        <p className="min-w-0 flex-1 break-words" title={succeeded ? undefined : message}>
          <strong className="font-semibold">{incomplete
            ? `Partial draft · ${plan.covered}/${plan.total} planned cases covered · ${plan.missing} missing · ${plan.failed} failed verification`
            : succeeded ? `${task.scenarioCount} ${task.scenarioCount === 1 ? "test" : "tests"} generated` : 'Generation failed'}</strong>
          {needsExternalKeys && (
            <span className="text-[var(--color-text-secondary)]">
              {externalVars.length > 0
                ? ` · Add ${externalVars.join(', ')} in Test setup before running`
                : ' · Configure external service keys in Test setup before running'}
            </span>
          )}
          {!succeeded && message && ` · ${message}`}
        </p>
        {needsExternalKeys && onOpenSetup && (
          <Button
            size="sm"
            variant="outline"
            className={buttonMotion}
            onClick={() => onOpenSetup(externalReqs[0]?.id)}
          >
            <KeyRound size={13} />
            Configure keys
          </Button>
        )}
        <Button size="sm" variant={succeeded && !onApply ? 'default' : 'outline'} className={buttonMotion} onClick={succeeded ? onReview : onRetry}>
          {succeeded ? 'Review' : 'Try again'}
        </Button>
        {succeeded && onApply && <Button size="sm" loading={applying} onClick={onApply}>Apply</Button>}
        <Button size="icon-sm" variant="ghost" onClick={onDismiss} aria-label="Dismiss generation notice">
          <X size={16} aria-hidden="true" />
        </Button>
      </div>
      {task.state === 'FAILED' && Boolean(task.error?.scenarios?.length) && (
        <details className="mt-1 break-words text-xs text-[var(--color-text-secondary)]">
          <summary className="cursor-pointer">Why it failed</summary>
          <ul className="mt-1 list-disc pl-4">
            {task.error.scenarios.map(({ title, reason }) => <li key={title}>{title} — {reason}</li>)}
          </ul>
        </details>
      )}
    </div>
  );
}
