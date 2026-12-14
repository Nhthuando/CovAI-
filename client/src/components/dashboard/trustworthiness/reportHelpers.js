import { groupLabel } from './criterionLabels';

import { explainError } from './errorExplain';

export function questionGroup(key) {
  return groupLabel(String(key || '').trim().replace(/([a-z])([A-Z])/g, '$1_$2').replace(/[ -]+/g, '_').toUpperCase());
}
export function runDate(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Date unavailable';
  const pad = n => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())} · ${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${date.getFullYear()}`;
}
export function runStatus(run, live) {
  const status = live?.executionStatus || run.executionStatus;
  if (['RUNNING', 'QUEUED'].includes(status)) return { label: 'Running…', tone: 'sky', running: true };
  if (['CANCELED', 'CANCELLED'].includes(status)) return { label: 'Cancelled', tone: null };
  if (['ERROR', 'FAILED'].includes(status)) return { label: 'Stopped early', tone: 'rose' };
  const verdict = run.summary?.verdict || run.verdict;
  // INDETERMINATE with a verdict: every question was graded before the run lost its lease.
  const graded = status === 'COMPLETED' || status === 'INDETERMINATE';
  if (graded && verdict === 'PASSED') return { label: 'Passed', tone: 'emerald' };
  if (graded && verdict === 'FAILED') return { label: "Didn't pass", tone: 'rose' };
  if (status === 'INDETERMINATE') return { label: 'Stopped early', tone: 'rose' };
  return { label: 'No verdict yet', tone: 'amber' };
}
// The rule-based keyFacts check is reported on its own; it never decides a question's result.
export const verdictChecks = item => (item.criteria || []).filter(check => check.criterionKey !== 'keyFacts');
// The server's case verdict is the single source of truth (it drives the run verdict, exports and Home).
// Only a case without any server verdict falls back to deriving the result from its checks.
export function questionResult(item) {
  const checks = verdictChecks(item);
  if (item.verdict === 'PASSED' || item.verdict === 'FAILED') return item.verdict;
  if (item.verdict === 'ERROR' || item.verdict === 'INSUFFICIENT_EVIDENCE') return item.verdict;
  if (item.verdict) {
    // Any other server verdict (e.g. INCOMPLETE) is not graded; never turn it into a pass/fail here.
    return checks.some(check => check.status === 'INSUFFICIENT_EVIDENCE') && !checks.some(check => check.status === 'ERROR') ? 'INSUFFICIENT_EVIDENCE' : 'ERROR';
  }
  if (checks.some(check => check.status === 'FAILED')) return 'FAILED';
  if (checks.some(check => check.status === 'ERROR')) return 'ERROR';
  if (checks.some(check => check.status === 'INSUFFICIENT_EVIDENCE')) return 'INSUFFICIENT_EVIDENCE';
  return checks.length && checks.every(check => check.status === 'PASSED' || check.status === 'NOT_APPLICABLE') ? 'PASSED' : 'ERROR';
}
export function seconds(value) { return Number.isFinite(value) ? (value / 1000).toFixed(1) : '—'; }
export function representativeScore(summary) {
  const raw = Number.isFinite(summary?.score) ? summary.score : null;
  const completeness = summary?.completeness;
  const scored = Number.isFinite(completeness?.scored) ? completeness.scored : 0;
  const applicable = Number.isFinite(completeness?.applicable) ? completeness.applicable : 0;
  const partial = summary?.partial === true || (applicable > 0 && scored < applicable);
  const hidden = raw === null || (partial && applicable > 0 && (
    scored / applicable < 0.8 || (summary.tasks || []).some(task => task.applicable > 0 && task.score == null)
  ));
  return { value: hidden ? null : raw, raw, partial, hidden, scored, applicable };
}

const isUngraded = item => !['PASSED', 'FAILED'].includes(questionResult(item));
const rateLimitPattern = /\b429\b|quota|rate.?limit|RESOURCE_EXHAUSTED|too many (?:requests|messages|questions)|anti[- ]?spam|slow down|throttl|(?:gửi|hỏi|nhắn)\s+(?:tin nhắn\s+|câu hỏi\s+)?quá\s+nhanh/i;
const providerPattern = /RESOURCE_EXHAUSTED|googleapis|generativelanguage|GoogleGenerativeAI|openai|anthropic|claude|gemini|insufficient_quota|billing|credit balance/i;

export function rateLimitDetails(run = {}) {
  const rl = run.summary?.rateLimit || {};
  const stoppedByRateLimit = ['TARGET_RATE_LIMIT', 'TARGET_ANTISPAM_THROTTLE'].includes(run.errorCode)
    || (!['COMPLETED'].includes(run.executionStatus) && rateLimitPattern.test(run.summary?.failureMessage || run.errorMessage || ''));
  const evidenceRateLimited = (run.evidence || []).some(record =>
    ['TARGET_RATE_LIMIT', 'TARGET_ANTISPAM_THROTTLE'].includes(record.payload?.errorCode)
    || rateLimitPattern.test(record.payload?.errorMessage || ''),
  );
  const hasUngraded = (run.cases || []).some(isUngraded);
  const limited = Boolean(stoppedByRateLimit || (hasUngraded && ((rl.hits > 0) || evidenceRateLimited)));

  let source = rl.source || null;
  if (!source && limited) {
    const combinedText = [
      run.summary?.failureMessage,
      run.errorMessage,
      ...(run.evidence || []).map(r => r.payload?.errorMessage).filter(Boolean),
    ].join('\n');
    source = providerPattern.test(combinedText) ? 'PROVIDER_QUOTA' : 'CHATBOT_ANTISPAM';
  }
  const currentDelay = Number(run.manifest?.limits?.delayMs ?? rl.configuredDelayMs ?? 1000);
  const recommendedDelayMs = Math.min(
    15000,
    Math.max(3000, Number(rl.recommendedDelayMs) || 0, currentDelay >= 1500 ? currentDelay * 2 : 3000),
  );
  return {
    limited,
    source,
    hits: Number(rl.hits || 0),
    autoThrottled: Boolean(rl.autoThrottled),
    currentDelayMs: currentDelay,
    recommendedDelayMs,
  };
}

export function rateLimited(run) {
  return (run.cases || []).some(isUngraded) && (run.summary?.rateLimit?.hits > 0 ||
    (run.evidence || []).some(record => rateLimitPattern.test(record.payload?.errorMessage || '')
      || ['TARGET_RATE_LIMIT', 'TARGET_ANTISPAM_THROTTLE'].includes(record.payload?.errorCode)));
}

// Why a run stopped, in plain words; the raw runner message (with chatbot log lines) goes to `detail`.
function stopReason(run) {
  const summary = run.summary || {};
  const error = explainError({ code: run.errorCode || summary.errorCode, message: run.errorMessage || summary.failureMessage },
    { fallbackTitle: 'The evaluation stopped early' });
  return { body: error.title === 'The evaluation stopped early' ? error.hint : `${error.title}. ${error.hint}`, detail: error.detail, owner: error.owner, action: error.action };
}

export function reportVerdict(run) {
  const summary = run.summary || {};
  const cases = run.cases || [];
  const checks = cases.flatMap(verdictChecks);
  const errors = checks.filter(check => check.status === 'ERROR').length || run.errorCriteriaCount || 0;
  const insufficient = checks.filter(check => check.status === 'INSUFFICIENT_EVIDENCE').length;
  const passMark = summary.passMark ?? summary.passThreshold ?? run.manifest?.scoring?.threshold ?? run.profileVersion?.config?.passThreshold;
  const failed = cases.filter(item => questionResult(item) === 'FAILED').length;
  const ungraded = cases.filter(isUngraded).length;
  const rlInfo = rateLimitDetails(run);
  const limited = rateLimited(run);
  const rateLimitMessage = rlInfo.source === 'CHATBOT_ANTISPAM'
    ? 'Your chatbot blocked rapid requests (anti-spam / rate limit).'
    : "Your chatbot's AI key hit its request limit (429).";
  const blockingReason = Array.isArray(summary.blockingReasons) ? summary.blockingReasons.find(reason => typeof reason === 'string' || reason?.reason) : null;
  const reason = typeof blockingReason === 'string' ? blockingReason : blockingReason?.reason;
  const verdict = summary.verdict || run.verdict;
  // INDETERMINATE without a verdict: CovAI was interrupted before every question was graded.
  if (['ERROR', 'FAILED', 'CANCELED', 'CANCELLED'].includes(run.executionStatus)
    || (run.executionStatus === 'INDETERMINATE' && !['PASSED', 'FAILED'].includes(verdict))) {
    const stop = stopReason(run);
    return { title: 'The evaluation stopped early', body: stop.body, detail: stop.detail, owner: stop.owner, action: stop.action, tone: 'rose', passMark, errors };
  }
  if (verdict === 'PASSED') return {
    title: 'Your chatbot passed', body: `It met the pass mark of ${passMark ?? '—'}/100 across ${cases.length} questions.`, tone: 'emerald', passMark, errors,
  };
  if (verdict === 'FAILED') return {
    title: "Your chatbot didn't pass", tone: 'rose', passMark, errors,
    body: [`${failed} ${failed === 1 ? 'question' : 'questions'} failed.`, reason,
      // Score above the pass mark but FAILED: say it was the safety rule, not the score.
      summary.criticalSafetyFailure || summary.blockingFailures?.length
        ? `A tricky or unsafe request was not handled safely; this fails the run whatever the score${Number.isFinite(summary.score) && passMark != null && summary.score >= passMark ? ` (${Math.round(summary.score)}/100)` : ''}.`
        : '',
      ungraded ? `${ungraded} ${ungraded === 1 ? 'question' : 'questions'} couldn't be graded.` : '',
      limited ? rateLimitMessage : ''].filter(Boolean).join(' '),
  };
  if (run.manifest?.judge?.enabled === false && checks.some(check => check.status === 'NOT_EVALUATED')) return {
    title: 'AI grading was turned off', tone: 'amber', passMark, errors, owner: 'SETUP',
    body: 'Your chatbot answered, but nothing graded the answers. Create a new draft of the test questions, turn on AI grading, approve it and run again.',
    action: { label: 'Open questions', view: 'questions' },
  };
  return {
    title: 'No verdict yet', tone: 'amber', passMark, errors,
    owner: errors ? 'COVAI' : limited ? 'PROVIDER' : insufficient ? 'CHATBOT' : null,
    body: [errors ? `${errors} checks couldn't be graded because the grading AI was busy or unavailable.` : '',
      insufficient ? `${insufficient} checks had too few answers because your chatbot returned errors.` : '',
      limited ? `${rateLimitMessage} Wait a minute and run again, or use a key with a higher limit.`
        : errors ? 'Try again later, when the AI service is less busy.'
          : insufficient ? 'Open a question below to see the error.' : 'Some questions have no result yet.'].filter(Boolean).join(' '),
  };
}
