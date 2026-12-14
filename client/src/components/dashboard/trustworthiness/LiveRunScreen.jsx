import { useState } from 'react';
import { DatabaseZap, FileDown, FileJson, History, Play, Plus, RefreshCcw, RotateCw, ShieldAlert, Timer, Trash2 } from 'lucide-react';
import { Button } from '../../ui/button';
import { Hint } from '../../ui/tooltip';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '../../ui/sheet';
import { Skeleton } from '../../common/Skeleton';
import ConfirmDialog from '../../common/ConfirmDialog';
import { cn } from '../../../lib/utils';
import { isEvaluationActive, useTrustworthinessQuery } from '../../../hooks/useTrustworthinessQuery';
import { downloadEvaluation } from '../../../services/trustworthiness.service';
import { EmptyState, Field, LiveDot, SecretInput } from './ui';
import { inputClass, numberText } from './evaluationTheme';
import RunProgress from './RunProgress';
import RunReport from './RunReport';
import { rateLimitDetails, representativeScore, runDate, runStatus } from './reportHelpers';
import ErrorNotice from './ErrorNotice';
import { explainError } from './errorExplain';
import { connectionForRun, connectionLabel, latestConnections, latestQuestionSets } from './runSelection';

const effectiveStatus = (record, live) => (record && !isEvaluationActive(record.executionStatus) ? record.executionStatus : live?.executionStatus || record?.executionStatus);

const RUN_PACING_OPTIONS = [
  { key: 'default', label: 'Use test set pacing', hint: 'Uses the pause & concurrency configured on your test set.' },
  { key: 'safe', label: 'Safe anti-spam · 3s pause (1-by-1)', delayMs: 3000, maxConcurrency: 1, hint: 'Sends one question every 3 seconds to avoid rate limiters.' },
  { key: 'slow', label: 'Strict anti-spam · 5s pause (1-by-1)', delayMs: 5000, maxConcurrency: 1, hint: 'Best for strict 10–12 RPM free-tier or anti-spam limits.' },
  { key: 'custom', label: 'Custom pacing…', hint: 'Specify custom pause (ms) and concurrency for this run.' },
];

export default function LiveRunScreen({
  projectId, data, api, act, busy, runId: requestedRunId, navigateView, progressByRun,
  sessionSecrets, setSessionSecret, clearSessionSecrets,
}) {
  const [startOpen, setStartOpen] = useState(false);
  const runId = requestedRunId || data.runs[0]?.id || null;
  const report = useTrustworthinessQuery(projectId, `/runs/${runId}`, { enabled: !!runId, poll: true });
  const run = report.data;
  const live = progressByRun[runId];
  const active = run && isEvaluationActive(effectiveStatus(run, live));
  const secretProps = { sessionSecrets, setSessionSecret, clearSessionSecrets };
  return (
    <div className="grid items-start gap-5 xl:grid-cols-[17rem_minmax(0,1fr)]">
      <aside className="min-w-0 overflow-hidden rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] xl:sticky xl:top-4">
        <div className="flex items-center justify-between gap-2 border-b border-[var(--color-border)] px-4 py-3">
          <h2 className="flex items-center gap-2 text-sm font-medium">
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
                  <LiveDot tone={status.tone || 'muted'} pulse={Boolean(status.running)} />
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
          <RunReport key={run.id} run={run} runs={data.runs} api={api} act={act} busy={busy} navigateView={navigateView}
            actions={<RunToolbar run={run} data={data} projectId={projectId} api={api} act={act} busy={busy} navigateView={navigateView} {...secretProps} />}
            notices={<RunNotices run={run} data={data} api={api} act={act} busy={busy} navigateView={navigateView} live={live} {...secretProps} />} />
        ))}
      </div>

      <StartRunSheet open={startOpen} onOpenChange={setStartOpen} data={data} api={api} act={act} busy={busy} navigateView={navigateView} {...secretProps} />
    </div>
  );
}

const ramKeyHint = "Held in this tab's RAM for convenience and cleared when you close the tab.";

const phaseText = { testing: 'Testing connection…', starting: 'Starting…' };
const runFailure = failure => explainError({ message: failure?.message, code: failure?.code }, { fallbackTitle: "Couldn't start the run" });

// A run on an explicitly unverified connection (`connectionVerified === false`) tests the connection first.
async function ensureTestedConnection({ connection, secrets, api, setPhase }) {
  if (connection.version.connectionVerified !== false) return connection.version.id;
  setPhase('testing');
  const result = await api(`/targets/${connection.targetId}/test-connection`, 'POST', {
    ...(secrets.llmApiKey ? { llmApiKey: secrets.llmApiKey } : {}),
    ...(secrets.targetAuthToken ? { credential: secrets.targetAuthToken } : {}),
  });
  return result.targetVersionId || connection.version.id;
}

function PacingPicker({ mode, setMode, customDelay, setCustomDelay, customConcurrency, setCustomConcurrency }) {
  const activeOption = RUN_PACING_OPTIONS.find(item => item.key === mode) || RUN_PACING_OPTIONS[0];
  return (
    <div className="space-y-3 rounded-md border border-[var(--color-border)] bg-[var(--color-surface-secondary)]/30 p-3.5">
      <Field label="Request pacing (anti-spam protection)" hint={activeOption.hint}>
        <select className={inputClass} value={mode} onChange={event => setMode(event.target.value)}>
          {RUN_PACING_OPTIONS.map(option => (
            <option key={option.key} value={option.key}>{option.label}</option>
          ))}
        </select>
      </Field>
      {mode === 'custom' && (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Pause (ms)">
            <input className={`${inputClass} font-mono tabular-nums`} type="number" min={0} max={30000} step={250}
              value={customDelay}
              onChange={event => setCustomDelay(Math.max(0, Number(event.target.value) || 0))} />
          </Field>
          <Field label="Concurrency">
            <select className={inputClass} value={customConcurrency}
              onChange={event => setCustomConcurrency(Number(event.target.value))}>
              <option value={1}>1-by-1 (Sequential)</option>
              <option value={2}>2× (Balanced)</option>
              <option value={4}>4× (Parallel)</option>
            </select>
          </Field>
        </div>
      )}
    </div>
  );
}

function resolvePacingOverrides(mode, customDelay, customConcurrency) {
  if (mode === 'default') return {};
  if (mode === 'custom') {
    return {
      delayMs: Math.min(30000, Math.max(0, Math.round(Number(customDelay) || 0))),
      maxConcurrency: Math.min(8, Math.max(1, Math.round(Number(customConcurrency) || 1))),
    };
  }
  const preset = RUN_PACING_OPTIONS.find(item => item.key === mode);
  return preset ? { delayMs: preset.delayMs, maxConcurrency: preset.maxConcurrency } : {};
}

function StartRunSheet({
  open, onOpenChange, data, api, act, busy, navigateView,
  sessionSecrets, setSessionSecret, clearSessionSecrets,
}) {
  const [selectedTargetId, setTargetId] = useState(null);
  const [selectedProfileId, setProfileId] = useState(null);
  const [localLlmKey, setLocalLlmKey] = useState('');
  const [localAuthToken, setLocalAuthToken] = useState('');
  const llmApiKey = sessionSecrets ? sessionSecrets.llmApiKey : localLlmKey;
  const targetAuthToken = sessionSecrets ? sessionSecrets.targetAuthToken : localAuthToken;
  const setLlmApiKey = val => (setSessionSecret ? setSessionSecret('llmApiKey', val) : setLocalLlmKey(val));
  const setTargetAuthToken = val => (setSessionSecret ? setSessionSecret('targetAuthToken', val) : setLocalAuthToken(val));

  const [pacingMode, setPacingMode] = useState('default');
  const [customDelay, setCustomDelay] = useState(3000);
  const [customConcurrency, setCustomConcurrency] = useState(1);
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
      const pacingOverrides = resolvePacingOverrides(pacingMode, customDelay, customConcurrency);
      setPhase('starting');
      const result = await api('/runs', 'POST', {
        targetVersionId,
        profileVersionId: questions.version.id,
        idempotencyKey: crypto.randomUUID(),
        ...(secrets.llmApiKey ? { llmApiKey: secrets.llmApiKey } : {}),
        ...(targetAuthToken ? { targetAuthToken } : {}),
        ...pacingOverrides,
      });
      changeOpen(false);
      navigateView('run', { runId: result.id });
      return result;
    } catch (failure) {
      setRunError(runFailure(failure));
      return null;
    } finally {
      if (!sessionSecrets) {
        setLocalLlmKey('');
        setLocalAuthToken('');
      }
      setPhase('');
    }
  }, 'Evaluation queued.');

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
                      setRunError(null);
                    }}>
                      {connections.map(item => <option key={item.targetId} value={item.targetId}>{connectionLabel(item, connections)}</option>)}
                    </select>
                  </Field>
                ) : <SelectedItem label="Chatbot">{connection.name}</SelectedItem>}
                <p className="text-xs text-[var(--color-text-muted)]">{connection.version.connectionVerified !== false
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
              <SecretInput
                label="LLM provider API key"
                value={llmApiKey}
                onChange={setLlmApiKey}
                sessionStored={Boolean(sessionSecrets)}
                onClearSession={clearSessionSecrets}
                hint={ramKeyHint}
              />
            )}
            <PacingPicker
              mode={pacingMode}
              setMode={setPacingMode}
              customDelay={customDelay}
              setCustomDelay={setCustomDelay}
              customConcurrency={customConcurrency}
              setCustomConcurrency={setCustomConcurrency}
            />
            <details className="rounded-md border border-[var(--color-border)] px-3 py-2.5">
              <summary className="cursor-pointer text-sm text-[var(--color-text-secondary)] hover:text-[var(--color-text)]">Chatbot access token (optional)</summary>
              <div className="mt-3">
                <SecretInput
                  label="Access token"
                  value={targetAuthToken}
                  onChange={setTargetAuthToken}
                  sessionStored={Boolean(sessionSecrets)}
                  onClearSession={clearSessionSecrets}
                  hint="Held in RAM only."
                />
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

function useRerun({ run, data, api, act, navigateView, sessionSecrets, setSessionSecret, clearSessionSecrets }) {
  const [localLlmKey, setLocalLlmKey] = useState('');
  const [localAuthToken, setLocalAuthToken] = useState('');
  const llmApiKey = sessionSecrets ? sessionSecrets.llmApiKey : localLlmKey;
  const targetAuthToken = sessionSecrets ? sessionSecrets.targetAuthToken : localAuthToken;
  const setLlmApiKey = val => (setSessionSecret ? setSessionSecret('llmApiKey', val) : setLocalLlmKey(val));
  const setTargetAuthToken = val => (setSessionSecret ? setSessionSecret('targetAuthToken', val) : setLocalAuthToken(val));

  const [pacingMode, setPacingMode] = useState('default');
  const [customDelay, setCustomDelay] = useState(3000);
  const [customConcurrency, setCustomConcurrency] = useState(1);
  const [phase, setPhase] = useState('');
  const [error, setError] = useState(null);
  const connection = connectionForRun(data.targets, run.targetVersionId);
  const managed = connection?.version.config?.executionMode === 'MANAGED_PROJECT';
  const needsManualLlmKey = Boolean(managed && !data.serverLlmKey && !llmApiKey);

  const rerun = ({ skipKnowledgeProbe = false, explicitPacing = null, persistPacing = false } = {}, onDone) => act(async () => {
    setError(null);
    try {
      const secrets = { llmApiKey: managed ? llmApiKey : '', targetAuthToken };
      if (connection) await ensureTestedConnection({ connection, secrets, api, setPhase });
      const pacingOverrides = explicitPacing || resolvePacingOverrides(pacingMode, customDelay, customConcurrency);
      if (persistPacing && pacingOverrides.delayMs !== undefined && run.profileVersionId) {
        await api(`/profile-versions/${run.profileVersionId}/pacing`, 'PATCH', {
          delayMs: pacingOverrides.delayMs,
          ...(pacingOverrides.maxConcurrency !== undefined ? { maxConcurrency: pacingOverrides.maxConcurrency } : {}),
        }).catch(() => {});
      }
      setPhase('starting');
      const result = await api(`/runs/${run.id}/rerun`, 'POST', {
        idempotencyKey: crypto.randomUUID(),
        ...(skipKnowledgeProbe ? { skipKnowledgeProbe: true } : {}),
        ...(secrets.llmApiKey ? { llmApiKey: secrets.llmApiKey } : {}),
        ...(targetAuthToken ? { targetAuthToken } : {}),
        ...pacingOverrides,
      });
      onDone?.();
      navigateView('run', { runId: result.id });
      return result;
    } catch (failure) {
      setError(runFailure(failure));
      return null;
    } finally {
      if (!sessionSecrets) {
        setLocalLlmKey('');
        setLocalAuthToken('');
      }
      setPhase('');
    }
  });
  const credentials = (
    <div className="space-y-4">
      {managed && (
        <SecretInput
          label="LLM provider API key"
          value={llmApiKey}
          onChange={setLlmApiKey}
          sessionStored={Boolean(sessionSecrets)}
          onClearSession={clearSessionSecrets}
          hint={ramKeyHint}
        />
      )}
      <SecretInput
        label="Chatbot access token (optional)"
        value={targetAuthToken}
        onChange={setTargetAuthToken}
        sessionStored={Boolean(sessionSecrets)}
        onClearSession={clearSessionSecrets}
        hint="Held in RAM only."
      />
    </div>
  );
  const pacingPicker = (
    <PacingPicker
      mode={pacingMode}
      setMode={setPacingMode}
      customDelay={customDelay}
      setCustomDelay={setCustomDelay}
      customConcurrency={customConcurrency}
      setCustomConcurrency={setCustomConcurrency}
    />
  );
  return { rerun, credentials, pacingPicker, needsManualLlmKey, error, progress: phaseText[phase] };
}

function RunToolbar({ run, data, projectId, api, act, busy, navigateView, sessionSecrets, setSessionSecret, clearSessionSecrets }) {
  const [remove, setRemove] = useState(false);
  const [rerunOpen, setRerunOpen] = useState(false);
  const { rerun, credentials, pacingPicker, error, progress } = useRerun({
    run, data, api, act, navigateView, sessionSecrets, setSessionSecret, clearSessionSecrets,
  });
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
            <div className="space-y-4">
              {credentials}
              {pacingPicker}
              <ErrorNotice error={error} onAction={view => navigateView(view)} />
              <Button className="w-full" disabled={busy} onClick={() => rerun({}, () => setRerunOpen(false))}>
                <Play aria-hidden="true" />{progress || 'Start run'}
              </Button>
            </div>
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

function RunNotices({ run, data, api, act, busy, navigateView, live, sessionSecrets, setSessionSecret, clearSessionSecrets }) {
  const [regradeRequested, setRegradeRequested] = useState(false);
  const [proceed, setProceed] = useState(false);
  const [slowPromptOpen, setSlowPromptOpen] = useState(false);
  const { rerun, credentials, needsManualLlmKey, error, progress } = useRerun({
    run, data, api, act, navigateView, sessionSecrets, setSessionSecret, clearSessionSecrets,
  });
  const ungraded = run.executionStatus === 'COMPLETED' ? Number(run.errorCriteriaCount) || 0 : 0;
  const regrading = live?.phase === 'REGRADING' || (regradeRequested && live?.phase !== 'REGRADE_DONE' && live?.phase !== 'REGRADE_FAILED');
  const probe = run.summary?.knowledgeProbe || run.summary?.errorDetails;
  const probeFailed = run.errorCode === 'KNOWLEDGE_NOT_READY' || probe?.status === 'KNOWLEDGE_EMPTY_OR_UNSEEDED';
  const retriedRun = ['WORKER_INTERRUPTED', 'QUEUE_DELIVERY_TIMEOUT'].includes(run.errorCode)
    && data.runs.find(item => item.parentRunId === run.id);
  const rlInfo = rateLimitDetails(run);
  const showRateLimitRecovery = rlInfo.limited && !probeFailed;
  const recommendedSec = Math.round(rlInfo.recommendedDelayMs / 1000);

  if (!probeFailed && !ungraded && !regrading && !retriedRun && !showRateLimitRecovery) return null;
  return (
    <div className="space-y-3">
      {retriedRun && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-lg border border-[var(--color-info)]/25 bg-[var(--color-info)]/5 px-4 py-3">
          <p className="min-w-[220px] flex-1 text-sm text-[var(--color-text)]">This run was started again.</p>
          <Button size="sm" variant="secondary" onClick={() => navigateView('run', { runId: retriedRun.id })}>Open the new run</Button>
        </div>
      )}
      {showRateLimitRecovery && (
        <div className="space-y-3 rounded-lg border border-[var(--color-warning)]/25 bg-[var(--color-warning)]/5 p-4">
          <div className="flex items-start gap-3">
            <ShieldAlert className="mt-0.5 size-5 shrink-0 text-[var(--color-warning)]" aria-hidden="true" />
            <div className="min-w-0 flex-1 space-y-1">
              <h3 className="text-sm font-medium text-[var(--color-warning)]">
                {rlInfo.source === 'CHATBOT_ANTISPAM'
                  ? 'Your chatbot blocked rapid requests (anti-spam / rate limit)'
                  : 'Request rate limit interrupted some questions'}
              </h3>
              <p className="text-sm text-[var(--color-text-secondary)]">
                {rlInfo.source === 'CHATBOT_ANTISPAM'
                  ? `Your chatbot throttles back-to-back messages. Run again in 1-by-1 sequential mode with a ${recommendedSec}s pause — no need to recreate your test set.`
                  : `The AI provider rate-limited rapid requests. Slowing down to 1 question every ${recommendedSec}s avoids 429 drops.`}
              </p>
            </div>
          </div>
          {slowPromptOpen && credentials}
          {slowPromptOpen && <ErrorNotice error={error} onAction={view => navigateView(view)} />}
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" disabled={busy} onClick={() => {
              if (needsManualLlmKey && !slowPromptOpen) {
                setSlowPromptOpen(true);
                return;
              }
              rerun({
                explicitPacing: { delayMs: rlInfo.recommendedDelayMs, maxConcurrency: 1 },
                persistPacing: true,
              });
            }}>
              <Timer aria-hidden="true" />
              {progress || `Run again slower (${recommendedSec}s pause, 1-by-1)`}
            </Button>
            <Button size="sm" variant="ghost" disabled={busy}
              onClick={() => navigateView('questions', { profileVersionId: run.profileVersionId })}>
              Open pacing settings
            </Button>
          </div>
        </div>
      )}
      {probeFailed && (
        <div className="space-y-3 rounded-lg border border-[var(--color-warning)]/25 bg-[var(--color-warning)]/5 p-4">
          <div className="flex items-start gap-3">
            <DatabaseZap className="mt-0.5 size-5 shrink-0 text-[var(--color-warning)]" aria-hidden="true" />
            <div className="min-w-0 space-y-1">
              <h3 className="text-sm font-medium text-[var(--color-warning)]">Your chatbot doesn&apos;t seem to know your documents</h3>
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
              ? <Button size="sm" variant="secondary" disabled={busy} onClick={() => rerun({ skipKnowledgeProbe: true })}>{progress || 'Confirm: run anyway'}</Button>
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
                <p className="text-sm font-medium text-[var(--color-text)]"><span className="font-mono tabular-nums">{ungraded}</span> checks weren&apos;t graded</p>
                <p className="text-xs text-[var(--color-text-muted)]">The grading AI was busy. Grade them again from the saved answers — your chatbot isn&apos;t called again.</p>
              </>
            )}
            {live?.phase === 'REGRADE_FAILED' && <p role="alert" className="mt-1 text-xs text-[var(--color-danger)]">Grading again didn&apos;t finish. Try again later.</p>}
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

