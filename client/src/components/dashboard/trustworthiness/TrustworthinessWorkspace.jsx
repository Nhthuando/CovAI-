import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { Button } from '../../ui/button';
import { Skeleton } from '../../common/Skeleton';
import { useTrustworthinessQuery, evaluationKey } from '../../../hooks/useTrustworthinessQuery';
import { useEvaluationSocket } from '../../../hooks/useEvaluationSocket';
import { useAuth } from '../../../hooks/useAuth';
import { evaluationRequest } from '../../../services/trustworthiness.service';
import DesignAuditScreen from './DesignAuditScreen';
import HomeScreen from './HomeScreen';
import TargetSetup from './TargetSetup';
import KnowledgeSources from './KnowledgeSources';
import BenchmarkEditor from './BenchmarkEditor';
import { ArrowLeft, ArrowRight, Check, Code2, House, KeyRound, Power, ScanSearch } from 'lucide-react';
import { Button as UiButton } from '../../ui/button';
import { TooltipProvider } from '../../ui/tooltip';
import { getStepStatus, nextStep } from './evaluationSteps';
import LiveRunScreen from './LiveRunScreen';
import CalibrationScreen from './CalibrationScreen';
import { LiveDot } from './ui';
import { buttonClass } from './evaluationTheme';

const tabIcons = { home: House, review: ScanSearch, audit: Code2 };

const tabs = [
  ['home', 'Home'],
  ['connect', '1 Connect chatbot'],
  ['documents', '2 Business documents'],
  ['questions', '3 Test questions'],
  ['run', '4 Run and report'],
  ['review', 'Check the grading AI'],
  ['audit', 'Code review'],
];
const legacyViews = { setup: 'connect', calibration: 'review', targets: 'connect', profiles: 'questions', runs: 'run' };
const stepViews = {
  connect: { number: 1, title: 'Connect your chatbot', description: 'Tell CovAI how to start or reach your chatbot.', previous: 'home', next: 'documents', Screen: TargetSetup },
  documents: { number: 2, title: 'Add business documents', description: 'Add the policies and facts your chatbot should know. Test questions are written from these.', previous: 'connect', next: 'questions', Screen: KnowledgeSources },
  questions: { number: 3, title: 'Review test questions', description: 'AI writes test questions from your documents. Check them, then approve.', previous: 'documents', next: 'run', Screen: BenchmarkEditor },
};

export default function TrustworthinessWorkspace({ projectId }) {
  const location = useLocation();
  const navigate = useNavigate();
  const cache = useQueryClient();
  const { userId } = useAuth();
  const params = new URLSearchParams(location.search);
  const requestedView = legacyViews[params.get('view')] || params.get('view');
  const view = tabs.some(([key]) => key === requestedView) ? requestedView : 'home';
  const capabilities = useTrustworthinessQuery(projectId, '/capabilities');
  const [toggleOverride, setToggleOverride] = useState(null);
  const projectEnabled =
    toggleOverride && toggleOverride.projectId === projectId
      ? toggleOverride.enabled
      : capabilities.data?.projectEnabled !== false;
  const workspace = useTrustworthinessQuery(projectId, '', {
    enabled: capabilities.data?.enabled === true && projectEnabled,
    poll: true,
  });
  const { refetch: refetchWorkspace } = workspace;
  const workspaceEnabled = capabilities.data?.enabled === true && projectEnabled;
  useEffect(() => {
    if (view === 'connect' && workspaceEnabled) refetchWorkspace();
  }, [view, workspaceEnabled, refetchWorkspace]);
  const { connected, progressByRun, prepareByVersion } = useEvaluationSocket({
    projectId: capabilities.data?.enabled && projectEnabled ? projectId : null,
    userId,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  // Ephemeral in-memory secrets scoped strictly to the open tab & projectId (never persisted to storage/DB).
  const [sessionSecretsByProject, setSessionSecretsByProject] = useState({});
  useEffect(() => () => setSessionSecretsByProject({}), []);
  const sessionSecrets = (projectId && sessionSecretsByProject[projectId]) || { llmApiKey: '', targetAuthToken: '' };
  const setSessionSecret = (field, value) => {
    if (!projectId) return;
    setSessionSecretsByProject(previous => ({
      ...previous,
      [projectId]: {
        ...(previous[projectId] || { llmApiKey: '', targetAuthToken: '' }),
        [field]: value,
      },
    }));
  };
  const clearSessionSecrets = () => {
    if (!projectId) return;
    setSessionSecretsByProject(previous => {
      if (!previous[projectId]) return previous;
      const copy = { ...previous };
      delete copy[projectId];
      return copy;
    });
  };
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(''), 6000);
    return () => clearTimeout(timer);
  }, [notice]);
  const workspaceRef = useRef(null);
  useEffect(() => {
    let ancestor = workspaceRef.current?.parentElement;
    while (ancestor) {
      if (['auto', 'scroll'].includes(getComputedStyle(ancestor).overflowY)
        && ancestor.scrollHeight > ancestor.clientHeight) {
        ancestor.scrollTop = 0;
        return;
      }
      ancestor = ancestor.parentElement;
    }
    window.scrollTo(0, 0);
  }, [view]);
  function navigateView(next, extras = {}) {
    const query = new URLSearchParams(location.search);
    query.set('tab', 'trustworthiness');
    query.set('view', legacyViews[next] || next);
    for (const [key, value] of Object.entries(extras)) {
      if (value) query.set(key, value);
      else query.delete(key);
    }
    navigate(`${location.pathname}?${query}`);
  }
  async function act(action, success = '') {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await action();
      await cache.invalidateQueries({ queryKey: evaluationKey(userId, projectId) });
      if (result !== null && success) setNotice(success);
      return result;
    } catch (failure) {
      setError(failure.message || 'Could not complete the evaluation request.');
      return null;
    } finally {
      setBusy(false);
    }
  }
  const api = (suffix, method = 'GET', body) => evaluationRequest(projectId, suffix, { method, body });
  async function handleToggleEvaluation(nextEnabled) {
    if (!nextEnabled) clearSessionSecrets();
    setToggleOverride({ projectId, enabled: nextEnabled });
    try {
      await act(
        () => api('/settings/toggle', 'PATCH', { enabled: nextEnabled }),
        nextEnabled ? 'Chatbot evaluation turned ON.' : 'Chatbot evaluation turned OFF.',
      );
    } finally {
      setToggleOverride(null);
    }
  }
  if (!projectId) {
    return <p className="p-5 text-[var(--color-text-secondary)]">Select a project to evaluate its chatbot.</p>;
  }
  if (capabilities.isPending) {
    return (
      <div role="status" aria-label="Loading evaluation configuration" className="space-y-4 p-5">
        <Skeleton rounded="rounded-md" className="h-8 w-64" />
        <Skeleton rounded="rounded-lg" className="h-40 w-full" />
      </div>
    );
  }
  if (capabilities.error) {
    return (
      <div role="alert" className="space-y-3 p-5 text-[var(--color-danger)]">
        <p>{capabilities.error.status === 403
          ? 'Only the project owner can evaluate the chatbot.' : capabilities.error.message}</p>
        <Button className={buttonClass} variant="secondary" onClick={() => capabilities.refetch()}>
          Retry
        </Button>
      </div>
    );
  }
  const data = workspace.data;
  const common = {
    projectId,
    data,
    api,
    act,
    busy,
    navigateView,
    sessionSecrets,
    setSessionSecret,
    clearSessionSecrets,
  };
  const status = getStepStatus(data);
  const next = nextStep(status);
  const step = stepViews[view];
  const StepScreen = step?.Screen;
  const activeProfiles = (data?.profiles || []).filter(profile => !profile.archivedAt);
  const hasPendingDraftBehindApproved = activeProfiles.some(profile => {
    const versions = profile.versions || [];
    return versions.some(v => v.status === 'DRAFT') && versions.some(v => v.status === 'APPROVED');
  });
  const hasSessionKey = Boolean(sessionSecrets.llmApiKey || sessionSecrets.targetAuthToken);
  const renderOnOffSwitch = () => {
    const canToggle = Boolean(capabilities.data?.canRun) && !busy;
    return (
      <button
        type="button"
        id="chatbot-evaluation-toggle"
        data-guide="eval-toggle"
        role="switch"
        aria-checked={projectEnabled}
        aria-label={projectEnabled ? 'Turn Chatbot Evaluation off' : 'Turn Chatbot Evaluation on'}
        disabled={!canToggle}
        onClick={() => handleToggleEvaluation(!projectEnabled)}
        title={
          !capabilities.data?.canRun
            ? 'Only project owners or editors can turn Chatbot Evaluation ON/OFF'
            : projectEnabled
              ? 'Chatbot Evaluation is ON — click to turn OFF'
              : 'Chatbot Evaluation is OFF — click to turn ON'
        }
        className={`inline-flex h-8 items-center gap-2.5 rounded-md px-2 text-sm text-[var(--color-text-secondary)] transition-colors duration-150 outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-focus)]/50 ${canToggle ? 'cursor-pointer hover:bg-[var(--color-surface-secondary)]' : 'cursor-not-allowed opacity-60'}`}
      >
        <span>Chatbot Evaluation</span>
        <span aria-hidden="true" className={`relative inline-flex h-5 w-9 items-center rounded-md border transition-colors duration-150 ${projectEnabled ? 'border-transparent bg-[var(--color-primary)]' : 'border-[var(--color-border)] bg-[var(--color-surface-muted)]'}`}>
          <span className={`size-3.5 rounded-sm transition-transform duration-150 ${projectEnabled ? 'translate-x-[18px] bg-[var(--color-primary-foreground)]' : 'translate-x-[2px] bg-[var(--color-text-muted)]'}`} />
        </span>
        <span className="w-6 text-left text-xs text-[var(--color-text-muted)]">{projectEnabled ? 'On' : 'Off'}</span>
      </button>
    );
  };
  return (
    <TooltipProvider delayDuration={200}>
    <section ref={workspaceRef} data-guide="eval-workspace" aria-label="Project chatbot evaluation"
      className="mx-auto w-full max-w-[1400px] space-y-6 bg-[var(--color-bg)] px-4 py-6 text-[var(--color-text)] sm:px-8 sm:py-8">
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex min-w-0 items-center gap-3">
          <div className="min-w-0">
            <h1 className="text-xl font-medium">Chatbot evaluation</h1>
            <p className="text-sm text-[var(--color-text-muted)]">Test how well your chatbot answers questions about your business.</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {projectEnabled && hasSessionKey && (
            <button type="button" onClick={clearSessionSecrets}
              title="Ephemeral key is held in this tab's RAM for convenience and never saved. Click to clear."
              className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-2.5 text-xs text-[var(--color-text-secondary)] transition-colors duration-150 hover:border-[var(--color-border-strong)] hover:text-[var(--color-text)]">
              <KeyRound className="size-3.5 text-[var(--color-success)]" aria-hidden="true" />
              <span>Key in RAM</span>
              <span className="text-[var(--color-text-muted)]">· Clear</span>
            </button>
          )}
          {projectEnabled && !connected && (
            <span role="status" className="inline-flex items-center gap-2 text-xs text-[var(--color-warning)]">
              <LiveDot tone="amber" pulse />Reconnecting…
            </span>
          )}
          {renderOnOffSwitch()}
        </div>
      </header>
      {error && <p role="alert" className="rounded-md border border-[var(--color-danger)]/25 bg-[var(--color-danger)]/5 px-4 py-3 text-sm text-[var(--color-danger)]">{error}</p>}
      {notice && <p role="status" className="rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-4 py-3 text-sm text-[var(--color-text-secondary)]">{notice}</p>}
      {!projectEnabled ? (
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-6 space-y-3">
          <div className="flex items-center gap-2.5">
            <Power size={16} className="text-[var(--color-text-muted)]" aria-hidden="true" />
            <h2 className="text-sm font-medium text-[var(--color-text)]">Chatbot evaluation is OFF</h2>
          </div>
          <p className="max-w-xl text-sm text-[var(--color-text-muted)]">
            Chatbot evaluation is currently turned off for this project. Saved targets, business documents, test questions, and previous evaluation reports remain preserved.
          </p>
          {capabilities.data?.canRun && (
            <Button
              className={buttonClass}
              variant="primary"
              disabled={busy}
              onClick={() => handleToggleEvaluation(true)}
            >
              Turn ON Chatbot Evaluation
            </Button>
          )}
        </div>
      ) : (
        <>
      <nav role="tablist" data-guide="eval-tabs" aria-label="Evaluation workflow"
        className="-mx-1 flex gap-1 overflow-x-auto border-b border-[var(--color-border)] px-1"
        onKeyDown={event => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault();
          const index = tabs.findIndex(([key]) => key === view);
          let nextIndex;
          if (event.key === 'Home') nextIndex = 0;
          else if (event.key === 'End') nextIndex = tabs.length - 1;
          else nextIndex = (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
          event.currentTarget.querySelectorAll('[role="tab"]')[nextIndex]?.focus();
          navigateView(tabs[nextIndex][0]);
        }}>
        {tabs.map(([key, label]) => {
          const active = view === key;
          const step = status[key];
          const TabIcon = tabIcons[key];
          return (
            <button key={key} type="button" id={`evaluation-tab-${key}`} role="tab" aria-selected={active}
              aria-controls={`evaluation-panel-${key}`} tabIndex={active ? 0 : -1}
              className={`relative -mb-px inline-flex h-10 shrink-0 cursor-pointer items-center gap-2 whitespace-nowrap border-b-2 px-3 text-sm transition-colors duration-150 outline-none focus-visible:bg-[var(--color-surface-secondary)] ${key === 'review' ? 'ml-auto' : ''} ${active
                ? 'border-[var(--color-primary)] font-medium text-[var(--color-text)]'
                : 'border-transparent text-[var(--color-text-muted)] hover:text-[var(--color-text)]'}`}
              onClick={() => navigateView(key)}>
              {step ? (
                step.done
                  ? <Check className="size-3.5 text-[var(--color-success)]" aria-label="Done" />
                  : <span className={`w-3.5 text-center font-mono text-xs tabular-nums ${active || next === key ? 'text-[var(--color-primary)]' : 'text-[var(--color-text-muted)]'}`}>{label[0]}</span>
              ) : TabIcon && <TabIcon className="size-4" aria-hidden="true" />}
              <span>{step ? label.slice(2) : label}</span>
            </button>
          );
        })}
      </nav>
      {workspace.isPending && (
        <div role="status" aria-label="Loading evaluation workspace">
          <Skeleton rounded="rounded-lg" className="h-48 w-full" />
        </div>
      )}
      {workspace.error && (
        <div role="alert" className="space-y-3 rounded-md border border-[var(--color-danger)]/25 bg-[var(--color-danger)]/5 px-4 py-3 text-[var(--color-danger)]">
          <p>{workspace.error.message}</p>
          <Button className={buttonClass} variant="secondary" onClick={() => workspace.refetch()}>
            Retry
          </Button>
        </div>
      )}
      {data && (
        <div id={`evaluation-panel-${view}`} role="tabpanel" aria-labelledby={`evaluation-tab-${view}`}>
          {view === 'audit' && <DesignAuditScreen key={projectId} {...common} workspace={data} />}
          {view === 'home' && <HomeScreen {...common} capabilities={capabilities.data} />}
          {step && (
            <div className="space-y-6">
              <header className="space-y-1">
                <p className="text-xs text-[var(--color-text-muted)]">Step <span className="font-mono tabular-nums">{step.number}</span> of <span className="font-mono tabular-nums">4</span></p>
                <h2 className="text-lg font-medium">{step.title}</h2>
                <p className="text-sm text-[var(--color-text-muted)]">{step.description}</p>
              </header>
              <StepScreen key={`${projectId}-${view}`} {...common} capabilities={capabilities.data}
                selectedVersion={params.get('profileVersionId')} external={params.get('mode') === 'external'}
                prepareByVersion={prepareByVersion} actionEnabled={capabilities.data.actionEnabled} />
              <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--color-border)] pt-5">
                <UiButton variant="ghost" onClick={() => navigateView(step.previous)}><ArrowLeft aria-hidden="true" />Back</UiButton>
                <div className="flex flex-wrap items-center gap-3">
                  {view === 'questions' && hasPendingDraftBehindApproved ? (
                    <p className="text-xs text-[var(--color-warning)]">
                      Unapproved draft — approve it above so runs use your latest changes.
                    </p>
                  ) : !status[view].done && (
                    <p className="text-sm text-[var(--color-text-muted)]">You can come back to this later.</p>
                  )}
                  <UiButton onClick={() => navigateView(step.next)}>Continue<ArrowRight aria-hidden="true" /></UiButton>
                </div>
              </footer>
            </div>
          )}
          {view === 'run' && (
            <LiveRunScreen key={projectId} {...common} runId={params.get('runId')}
              progressByRun={progressByRun} />
          )}
          {view === 'review' && <CalibrationScreen key={projectId} {...common} />}
        </div>
      )}
        </>
      )}
    </section>
    </TooltipProvider>
  );
}
