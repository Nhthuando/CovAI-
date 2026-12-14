import { useState } from 'react';
import { ArrowDownRight, ArrowRight, ArrowUpRight, ChevronDown, ChevronUp, GitCompareArrows } from 'lucide-react';
import { ScoreBar } from './ui';
import { Button } from '../../ui/button';
import { Badge } from '../../ui/badge';
import { Hint } from '../../ui/tooltip';
import { cn } from '../../../lib/utils';
import RunDiagnostics from './RunDiagnostics';
import { inputClass, numberText, percentText } from './evaluationTheme';
import { criterionLabel } from './criterionLabels';
import { questionGroup, questionResult, reportVerdict, representativeScore, seconds, verdictChecks } from './reportHelpers';
import { ReportMetric } from './reportUi';
import { groupIcon } from './questionIcons';
import { TechnicalDetails } from './ErrorNotice';
import { OWNER_LABELS } from './errorExplain';

const pct = value => `${numberText(value * 100)}%`;
const VERDICT_DOT = {
  emerald: 'bg-[var(--color-success)]',
  rose: 'bg-[var(--color-danger)]',
  amber: 'bg-[var(--color-warning)]',
};
const COMPARABLE_STATUSES = new Set(['COMPLETED', 'INDETERMINATE']);

function passCounts(statuses) {
  const graded = statuses.filter(status => status === 'PASSED' || status === 'FAILED');
  const passed = graded.filter(status => status === 'PASSED').length;
  return { passed, total: graded.length, value: graded.length ? passed / graded.length * 100 : null };
}

function runScoreValue(record) {
  const summary = record?.summary || {};
  const info = representativeScore(summary);
  if (Number.isFinite(info?.value)) return info.value;
  return Number.isFinite(summary.score) ? summary.score : null;
}

function runPassRateValue(record) {
  const rate = record?.summary?.scenarioPassRate?.passRate
    ?? record?.summary?.scenarioPassRate?.wilson95?.rate
    ?? record?.summary?.passRate;
  return Number.isFinite(rate) ? rate : null;
}

function shortDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function DeltaPill({ value, suffix = '', decimals = 0, invertTone = false, label }) {
  if (!Number.isFinite(value)) return null;
  const positive = value > 0;
  const negative = value < 0;
  const good = invertTone ? negative : positive;
  const bad = invertTone ? positive : negative;
  const Icon = positive ? ArrowUpRight : negative ? ArrowDownRight : ArrowRight;
  const sign = positive ? '+' : '';
  return (
    <span className={cn(
      'inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-xs tabular-nums',
      good && 'border-[var(--color-success)]/30 bg-[var(--color-success)]/10 text-[var(--color-success)]',
      bad && 'border-[var(--color-danger)]/30 bg-[var(--color-danger)]/10 text-[var(--color-danger)]',
      !good && !bad && 'border-[var(--color-border)] bg-[var(--color-surface-secondary)] text-[var(--color-text-muted)]',
    )}>
      <Icon className="size-3" aria-hidden="true" />
      <span>{label}: {sign}{numberText(value, decimals)}{suffix}</span>
    </span>
  );
}

function RunComparisonBar({ run, runs = [], api }) {
  const candidates = (runs || [])
    .filter(item => item.id !== run.id && COMPARABLE_STATUSES.has(item.executionStatus))
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
  const defaultBaseline = candidates.find(item => item.id === run.parentRunId)
    || candidates.find(item => new Date(item.createdAt || 0) < new Date(run.createdAt || 0))
    || candidates[0];

  const [selectedId, setSelectedId] = useState('');
  const [detailsState, setDetailsState] = useState({ key: '', loading: false, open: false, data: null, error: '' });

  if (!candidates.length || !COMPARABLE_STATUSES.has(run.executionStatus)) return null;
  const baseline = candidates.find(item => item.id === selectedId) || defaultBaseline;
  if (!baseline) return null;

  const pairKey = `${baseline.id}:${run.id}`;
  const currentScore = runScoreValue(run);
  const baseScore = runScoreValue(baseline);
  const scoreDelta = Number.isFinite(currentScore) && Number.isFinite(baseScore) ? currentScore - baseScore : null;

  const currentPassRate = runPassRateValue(run);
  const basePassRate = runPassRateValue(baseline);
  const passRateDelta = Number.isFinite(currentPassRate) && Number.isFinite(basePassRate)
    ? (currentPassRate - basePassRate) * 100
    : null;

  const currentLatency = run.summary?.latency?.avgMs;
  const baseLatency = baseline.summary?.latency?.avgMs;
  const latencyDeltaSec = Number.isFinite(currentLatency) && Number.isFinite(baseLatency)
    ? (currentLatency - baseLatency) / 1000
    : null;

  const activeDetails = detailsState.key === pairKey ? detailsState : { key: pairKey, loading: false, open: false, data: null, error: '' };
  const changes = activeDetails.data?.delta?.caseChanges;
  const changedItems = (changes?.items || []).filter(item => item.change !== 'UNCHANGED');

  async function toggleQuestionChanges() {
    if (activeDetails.open) {
      setDetailsState(prev => ({ ...prev, open: false }));
      return;
    }
    if (activeDetails.data) {
      setDetailsState(prev => ({ ...prev, open: true }));
      return;
    }
    if (!api) return;
    setDetailsState({ key: pairKey, loading: true, open: true, data: null, error: '' });
    try {
      const comparison = await api('/comparisons', 'POST', { runIds: [baseline.id, run.id] });
      setDetailsState({ key: pairKey, loading: false, open: true, data: comparison, error: '' });
    } catch (error) {
      setDetailsState({
        key: pairKey,
        loading: false,
        open: true,
        data: null,
        error: error?.message || 'Could not load question-by-question comparison.',
      });
    }
  }

  return (
    <section className="space-y-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-5 py-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="flex items-center gap-2 text-xs font-medium text-[var(--color-text-secondary)]">
            <GitCompareArrows className="size-3.5 text-[var(--color-text-muted)]" aria-hidden="true" />
            Compared with
          </span>
          {candidates.length > 1 ? (
            <select
              aria-label="Baseline run for comparison"
              className={cn(inputClass, 'h-8 w-auto min-w-48 py-1 text-xs font-mono tabular-nums')}
              value={baseline.id}
              onChange={event => setSelectedId(event.target.value)}>
              {candidates.map(item => {
                const itemScore = runScoreValue(item);
                return (
                  <option key={item.id} value={item.id}>
                    #{item.id.slice(0, 8)} · {shortDate(item.createdAt)}{itemScore != null ? ` · ${numberText(itemScore, 0)}/100` : ''}
                  </option>
                );
              })}
            </select>
          ) : (
            <span className="rounded-md border border-[var(--color-border)] bg-[var(--color-surface-secondary)] px-2 py-0.5 font-mono text-xs tabular-nums text-[var(--color-text-secondary)]">
              #{baseline.id.slice(0, 8)}{shortDate(baseline.createdAt) ? ` · ${shortDate(baseline.createdAt)}` : ''}{baseScore != null ? ` · ${numberText(baseScore, 0)}/100` : ''}
            </span>
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            <DeltaPill label="Score" value={scoreDelta} suffix=" pts" decimals={0} />
            <DeltaPill label="Pass rate" value={passRateDelta} suffix="%" decimals={1} />
            <DeltaPill label="Reply time" value={latencyDeltaSec} suffix="s" decimals={1} invertTone />
          </div>
        </div>
        {api && (
          <Button size="sm" variant="ghost" onClick={toggleQuestionChanges} disabled={activeDetails.loading}>
            {activeDetails.open ? <ChevronUp className="size-3.5" aria-hidden="true" /> : <ChevronDown className="size-3.5" aria-hidden="true" />}
            {activeDetails.loading ? 'Comparing...' : activeDetails.open ? 'Hide question changes' : 'Compare question changes'}
          </Button>
        )}
      </div>

      {activeDetails.open && (
        <div className="space-y-3 border-t border-[var(--color-border)] pt-3 text-xs">
          {activeDetails.error && <p className="text-[var(--color-danger)]">{activeDetails.error}</p>}
          {activeDetails.data?.warning && (
            <p className="text-[var(--color-text-muted)]">{activeDetails.data.warning}</p>
          )}
          {changes && (
            <>
              <div className="flex flex-wrap items-center gap-2 font-mono tabular-nums">
                <Badge variant={changes.fixed > 0 ? 'success' : 'neutral'}>Fixed: {changes.fixed}</Badge>
                <Badge variant={changes.regressed > 0 ? 'danger' : 'neutral'}>Regressed: {changes.regressed}</Badge>
                {changes.newlyGraded > 0 && <Badge variant="info">Newly graded: {changes.newlyGraded}</Badge>}
                <span className="text-[var(--color-text-muted)]">Unchanged: {changes.unchanged}</span>
              </div>
              {changedItems.length > 0 ? (
                <ul className="divide-y divide-[var(--color-border)] rounded-md border border-[var(--color-border)] bg-[var(--color-bg)]">
                  {changedItems.map(item => (
                    <li key={item.caseKey} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                      <span className="min-w-0 flex-1 truncate text-[var(--color-text)]">{item.title}</span>
                      <span className="flex items-center gap-1.5 font-mono tabular-nums text-[var(--color-text-muted)]">
                        <span>{item.fromVerdict}</span>
                        <ArrowRight className="size-3" aria-hidden="true" />
                        <span className={cn(
                          item.change === 'FIXED' && 'text-[var(--color-success)]',
                          item.change === 'REGRESSED' && 'text-[var(--color-danger)]',
                          item.change === 'NEWLY_GRADED' && 'text-[var(--color-text)]',
                        )}>{item.toVerdict}</span>
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-[var(--color-text-muted)]">Every graded question produced the same pass/fail outcome across both runs.</p>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}

function RateList({ rows, passMark }) {
  if (!rows.length) return <p className="text-sm text-[var(--color-text-muted)]">No scores available.</p>;
  return (
    <ul className="space-y-4">
      {rows.map(row => {
        const graded = Number.isFinite(row.value);
        return (
          <li key={row.key} className="space-y-1.5">
            <div className="flex items-center gap-2 text-sm">
              {row.icon && <row.icon className="size-4 shrink-0 text-[var(--color-text-muted)]" aria-hidden="true" />}
              <span className="min-w-0 flex-1 truncate text-[var(--color-text)]">{row.name}</span>
              {row.total > 0 && <span className="font-mono text-xs tabular-nums text-[var(--color-text-muted)]">{row.passed}/{row.total}</span>}
              <span className={cn('min-w-12 text-right font-mono tabular-nums', graded ? 'text-[var(--color-text)]' : 'text-xs text-[var(--color-text-muted)]')}>
                {graded ? `${numberText(row.value, 0)}%` : 'Not graded'}
              </span>
            </div>
            <ScoreBar value={graded ? row.value : null} passMark={passMark} />
          </li>
        );
      })}
    </ul>
  );
}

export default function RunReport({ run, runs = [], api, act, busy, actions, notices, navigateView }) {
  const summary = run.summary || {};
  const latency = summary.latency;
  const verdict = reportVerdict(run);
  const interval = summary.scenarioPassRate?.wilson95;
  const cases = run.cases || [];
  const results = cases.map(questionResult);
  const graded = results.filter(status => status === 'PASSED' || status === 'FAILED').length;
  const passed = results.filter(status => status === 'PASSED').length;
  const allChecks = cases.flatMap(verdictChecks).filter(check => check.status !== 'NOT_APPLICABLE');
  const gradedChecks = allChecks.filter(check => check.status === 'PASSED' || check.status === 'FAILED').length;
  const hasKeyFacts = cases.some(item => (item.criteria || []).some(check => check.criterionKey === 'keyFacts'));
  const checkKeys = [
    ...(summary.criteriaBreakdown || []).map(row => row.criterionKey).filter(key => key !== 'keyFacts'),
    ...(hasKeyFacts ? ['keyFacts'] : []),
  ];
  const corrections = run.judgeCorrection?.byCriterion || {};
  const needsCalibration = Object.values(corrections).some(item => item?.status === 'NOT_ENOUGH_CALIBRATION');
  const lower = interval?.lower ?? interval?.low;
  const upper = interval?.upper ?? interval?.high;
  const scoreInfo = representativeScore(summary);
  const score = gradedChecks > 0 ? scoreInfo.value : null;
  const pacingLimits = run.runtimeSummary?.pacing || run.profileVersion?.definition?.limits;
  const activeDelayMs = Number.isFinite(pacingLimits?.delayMs) ? pacingLimits.delayMs : null;
  const activeConcurrency = Number.isFinite(pacingLimits?.maxConcurrency) ? pacingLimits.maxConcurrency : null;

  const groupRows = (summary.tasks || []).map(row => {
    return { key: row.taskType, name: questionGroup(row.taskType), icon: groupIcon(row.taskType), ...passCounts(cases.filter(item => questionGroup(item.testCase?.taskType) === questionGroup(row.taskType)).map(questionResult)) };
  });
  const checkRows = checkKeys.map(key => {
    return { key, name: criterionLabel(key), ...passCounts(cases.flatMap(item => item.criteria || []).filter(check => check.criterionKey === key).map(check => check.status)) };
  });
  const corrected = checkKeys.map(key => [key, corrections[key]]).filter(([, item]) => item?.status === 'CORRECTED');

  return (
    <div className="space-y-5">
      <section className="grid items-start gap-6 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-6 lg:grid-cols-[minmax(0,1fr)_auto]">
        <div className="min-w-0 space-y-5">
          <div className="flex flex-wrap items-end gap-x-8 gap-y-4">
            <div className="space-y-1">
              <p className="text-xs text-[var(--color-text-muted)]">{scoreInfo.partial && score != null ? 'Partial' : 'Score'}</p>
              <p className="font-mono leading-none tabular-nums"><span className="text-5xl font-medium">{score != null ? numberText(score, 0) : '—'}</span><span className="text-base text-[var(--color-text-muted)]">/100</span></p>
            </div>
            <div className="min-w-0 space-y-1 pb-1">
              {OWNER_LABELS[verdict.owner] && <p className="text-xs text-[var(--color-text-muted)]">{OWNER_LABELS[verdict.owner]}</p>}
              <h2 className="flex items-center gap-2 text-lg font-medium"><span aria-hidden="true" className={cn('size-2 shrink-0 rounded-full', VERDICT_DOT[verdict.tone] || 'bg-[var(--color-text-muted)]')} />{verdict.title}</h2>
              <p className="max-w-2xl break-words text-sm text-[var(--color-text-muted)]">{verdict.body}</p>
              {verdict.action && navigateView && (
                <Button size="sm" variant="secondary" className="mt-2" onClick={() => navigateView(verdict.action.view)}>{verdict.action.label}</Button>
              )}
            </div>
          </div>
          <div className="max-w-2xl space-y-2">
            <ScoreBar value={score} passMark={verdict.passMark} />
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[var(--color-text-muted)]">
              <p>Pass mark <span className="font-mono tabular-nums text-[var(--color-text-secondary)]">{verdict.passMark ?? '—'}</span></p>
              {activeDelayMs != null && (
                <p>
                  Request pacing{' '}
                  <span className="font-mono tabular-nums text-[var(--color-text-secondary)]">
                    {activeDelayMs >= 1000 ? `${numberText(activeDelayMs / 1000, 1)}s` : `${activeDelayMs}ms`}
                    {activeConcurrency ? ` · ${activeConcurrency === 1 ? '1-by-1' : `${activeConcurrency}x`}` : ''}
                  </span>
                </p>
              )}
            </div>
          </div>
          <TechnicalDetails text={verdict.detail} />
          {scoreInfo.partial && (
            <p className="text-xs text-[var(--color-warning)]">
              {score == null ? 'Not scored yet: only ' : 'Partial score: '}
              <span className="font-mono tabular-nums">{scoreInfo.scored}</span> of{' '}
              <span className="font-mono tabular-nums">{scoreInfo.applicable}</span> checks graded.
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">{actions}</div>
      </section>

      {notices}

      <RunComparisonBar run={run} runs={runs} api={api} />

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <ReportMetric label="Questions passed" value={graded > 0 ? <>{passed}<span className="text-base text-[var(--color-text-muted)]">/{graded}</span></> : '—'}>
          {Number.isFinite(lower) && Number.isFinite(upper)
            ? <Hint text="If you ran these questions many times, the true pass rate would fall in this range 95% of the time.">
              <p className="w-fit cursor-help underline decoration-dotted underline-offset-2">95% range {numberText(lower * 100, 0)}–{numberText(upper * 100, 0)}%</p>
            </Hint>
            : <p>{graded ? `${cases.length - graded} not graded` : 'No questions graded yet'}</p>}
        </ReportMetric>
        <ReportMetric label="Checks graded" value={allChecks.length ? <>{gradedChecks}<span className="text-base text-[var(--color-text-muted)]">/{allChecks.length}</span></> : '—'}>
          <p>{allChecks.length - gradedChecks ? `${allChecks.length - gradedChecks} couldn't be graded` : 'Every check was graded'}</p>
        </ReportMetric>
        <ReportMetric label="Consistency" value={graded > 0 && Number.isFinite(summary.stability?.stabilityRate) ? percentText(summary.stability.stabilityRate) : '—'}>
          <p>Same verdict when asked again</p>
        </ReportMetric>
        <ReportMetric label="Reply time" value={Number.isFinite(latency?.avgMs) ? `${seconds(latency.avgMs)}s` : '—'}
          danger={Number.isFinite(latency?.avgMs) && Number.isFinite(latency?.slaMs) && latency.avgMs > latency.slaMs}>
          <p>
            {Number.isFinite(latency?.p95Ms) && <>Slowest 5% {seconds(latency.p95Ms)}s</>}
            {Number.isFinite(latency?.slaMs) && <> · target {seconds(latency.slaMs)}s</>}
          </p>
        </ReportMetric>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <section className="space-y-4 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-5">
          <div className="flex items-baseline justify-between">
            <h2 className="text-sm font-medium">By question group</h2>
            <span className="text-xs text-[var(--color-text-muted)]">Pass rate</span>
          </div>
          <RateList rows={groupRows} passMark={verdict.passMark} />
        </section>
        <section className="space-y-4 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-5">
          <div className="flex items-baseline justify-between">
            <h2 className="text-sm font-medium">By check</h2>
            <span className="text-xs text-[var(--color-text-muted)]">Pass rate</span>
          </div>
          <RateList rows={checkRows} passMark={verdict.passMark} />
          {corrected.length > 0 && (
            <div className="space-y-1.5 border-t border-[var(--color-border)] pt-3 text-xs text-[var(--color-text-muted)]">
              <p className="font-medium text-[var(--color-text-secondary)]">Corrected for grading-AI mistakes</p>
              {corrected.map(([key, item]) => (
                <p key={key} className="flex justify-between gap-3">
                  <span>{criterionLabel(key)}</span>
                  <span className="font-mono tabular-nums">{pct(item.corrected)} <span className="opacity-70">({pct(item.ci95[0])}–{pct(item.ci95[1])})</span></span>
                </p>
              ))}
            </div>
          )}
          {needsCalibration && (
            <p className="border-t border-[var(--color-border)] pt-3 text-xs text-[var(--color-text-muted)]">
              Grade 10 good and 10 bad answers in Check the grading AI to see corrected rates.
            </p>
          )}
        </section>
      </div>

      <RunDiagnostics run={run} api={api} act={act} busy={busy} />
    </div>
  );
}
