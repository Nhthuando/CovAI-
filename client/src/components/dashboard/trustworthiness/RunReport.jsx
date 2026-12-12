import { ScoreBar } from './ui';
import { Button } from '../../ui/button';
import { Hint } from '../../ui/tooltip';
import { cn } from '../../../lib/utils';
import RunDiagnostics from './RunDiagnostics';
import { numberText, percentText } from './evaluationTheme';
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

function passCounts(statuses) {
  const graded = statuses.filter(status => status === 'PASSED' || status === 'FAILED');
  const passed = graded.filter(status => status === 'PASSED').length;
  return { passed, total: graded.length, value: graded.length ? passed / graded.length * 100 : null };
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

export default function RunReport({ run, api, act, busy, actions, notices, navigateView }) {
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
              <h2 className="flex items-center gap-2 text-lg font-medium"><span aria-hidden="true" className={cn('size-2 shrink-0 rounded-sm', VERDICT_DOT[verdict.tone] || 'bg-[var(--color-text-muted)]')} />{verdict.title}</h2>
              <p className="max-w-2xl break-words text-sm text-[var(--color-text-muted)]">{verdict.body}</p>
              {verdict.action && navigateView && (
                <Button size="sm" variant="secondary" className="mt-2" onClick={() => navigateView(verdict.action.view)}>{verdict.action.label}</Button>
              )}
            </div>
          </div>
          <div className="max-w-2xl space-y-2">
            <ScoreBar value={score} passMark={verdict.passMark} />
            <p className="text-xs text-[var(--color-text-muted)]">Pass mark <span className="font-mono tabular-nums text-[var(--color-text-secondary)]">{verdict.passMark ?? '—'}</span></p>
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
            <h2 className="text-sm font-medium ">By question group</h2>
            <span className="text-xs text-[var(--color-text-muted)]">Pass rate</span>
          </div>
          <RateList rows={groupRows} passMark={verdict.passMark} />
        </section>
        <section className="space-y-4 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-5">
          <div className="flex items-baseline justify-between">
            <h2 className="text-sm font-medium ">By check</h2>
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
