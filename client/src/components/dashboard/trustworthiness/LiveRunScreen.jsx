import { useState } from 'react';
import { DatabaseZap, FileDown, FileJson, History, Play, Plus, RefreshCcw, RotateCw, Trash2 } from 'lucide-react';
import { Button } from '../../ui/button';
import { Hint } from '../../ui/tooltip';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../../ui/sheet';
import { Skeleton } from '../../common/Skeleton';
import ConfirmDialog from '../../common/ConfirmDialog';
import { cn } from '../../../lib/utils';
import { isEvaluationActive, useTrustworthinessQuery } from '../../../hooks/useTrustworthinessQuery';
import { downloadEvaluation } from '../../../services/trustworthiness.service';
import { EmptyState, Field, SecretInput } from './ui';
import { inputClass, numberText } from './evaluationTheme';
import RunProgress from './RunProgress';
import RunReport from './RunReport';
import { representativeScore, runDate, runStatus } from './reportHelpers';
import ErrorNotice from './ErrorNotice';
import { explainError } from './errorExplain';
import { connectionForRun, connectionLabel, latestConnections, latestQuestionSets } from './runSelection';

const effectiveStatus = (record, live) => (record && !isEvaluationActive(record.executionStatus) ? record.executionStatus : live?.executionStatus || record?.executionStatus);

const dotTone = {
  emerald: 'bg-emerald-400',
  rose: 'bg-rose-400',
  amber: 'bg-amber-400',
  sky: 'bg-sky-400',
};

export default function LiveRunScreen({
  projectId, data, api, act, busy, runId: requestedRunId, navigateView, progressByRun,
}) {
  const [startOpen, setStartOpen] = useState(false);
  const runId = requestedRunId || data.runs[0]?.id || null;
  const report = useTrustworthinessQuery(projectId, `/runs/${runId}`, { enabled: !!runId, poll: true });
  const run = report.data;
  const live = progressByRun[runId];
  const active = run && isEvaluationActive(effectiveStatus(run, live));
  return (
    <div className="grid items-start gap-5 xl:grid-cols-[17rem_minmax(0,1fr)]">
      <aside className="min-w-0 overflow-hidden rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] xl:sticky xl:top-4">
        <div className="flex items-center justify-between gap-2 border-b border-[var(--color-border)] px-4 py-3">
          <h2 className="flex items-center gap-2 text-sm font-medium ">
            <History className="size-4 text-[var(--color-text-muted)]" aria-hidden="true" />Runs
          </h2>
          <Button size="sm" onClick={() => setStartOpen(true)}><Plus aria-hidden="true" />New run</Button>
        </div>
        {!data.runs.length && <p className="px-4 py-6 text-center text-sm text-[var(--color-text-muted)]">No runs yet.</p>}
        <ul className="max-h-[min(560px,60vh)] divide-y divide-[var(--color-border)] overflow-y-auto">
          {data.runs.map(item => {
            const progress = progressByRun[item.id];
            const status = runStatus(item, progress && { ...progress, executionStatus: effectiveStatus(item, progress) });
            const selected = runId === item.id;
            return (
              <li key={item.id}>
                <button type="button" aria-current={selected ? 'true' : undefined}
                  onClick={() => navigateView('run', { runId: item.id })}
                  className={cn('flex w-full cursor-pointer items-center gap-3 border-l-2 px-4 py-3 text-left transition-colors duration-150 outline-none focus-visible:bg-[var(--color-surface-secondary)]',
                    selected ? 'border-l-[var(--color-primary)] bg-[var(--color-surface-secondary)]' : 'border-l-transparent hover:bg-[var(--color-surface-secondary)]/60')}>
                  <span className="relative flex size-2 shrink-0">
                    {status.running && <span className="absolute inline-flex size-full rounded-md bg-[var(--color-info)] opacity-70" />}
                    <span className={cn('relative inline-flex size-2 rounded-sm', dotTone[status.tone] || 'bg-[var(--color-text-disabled)]')} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm text-[var(--color-text)]">{status.label}
                      {status.running && Number.isFinite(progress?.total) && <span className="ml-1.5 font-mono text-xs tabular-nums text-[var(--color-text-muted)]">{progress.completed ?? 0}/{progress.total}</span>}
                    </span>
                    <span className="block font-mono text-xs tabular-nums text-[var(--color-text-muted)]">{runDate(item.createdAt)}</span>
                  </span>
                  <RunScore summary={item.summary} className="font-mono text-sm tabular-nums text-[var(--color-text-secondary)]" />
                </button>
              </li>
            );
          })}
        </ul>
      </aside>

      <div className="min-w-0 space-y-5">
        {!runId && (
          <EmptyState icon={Play} title={data.runs.length ? 'Pick a run' : 'Run your first evaluation'}
            description="CovAI asks your chatbot every test question, grades the answers and shows the results here."
            action={<Button onClick={() => setStartOpen(true)}><Play aria-hidden="true" />Start evaluation</Button>} />
        )}
        {runId && report.isPending && (
          <div role="status" aria-label="Loading run report" className="space-y-4">
            <Skeleton rounded="rounded-lg" className="h-36 w-full" />
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
              {[0, 1, 2, 3].map(index => <Skeleton key={index} rounded="rounded-lg" className="h-28 w-full" />)}
            </div>
            <Skeleton rounded="rounded-lg" className="h-80 w-full" />
          </div>
        )}
        {report.error && <p role="alert" className="rounded-md border border-[var(--color-danger)]/20 bg-[var(--color-danger)]/10 px-4 py-3 text-sm text-[var(--color-danger)]">The run could not be loaded. Try again later.</p>}
        {run && (active ? (
          <RunProgress key={run.id} run={run} progress={live} api={api} act={act} busy={busy} />
        ) : (
          <RunReport key={run.id} run={run} api={api} act={act} busy={busy} navigateView={navigateView}
            actions={<RunToolbar run={run} data={data} projectId={projectId} api={api} act={act} busy={busy} navigateView={navigateView} />}
            notices={<RunNotices run={run} data={data} api={api} act={act} busy={busy} navigateView={navigateView} live={live} />} />
        ))}
      </div>

      <StartRunSheet open={startOpen} onOpenChange={setStartOpen} data={data} api={api} act={act} busy={busy} navigateView={navigateView} />
    </div>
  );
}

const serverKeyHint = "Leave empty to use this server's own test key. A key you enter is cleared after the request.";

const phaseText = { testing: 'Testing connection…', starting: 'Starting…' };
const runFailure = failure => explainError({ message: failure?.message, code: failure?.code }, { fallbackTitle: "Couldn't start the run" });

// A run on a connection that never worked only ends in errors that look like the chatbot's fault, so CovAI tests it first.
// The test may save corrected settings, so it returns the connection version to run on.
async function ensureTestedConnection({ connection, secrets, api, setPhase }) {
  if (connection.version.connectionVerified) return connection.version.id;
  setPhase('testing');
  const result = await api(`/targets/${connection.targetId}/test-connection`, 'POST', {
    ...(secrets.llmApiKey ? { llmApiKey: secrets.llmApiKey } : {}),
    ...(secrets.targetAuthToken ? { credential: secrets.targetAuthToken } : {}),
  });
  return result.targetVersionId || connection.version.id;
}

function StartRunSheet({ open, onOpenChange, data, api, act, busy, navigateView }) {
  const [selectedTargetId, setTargetId] = useState(null);
  const [selectedProfileId, setProfileId] = useState(null);
  const [llmApiKey, setLlmApiKey] = useState('');
  const [targetAuthToken, setTargetAuthToken] = useState('');
  const [phase, setPhase] = useState('');
  const [runError, setRunError] = useState(null);
  const connections = latestConnections(data.targets);
  const questionSets = latestQuestionSets(data.profiles);
  const connection = connections.find(item => item.targetId === selectedTargetId) || connections[0];
  const questions = questionSets.find(item => item.profileId === selectedProfileId) || questionSets[0];
  const managed = connection?.version.config?.executionMode === 'MANAGED_PROJECT';
  const changeOpen = next => {
    setRunError(null);
    onOpenChange(next);
  };
  const start = () => act(async () => {
    setRunError(null);
    try {
      const secrets = { llmApiKey: managed ? llmApiKey : '', targetAuthToken };
      const targetVersionId = await ensureTestedConnection({ connection, secrets, api, setPhase });
      setPhase('starting');
      const result = await api('/runs', 'POST', {
        targetVersionId,
        profileVersionId: questions.version.id,
        idempotencyKey: crypto.randomUUID(),
        ...(secrets.llmApiKey ? { llmApiKey: secrets.llmApiKey } : {}),
        ...(targetAuthToken ? { targetAuthToken } : {}),
      });
      changeOpen(false);
      navigateView('run', { runId: result.id });
    } catch (failure) {
      // Shown inside the sheet; the page behind it is covered.
      setRunError(runFailure(failure));
    } finally {
      setLlmApiKey('');
      setTargetAuthToken('');
      setPhase('');
    }
  });
  return (
    <Sheet open={open} onOpenChange={changeOpen}>
      <SheetContent className="sm:max-w-md">
        <SheetHeader>
          <SheetTitle>New evaluation run</SheetTitle>
          <SheetDescription>CovAI asks your chatbot the approved questions, using your newest connection settings.</SheetDescription>
        </SheetHeader>
        <SheetBody>
          <form id="start-run-form" className="space-y-5" onSubmit={event => {
            event.preventDefault();
            start();
          }}>
            {connection ? (
              <div className="space-y-1.5">
                {connections.length > 1 ? (
                  <Field label="Chatbot">
                    <select className={inputClass} value={connection.targetId} onChange={event => {
                      setTargetId(event.target.value);
                      setLlmApiKey('');
                      setTargetAuthToken('');
                      setRunError(null);
                    }}>
                      {connections.map(item => <option key={item.targetId} value={item.targetId}>{connectionLabel(item, connections)}</option>)}
                    </select>
                  </Field>
                ) : <SelectedItem label="Chatbot">{connection.name}</SelectedItem>}
                <p className="text-xs text-[var(--color-text-muted)]">{connection.version.connectionVerified
                  ? 'Connection tested.' : 'CovAI tests the connection first, then starts the run.'}</p>
              </div>
            ) : <p className="text-sm text-[var(--color-warning)]">Connect your chatbot first (step 1).</p>}
            {questionSets.length > 1 ? (
              <Field label="Test questions">
                <select className={inputClass} value={questions.profileId} onChange={event => {
                  setProfileId(event.target.value);
                  setRunError(null);
                }}>
                  {questionSets.map(item => (
                    <option key={item.profileId} value={item.profileId}>
                      {item.name}{questionSets.some(other => other !== item && other.name === item.name) ? ` · ${runDate(item.version.approvedAt)}` : ''}
                    </option>
                  ))}
                </select>
              </Field>
            ) : questions
              ? <SelectedItem label="Test questions">{questions.name}</SelectedItem>
              : <p className="text-sm text-[var(--color-warning)]">Approve a set of test questions first (step 3).</p>}
            {managed && (
              <SecretInput label="LLM provider API key" value={llmApiKey} onChange={setLlmApiKey}
                hint={data.serverLlmKey ? serverKeyHint : 'Held in RAM only and cleared after the request.'} />
            )}
            <details className="rounded-md border border-[var(--color-border)] px-3 py-2.5">
              <summary className="cursor-pointer text-sm text-[var(--color-text-secondary)] hover:text-[var(--color-text)]">Chatbot access token (optional)</summary>
              <div className="mt-3">
                <SecretInput label="Access token" value={targetAuthToken} onChange={setTargetAuthToken}
                  hint="Cleared after the request." />
              </div>
            </details>
            <ErrorNotice error={runError} onAction={view => {
              changeOpen(false);
              navigateView(view);
            }} />
            <Button type="submit" className="w-full" disabled={busy || !connection || !questions}>
              <Play aria-hidden="true" />{phaseText[phase] || 'Start evaluation'}
            </Button>
          </form>
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}

function SelectedItem({ label, children }) {
  return (
    <div className="space-y-1.5">
      <p className="text-sm font-medium text-[var(--color-text)]">{label}</p>
      <p className="break-words text-sm text-[var(--color-text-secondary)]">{children}</p>
    </div>
  );
}

function useRerun({ run, data, api, act, navigateView }) {
  const [llmApiKey, setLlmApiKey] = useState('');
  const [targetAuthToken, setTargetAuthToken] = useState('');
  const [phase, setPhase] = useState('');
  const [error, setError] = useState(null);
  const connection = connectionForRun(data.targets, run.targetVersionId);
  const managed = connection?.version.config?.executionMode === 'MANAGED_PROJECT';
  const rerun = (skipKnowledgeProbe, onDone) => act(async () => {
    setError(null);
    try {
      const secrets = { llmApiKey: managed ? llmApiKey : '', targetAuthToken };
      if (connection) await ensureTestedConnection({ connection, secrets, api, setPhase });
      setPhase('starting');
      const result = await api(`/runs/${run.id}/rerun`, 'POST', {
        idempotencyKey: crypto.randomUUID(),
        ...(skipKnowledgeProbe ? { skipKnowledgeProbe: true } : {}),
        ...(secrets.llmApiKey ? { llmApiKey: secrets.llmApiKey } : {}),
        ...(targetAuthToken ? { targetAuthToken } : {}),
      });
      onDone?.();
      navigateView('run', { runId: result.id });
    } catch (failure) {
      setError(runFailure(failure));
    } finally {
      setLlmApiKey('');
      setTargetAuthToken('');
      setPhase('');
    }
  });
  const credentials = (
    <div className="space-y-4">
      {managed && <SecretInput label="LLM provider API key" value={llmApiKey} onChange={setLlmApiKey}
        hint={data.serverLlmKey ? serverKeyHint : 'Re-enter it for the new run. Cleared after the request.'} />}
      <SecretInput label="Chatbot access token (optional)" value={targetAuthToken} onChange={setTargetAuthToken}
        hint="Cleared after the request." />
    </div>
  );
  return { rerun, credentials, error, progress: phaseText[phase] };
}

function RunToolbar({ run, data, projectId, api, act, busy, navigateView }) {
  const [remove, setRemove] = useState(false);
  const [rerunOpen, setRerunOpen] = useState(false);
  const { rerun, credentials, error, progress } = useRerun({ run, data, api, act, navigateView });
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="secondary" disabled={busy} onClick={() => setRerunOpen(true)}><RotateCw aria-hidden="true" />Run again</Button>
      <Hint text="Download PDF report">
        <Button variant="ghost" size="icon" aria-label="Download PDF" disabled={busy}
          onClick={() => act(() => downloadEvaluation(projectId, run.id, 'pdf'))}><FileDown aria-hidden="true" /></Button>
      </Hint>
      <Hint text="Download raw JSON">
        <Button variant="ghost" size="icon" aria-label="Download JSON" disabled={busy}
          onClick={() => act(() => downloadEvaluation(projectId, run.id, 'json'))}><FileJson aria-hidden="true" /></Button>
      </Hint>
      <Hint text="Delete run">
        <Button variant="ghost" size="icon" aria-label="Delete run" disabled={busy} className="hover:text-[var(--color-danger)]"
          onClick={() => setRemove(true)}><Trash2 aria-hidden="true" /></Button>
      </Hint>
      <Sheet open={rerunOpen} onOpenChange={setRerunOpen}>
        <SheetContent className="sm:max-w-md">
          <SheetHeader>
            <SheetTitle>Run again</SheetTitle>
            <SheetDescription>Ask the same questions again, using your newest connection settings.</SheetDescription>
          </SheetHeader>
          <SheetBody>
            {credentials}
            <ErrorNotice error={error} onAction={view => navigateView(view)} />
            <Button className="w-full" disabled={busy} onClick={() => rerun(false, () => setRerunOpen(false))}>
              <Play aria-hidden="true" />{progress || 'Start run'}
            </Button>
          </SheetBody>
        </SheetContent>
      </Sheet>
      <ConfirmDialog isOpen={remove} onClose={() => setRemove(false)} loading={busy}
        title="Delete evaluation run?" confirmText="Delete"
        message="The results, evidence and human reviews for this run will be deleted."
        onConfirm={() => act(async () => {
          await api(`/runs/${run.id}`, 'DELETE');
          setRemove(false);
          navigateView('run', { runId: null });
        })} />
    </div>
  );
}

function RunNotices({ run, data, api, act, busy, navigateView, live }) {
  const [regradeRequested, setRegradeRequested] = useState(false);
  const [proceed, setProceed] = useState(false);
  const { rerun, credentials, error, progress } = useRerun({ run, data, api, act, navigateView });
  const ungraded = run.executionStatus === 'COMPLETED' ? Number(run.errorCriteriaCount) || 0 : 0;
  const regrading = live?.phase === 'REGRADING' || (regradeRequested && live?.phase !== 'REGRADE_DONE' && live?.phase !== 'REGRADE_FAILED');
  const probe = run.summary?.knowledgeProbe || run.summary?.errorDetails;
  const probeFailed = run.errorCode === 'KNOWLEDGE_NOT_READY' || probe?.status === 'KNOWLEDGE_EMPTY_OR_UNSEEDED';
  const retriedRun = ['WORKER_INTERRUPTED', 'QUEUE_DELIVERY_TIMEOUT'].includes(run.errorCode)
    && data.runs.find(item => item.parentRunId === run.id);
  if (!probeFailed && !ungraded && !regrading && !retriedRun) return null;
  return (
    <div className="space-y-3">
      {retriedRun && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-lg border border-[var(--color-info)]/25 bg-[var(--color-info)]/5 px-4 py-3">
          <p className="min-w-[220px] flex-1 text-sm text-[var(--color-text)]">This run was started again.</p>
          <Button size="sm" variant="secondary" onClick={() => navigateView('run', { runId: retriedRun.id })}>Open the new run</Button>
        </div>
      )}
      {probeFailed && (
        <div className="space-y-3 rounded-lg border border-[var(--color-warning)]/25 bg-[var(--color-warning)]/5 p-4">
          <div className="flex items-start gap-3">
            <DatabaseZap className="mt-0.5 size-5 shrink-0 text-[var(--color-warning)]" aria-hidden="true" />
            <div className="min-w-0 space-y-1">
              <h3 className="text-sm font-medium text-[var(--color-warning)]">Your chatbot doesn't seem to know your documents</h3>
              <p className="text-sm text-[var(--color-text-muted)]">Check that it can read them before running again.</p>
            </div>
          </div>
          {(probe?.probes || []).map((item, index) => (
            <div key={item.caseKey || index} className="space-y-1 rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] p-3 text-sm">
              <p className="break-words text-[var(--color-text)]">{item.question}</p>
              <p className="whitespace-pre-wrap break-words text-[var(--color-text-muted)]">{item.answerExcerpt}</p>
            </div>
          ))}
          {proceed && credentials}
          {proceed && <ErrorNotice error={error} onAction={view => navigateView(view)} />}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={() => navigateView('connect')}>Check chatbot</Button>
            {proceed
              ? <Button size="sm" variant="secondary" disabled={busy} onClick={() => rerun(true)}>{progress || 'Confirm: run anyway'}</Button>
              : <Button size="sm" variant="ghost" disabled={busy} onClick={() => setProceed(true)}>Run anyway</Button>}
          </div>
        </div>
      )}
      {(ungraded > 0 || regrading) && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-lg border border-[var(--color-info)]/25 bg-[var(--color-info)]/5 px-4 py-3">
          <RefreshCcw className={cn('size-5 shrink-0 text-[var(--color-info)]', regrading && 'animate-spin')} aria-hidden="true" />
          <div className="min-w-[220px] flex-1">
            {regrading ? (
              <div>
                <p role="status" className="text-sm font-medium text-[var(--color-info)]">
                  Grading again…{Number.isFinite(live?.completed) && Number.isFinite(live?.total)
                    && <span className="ml-1.5 font-mono tabular-nums">{live.completed}/{live.total}</span>}
                </p>
                {live?.judgeNotice && <p className="mt-1 text-xs text-[var(--color-warning)]">{live.judgeNotice}</p>}
              </div>
            ) : (
              <>
                <p className="text-sm font-medium text-[var(--color-text)]"><span className="font-mono tabular-nums">{ungraded}</span> checks weren't graded</p>
                <p className="text-xs text-[var(--color-text-muted)]">The grading AI was busy. Grade them again from the saved answers — your chatbot isn't called again.</p>
              </>
            )}
            {live?.phase === 'REGRADE_FAILED' && <p role="alert" className="mt-1 text-xs text-[var(--color-danger)]">Grading again didn't finish. Try again later.</p>}
          </div>
          {!regrading && (
            <Button disabled={busy} onClick={() => act(async () => {
              await api(`/runs/${run.id}/regrade`, 'POST');
              setRegradeRequested(true);
            })}><RefreshCcw aria-hidden="true" />Grade again</Button>
          )}
        </div>
      )}
    </div>
  );
}

function RunScore({ summary, className, outOf100 = false }) {
  const { value, hidden, partial, scored, applicable } = representativeScore(summary);
  return (
    <span className={className} title={hidden ? `Only ${scored} of ${applicable} checks graded` : undefined}>
      {hidden ? '—' : outOf100 ? `${numberText(value)}/100` : numberText(value, 0)}
      {!hidden && partial && <span className="text-[var(--color-text-muted)]"> partial</span>}
    </span>
  );
}

