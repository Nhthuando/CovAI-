import { ArrowRight, BotOff, Check, Code2, FileStack, KeyRound, ListChecks, MessageSquare, Play, Plug, ScanSearch, ShieldAlert, Zap } from 'lucide-react';
import { Button } from '../../ui/button';
import { Badge } from '../../ui/badge';
import { LiveDot, ScoreBar } from './ui';
import { cn } from '../../../lib/utils';
import { numberText, percentText } from './evaluationTheme';
import { getStepStatus, nextStep } from './evaluationSteps';
import { representativeScore } from './reportHelpers';

const steps = [
  { key: 'connect', title: 'Connect your chatbot', action: 'Connect chatbot', icon: Plug },
  { key: 'documents', title: 'Add business documents', action: 'Add documents', icon: FileStack },
  { key: 'questions', title: 'Review test questions', action: 'Review questions', icon: ListChecks },
  { key: 'run', title: 'Run the evaluation', action: 'Start evaluation', icon: Play },
];

function ToolCard({ icon: Icon, title, description, meta, action, onClick }) {
  return (
    <button type="button" onClick={onClick}
      className="group flex w-full cursor-pointer items-start gap-4 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-5 text-left transition-colors duration-150 outline-none hover:border-[var(--color-primary)]/40 focus-visible:ring-2 focus-visible:ring-[var(--color-focus)]/50">
      <span className="min-w-0 flex-1 space-y-1">
        <span className="flex flex-wrap items-center gap-2 text-sm font-medium"><Icon className="size-4 text-[var(--color-text-muted)]" aria-hidden="true" />{title}{meta}</span>
        <span className="block text-sm text-[var(--color-text-muted)]">{description}</span>
        <span className="inline-flex items-center gap-1 pt-1 text-xs font-medium text-[var(--color-primary)]">
          {action}<ArrowRight className="size-3.5 transition-transform duration-150 group-hover:translate-x-0.5" aria-hidden="true" />
        </span>
      </span>
    </button>
  );
}

function TelemetryCell({ label, value, sub }) {
  return (
    <div className="min-w-0 px-4 py-3">
      <p className="text-xs text-[var(--color-text-muted)]">{label}</p>
      <p className="mt-1 truncate text-sm font-medium text-[var(--color-text)]">{value}</p>
      {sub && <p className="mt-0.5 truncate text-xs text-[var(--color-text-muted)]">{sub}</p>}
    </div>
  );
}

export default function HomeScreen({ data, capabilities, api, act, busy, navigateView }) {
  const audit = data.designAudit;
  if (audit?.status === 'READY' && audit.detected === false) {
    return (
      <section className="space-y-4 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-6">
        <div className="grid size-10 place-items-center rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-secondary)] text-[var(--color-text-muted)]">
          <BotOff className="size-5" aria-hidden="true" />
        </div>
        <div className="space-y-1">
          <h2 className="text-lg font-medium text-[var(--color-text)]">No chatbot found in this project</h2>
          <p className="max-w-prose text-sm text-[var(--color-text-muted)]">CovAI scanned the code and found no AI SDK or chat endpoint. Chatbot evaluation tests apps that answer questions with an AI model, so there is nothing to test here.</p>
        </div>
        <div className="space-y-2 text-sm">
          <h3 className="font-medium text-[var(--color-text)]">What CovAI looked for</h3>
          <ul className="space-y-2 text-[var(--color-text-secondary)]">
            <li className="flex items-start gap-2"><Code2 className="mt-0.5 size-4 shrink-0 text-[var(--color-text-muted)]" aria-hidden="true" />AI SDKs such as OpenAI, Gemini or Anthropic</li>
            <li className="flex items-start gap-2"><MessageSquare className="mt-0.5 size-4 shrink-0 text-[var(--color-text-muted)]" aria-hidden="true" />A chat API route that sends messages to a model</li>
            <li className="flex items-start gap-2"><KeyRound className="mt-0.5 size-4 shrink-0 text-[var(--color-text-muted)]" aria-hidden="true" /><span>An LLM API key read from <code>process.env</code></span></li>
          </ul>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" onClick={() => navigateView('connect', { mode: 'external' })}>My chatbot runs elsewhere</Button>
          <Button variant="ghost" onClick={() => navigateView('audit')}>Scan again</Button>
        </div>
        <p className="text-xs text-[var(--color-text-muted)]">Testing a normal web app? Use System Test instead.</p>
      </section>
    );
  }

  const status = getStepStatus(data);
  const next = nextStep(status);
  const result = [...(data.runs || [])]
    // An interrupted run whose questions were all graded still has a real verdict worth showing.
    .filter(run => ['COMPLETED', 'ERROR', 'FAILED'].includes(run.executionStatus)
      || (run.executionStatus === 'INDETERMINATE' && ['PASSED', 'FAILED'].includes(run.summary?.verdict)))
    .sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0))[0];
  const failed = result && ['ERROR', 'FAILED'].includes(result.executionStatus);
  const verdict = result?.summary?.verdict || result?.verdict;
  const label = failed ? 'Run failed' : verdict === 'PASSED' ? 'Passed' : verdict === 'FAILED' ? "Didn't pass" : 'No verdict yet';
  const tone = label === 'Passed' ? 'success' : label === 'No verdict yet' ? 'warning' : 'danger';
  const explanation = failed ? 'The evaluation stopped before a report could be completed.'
    : verdict === 'PASSED' ? 'Your chatbot passed the evaluation checks.'
      : verdict === 'FAILED' ? 'Your chatbot did not pass the evaluation checks.'
        : "Some checks couldn't be graded, so there's no final verdict.";
  const latency = result?.summary?.latency?.avgMs;
  const { value: score, hidden, partial, scored, applicable } = representativeScore(result?.summary);
  const doneCount = steps.filter(step => status[step.key].done).length;

  const detected = audit?.status === 'READY' && audit.detected === true;
  const auto = audit?.autoFillConfig || {};
  const summary = audit?.summary || {};
  const candidateDocs = summary.candidateDocs || [];
  const recommendedDocs = candidateDocs.filter(doc => doc.recommended);
  const providerName = (summary.sdks || []).map(sdk => sdk.provider).find(Boolean) || 'Detected AI SDK';
  const requiredKey = (auto.llmEnvVars || summary.launchability?.requiredLlmEnvVars || [])[0] || null;
  const hasRateLimit = Boolean(auto.hasRateLimitMiddleware || summary.launchability?.hasRateLimitMiddleware);
  const canAutoSetup = Boolean(
    detected &&
    capabilities?.canRun &&
    (!data.targets?.length || !data.sources?.length || !data.profiles?.length),
  );
  const canGenerateInAutoSetup = (data.quota?.remaining ?? capabilities?.quota?.remaining ?? 50) >= 4;

  return (
    <div className="space-y-5">
      {detected && (
        <section aria-label="Detected chatbot configuration" className="overflow-hidden rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)]">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--color-border)] px-5 py-3.5">
            <div className="flex min-w-0 items-center gap-2.5">
              <LiveDot tone={summary.launchability?.ready ? 'emerald' : 'amber'} />
              <h2 className="truncate text-sm font-medium text-[var(--color-text)]">
                Chatbot detected in repository
              </h2>
              <Badge variant="outline" className="font-mono tabular-nums">
                {summary.launchability?.ready ? 'Auto-start ready' : 'External URL'}
              </Badge>
            </div>
            {canAutoSetup && (
              <Button size="sm" disabled={busy} onClick={() => act(async () => {
                const res = await api('/quick-setup', 'POST', { generateQuestions: canGenerateInAutoSetup });
                if (res?.profileVersionId) {
                  navigateView('questions', { profileVersionId: res.profileVersionId });
                } else {
                  navigateView(next);
                }
                return res;
              }, canGenerateInAutoSetup
                ? 'Connection, project documents and test set configured — writing test questions…'
                : 'Connection, project documents and test set configured.')}>
                <Zap aria-hidden="true" />
                {canGenerateInAutoSetup ? 'Auto-setup & write questions' : 'Auto-setup from project scan'}
              </Button>
            )}
          </div>
          <div className="grid divide-y divide-[var(--color-border)] sm:grid-cols-2 sm:divide-y-0 lg:grid-cols-4 lg:divide-x">
            <TelemetryCell
              label="Chat endpoint"
              value={<span className="font-mono tabular-nums">POST {auto.endpointPath || '/api/chat'}</span>}
              sub={auto.requiresRouteAuth ? 'Auth middleware detected (auto sign-in)' : 'Public / session route'}
            />
            <TelemetryCell
              label="AI provider & key"
              value={providerName}
              sub={requiredKey ? <span className="font-mono">{requiredKey} (RAM-only)</span> : 'No API key env var required'}
            />
            <TelemetryCell
              label="Anti-spam & pacing"
              value={hasRateLimit ? (
                <span className="inline-flex items-center gap-1.5 text-[var(--color-warning)]">
                  <ShieldAlert className="size-3.5 shrink-0" aria-hidden="true" />
                  Rate limit detected
                </span>
              ) : 'Standard route'}
              sub={hasRateLimit
                ? <span className="font-mono tabular-nums">Safe 2.0s pause · 1-by-1</span>
                : <span className="font-mono tabular-nums">Balanced 1.0s pause · 2×</span>}
            />
            <TelemetryCell
              label="Knowledge in source"
              value={recommendedDocs.length > 0
                ? <><span className="font-mono tabular-nums">{recommendedDocs.length}</span> recommended {recommendedDocs.length === 1 ? 'file' : 'files'}</>
                : candidateDocs.length > 0
                  ? <><span className="font-mono tabular-nums">{candidateDocs.length}</span> candidate {candidateDocs.length === 1 ? 'file' : 'files'}</>
                  : 'System prompt / README'}
              sub={recommendedDocs[0] ? <span className="font-mono">{recommendedDocs[0].path}</span> : 'Ready to import in Step 2'}
            />
          </div>
        </section>
      )}

      <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <section data-guide="eval-checklist" className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)]">
          <div className="flex items-center justify-between gap-3 border-b border-[var(--color-border)] px-5 py-4">
            <h2 className="text-sm font-medium">Get ready in 4 steps</h2>
            <span className="font-mono text-xs tabular-nums text-[var(--color-text-muted)]">{doneCount}/4 done</span>
          </div>
          <ol className="px-5 py-2">
            {steps.map((step, index) => {
              const done = status[step.key].done;
              const current = step.key === next;
              const Icon = step.icon;
              return (
                <li key={step.key} className="relative flex gap-4 py-4">
                  {index < steps.length - 1 && <span aria-hidden="true" className={cn('absolute left-[15px] top-12 bottom-[-8px] w-px', done ? 'bg-[var(--color-success)]/40' : 'bg-[var(--color-border)]')} />}
                  <span className={cn('relative z-[1] flex size-8 shrink-0 items-center justify-center rounded-md border',
                    done ? 'border-[var(--color-success)]/30 bg-[var(--color-success)]/10 text-[var(--color-success)]'
                      : current ? 'border-[var(--color-primary)]/40 bg-[var(--color-primary)]/10 text-[var(--color-primary)]'
                        : 'border-[var(--color-border)] bg-[var(--color-surface-secondary)] text-[var(--color-text-muted)]')}>
                    {done ? <Check className="size-4" aria-label="Done" /> : <Icon className="size-4" aria-hidden="true" />}
                  </span>
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-4 gap-y-2">
                    <div className="min-w-0 flex-1">
                      <h3 className={cn('text-sm font-medium', !done && !current && 'text-[var(--color-text-secondary)]')}>{step.title}</h3>
                      <p className="mt-0.5 text-sm text-[var(--color-text-muted)]">
                        {status[step.key].summary}
                      </p>
                    </div>
                    <Button size="sm" variant={current ? 'default' : 'ghost'} onClick={() => navigateView(step.key)}>
                      {current ? <>{step.action}<ArrowRight aria-hidden="true" /></> : done ? (step.key === 'run' ? 'Open' : 'Edit') : step.action}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ol>
        </section>

        <section data-guide="eval-latest" className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)]">
          <div className="border-b border-[var(--color-border)] px-5 py-4">
            <h2 className="text-sm font-medium">Latest result</h2>
          </div>
          {!result ? (
            <div className="flex flex-col items-center gap-3 px-6 py-10 text-center">
              <span className="flex size-10 items-center justify-center rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-secondary)]">
                <Play className="size-5 text-[var(--color-text-muted)]" aria-hidden="true" />
              </span>
              <p className="text-sm font-medium">No results yet</p>
              <p className="max-w-xs text-sm text-[var(--color-text-muted)]">Run your first evaluation to see how your chatbot does.</p>
            </div>
          ) : (
            <div className="space-y-5 p-5">
              <div className="flex items-center gap-5">
                <div className="space-y-1">
                  <p className="font-mono leading-none tabular-nums"><span className="text-4xl font-medium" title={hidden ? `Only ${scored} of ${applicable} checks graded` : undefined}>
                    {hidden ? '—' : numberText(score, 0)}
                    {!hidden && partial && <span className="text-xs font-normal text-[var(--color-text-muted)]"> partial</span>}
                  </span><span className="text-sm text-[var(--color-text-muted)]">/100</span></p>
                  <ScoreBar value={score} className="w-40" />
                </div>
                <div className="min-w-0 space-y-1.5">
                  <Badge variant={tone}>{label}</Badge>
                  <p className="text-sm text-[var(--color-text-muted)]">{explanation}</p>
                </div>
              </div>
              <dl className="grid grid-cols-2 divide-x divide-[var(--color-border)] rounded-md border border-[var(--color-border)]">
                <div className="px-4 py-3">
                  <dt className="text-xs text-[var(--color-text-muted)]">Questions passed</dt>
                  <dd className="mt-1 font-mono text-lg font-medium tabular-nums">{percentText(result.summary?.scenarioPassRate?.wilson95?.rate)}</dd>
                </div>
                <div className="px-4 py-3">
                  <dt className="text-xs text-[var(--color-text-muted)]">Avg reply time</dt>
                  <dd className="mt-1 font-mono text-lg font-medium tabular-nums">{Number.isFinite(latency) ? `${(latency / 1000).toFixed(1)}s` : '—'}</dd>
                </div>
              </dl>
              <Button variant="secondary" className="w-full" onClick={() => navigateView('run', { runId: result.id })}>
                Open full report<ArrowRight aria-hidden="true" />
              </Button>
            </div>
          )}
        </section>
      </div>

      <div data-guide="eval-tools" className="grid gap-5 md:grid-cols-2">
        <ToolCard icon={ScanSearch} title="Check the grading AI" onClick={() => navigateView('review')}
          description="Grade a few answers yourself to see if the grading AI agrees with you."
          action="Start checking" />
        <ToolCard icon={Code2} title="Code review" onClick={() => navigateView('audit')}
          description="Scan your chatbot's source code for common safety and design issues."
          meta={audit && <Badge variant="outline" className="font-mono tabular-nums">{audit.designScore ?? '—'}/100 · {audit.findings?.length ?? 0} findings</Badge>}
          action={audit ? 'Open code review' : 'Scan code'} />
      </div>
    </div>
  );
}
