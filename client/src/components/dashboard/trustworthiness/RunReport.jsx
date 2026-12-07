import { Clock3, ListChecks, Repeat2, Scale } from 'lucide-react';
import { CategoryBar, ProgressCircle } from '../../ui/tremor';
import { Hint } from '../../ui/tooltip';
import { cn } from '../../../lib/utils';
import RunDiagnostics from './RunDiagnostics';
import { numberText, percentText } from './evaluationTheme';
import { criterionLabel } from './criterionLabels';
import { questionGroup, questionResult, reportVerdict, representativeScore, seconds, verdictChecks } from './reportHelpers';
import { ReportMetric } from './reportUi';
import { groupIcon } from './questionIcons';
import { TechnicalDetails } from './ErrorNotice';

const pct = value => `${numberText(value * 100)}%`;
const toneColor = { emerald: 'success', rose: 'danger', amber: 'warning' };
const heroTone = {
  emerald: 'border-emerald-500/25',
  rose: 'border-rose-500/25',
  amber: 'border-amber-500/25',
};
// Healthy rows stay neutral so color only marks what needs attention.
const rateTone = value => (value >= 80 ? 'bg-emerald-500' : value >= 50 ? 'bg-amber-500' : 'bg-rose-500');

function passCounts(statuses) {
  const graded = statuses.filter(status => status === 'PASSED' || status === 'FAILED');
  const passed = graded.filter(status => status === 'PASSED').length;
  return { passed, total: graded.length, value: graded.length ? passed / graded.length * 100 : null };
}

function RateList({ rows }) {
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
            <div className="h-1.5 overflow-hidden rounded-full bg-[var(--color-surface-muted)]">
              {graded && <div className={cn('h-full rounded-full transition-[width] duration-300', rateTone(row.value))} style={{ width: `${Math.max(row.value, 2)}%` }} />}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

export default function RunReport({ run, api, act, busy, actions, notices }) {
  const summary = run.summary || {};
  const latency = summary.latency;
  const verdict = reportVerdict(run);
  const interval = summary.scenarioPassRate?.wilson95;
  const cases = run.cases || [];
  const results = cases.map(questionResult);
  const graded = results.filter(status => status === 'PASSED' || status === 'FAILED').length;
  const passed = results.filter(status => status === 'PASSED').length;
  const failed = results.filter(status => status === 'FAILED').length;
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
      <section className={cn('flex flex-wrap items-center gap-x-6 gap-y-5 rounded-lg border bg-[var(--color-surface)] p-5', heroTone[verdict.tone] || 'border-[var(--color-border)]')}>
        <ProgressCircle value={score ?? 0} radius={46} strokeWidth={7} color={toneColor[verdict.tone] || 'primary'}>
          <span className="font-mono text-2xl font-semibold tabular-nums">{score != null ? numberText(score, 0) : '—'}</span>
          <span className="text-[11px] text-[var(--color-text-muted)]">{scoreInfo.partial && score != null ? 'Partial' : 'Score'}</span>
        </ProgressCircle>
        <div className="min-w-[220px] flex-1 space-y-1.5">
          <h2 className="text-lg font-semibold tracking-tight">{verdict.title}</h2>
          <p className="max-w-2xl break-words text-sm text-[var(--color-text-muted)]">{verdict.body}</p>
          <TechnicalDetails text={verdict.detail} />
          <p className="text-xs text-[var(--color-text-muted)]">Pass mark <span className="font-mono tabular-nums text-[var(--color-text-secondary)]">{verdict.passMark ?? '—'}</span></p>
          {scoreInfo.partial && (
            <p className="text-xs text-amber-700 dark:text-amber-400">
              {score == null ? 'Not scored yet: only ' : 'Partial score: '}
              <span className="font-mono tabular-nums">{scoreInfo.scored}</span> of{' '}
              <span className="font-mono tabular-nums">{scoreInfo.applicable}</span> checks graded.
            </p>
          )}
        </div>
        {actions}
      </section>

      {notices}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <ReportMetric icon={ListChecks} label="Questions passed" value={graded > 0 ? <>{passed}<span className="text-base text-[var(--color-text-muted)]">/{graded}</span></> : '—'}>
          <CategoryBar segments={[
            { label: 'Passed', value: passed, color: 'success' },
            { label: 'Failed', value: failed, color: 'danger' },
            { label: 'Not graded', value: cases.length - graded, color: 'warning' },
          ]} />
          {Number.isFinite(lower) && Number.isFinite(upper)
            ? <Hint text="If you ran these questions many times, the true pass rate would fall in this range 95% of the time.">
              <p className="w-fit cursor-help underline decoration-dotted underline-offset-2">95% range {numberText(lower * 100, 0)}–{numberText(upper * 100, 0)}%</p>
            </Hint>
            : <p>{graded ? `${cases.length - graded} not graded` : 'No questions graded yet'}</p>}
        </ReportMetric>
        <ReportMetric icon={Scale} label="Checks graded" value={allChecks.length ? <>{gradedChecks}<span className="text-base text-[var(--color-text-muted)]">/{allChecks.length}</span></> : '—'}>
          <CategoryBar segments={[
            { label: 'Graded', value: gradedChecks, color: 'primary' },
            { label: 'Not graded', value: allChecks.length - gradedChecks, color: 'warning' },
          ]} />
          <p>{allChecks.length - gradedChecks ? `${allChecks.length - gradedChecks} couldn't be graded` : 'Every check was graded'}</p>
        </ReportMetric>
        <ReportMetric icon={Repeat2} label="Consistency" value={graded > 0 && Number.isFinite(summary.stability?.stabilityRate) ? percentText(summary.stability.stabilityRate) : '—'}>
          <p>Same verdict when asked again</p>
        </ReportMetric>
        <ReportMetric icon={Clock3} label="Reply time" value={Number.isFinite(latency?.avgMs) ? `${seconds(latency.avgMs)}s` : '—'}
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
            <h2 className="text-sm font-semibold tracking-tight">By question group</h2>
            <span className="text-xs text-[var(--color-text-muted)]">Pass rate</span>
          </div>
          <RateList rows={groupRows} />
        </section>
        <section className="space-y-4 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-5">
          <div className="flex items-baseline justify-between">
            <h2 className="text-sm font-semibold tracking-tight">By check</h2>
            <span className="text-xs text-[var(--color-text-muted)]">Pass rate</span>
          </div>
          <RateList rows={checkRows} />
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
