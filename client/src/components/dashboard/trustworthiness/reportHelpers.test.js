import { describe, expect, it } from 'vitest';
import { questionResult, rateLimitDetails, reportVerdict } from './reportHelpers';

const check = (criterionKey, status) => ({ criterionKey, status });

describe('questionResult', () => {
  it('trusts a server PASSED verdict even when one check failed', () => {
    expect(questionResult({ verdict: 'PASSED', criteria: [check('faithfulness', 'PASSED'), check('completeness', 'FAILED')] })).toBe('PASSED');
  });
  it('trusts a server FAILED verdict even when every check passed', () => {
    expect(questionResult({ verdict: 'FAILED', criteria: [check('faithfulness', 'PASSED')] })).toBe('FAILED');
  });
  it('maps ungraded server verdicts to ungraded results', () => {
    expect(questionResult({ verdict: 'ERROR', criteria: [] })).toBe('ERROR');
    expect(questionResult({ verdict: 'INSUFFICIENT_EVIDENCE', criteria: [] })).toBe('INSUFFICIENT_EVIDENCE');
    expect(questionResult({ verdict: 'INCOMPLETE', criteria: [check('faithfulness', 'FAILED')] })).toBe('ERROR');
  });
  it('falls back to the checks only when there is no server verdict, ignoring keyFacts', () => {
    expect(questionResult({ criteria: [check('faithfulness', 'FAILED')] })).toBe('FAILED');
    expect(questionResult({ criteria: [check('faithfulness', 'PASSED'), check('keyFacts', 'FAILED')] })).toBe('PASSED');
    expect(questionResult({ criteria: [check('faithfulness', 'ERROR')] })).toBe('ERROR');
  });
});

describe('reportVerdict', () => {
  it('counts failed questions from server verdicts', () => {
    const cases = [
      { verdict: 'PASSED', criteria: [check('a', 'FAILED')] },
      { verdict: 'FAILED', criteria: [check('a', 'FAILED')] },
    ];
    expect(reportVerdict({ summary: { verdict: 'FAILED' }, cases }).body).toContain('1 question failed.');
  });
  it('blames CovAI, not the chatbot or a busy AI, when CovAI interrupted the run', () => {
    const result = reportVerdict({ executionStatus: 'INDETERMINATE', errorCode: 'WORKER_INTERRUPTED', summary: {}, cases: [] });
    expect(result.owner).toBe('COVAI');
    expect(result.body).not.toContain('less busy');
  });
  it('keeps a verdict that was reached before the interruption', () => {
    expect(reportVerdict({ executionStatus: 'INDETERMINATE', errorCode: 'WORKER_INTERRUPTED', summary: { verdict: 'PASSED' }, cases: [] }).title).toBe('Your chatbot passed');
  });
  it('says when AI grading was turned off', () => {
    const result = reportVerdict({ executionStatus: 'COMPLETED', manifest: { judge: { enabled: false } }, summary: {}, cases: [{ criteria: [check('a', 'NOT_EVALUATED')] }] });
    expect(result.title).toBe('AI grading was turned off');
    expect(result.action.view).toBe('questions');
  });
});

describe('rateLimitDetails', () => {
  it('distinguishes chatbot anti-spam blocks from upstream AI provider quota and suggests a slower delay', () => {
    const antiSpamRun = {
      executionStatus: 'FAILED',
      errorCode: 'TARGET_RATE_LIMIT',
      errorMessage: 'Too many messages sent in a short time. Please slow down.',
      manifest: { limits: { delayMs: 1000, maxConcurrency: 2 } },
      summary: { rateLimit: { hits: 2, autoThrottled: true } },
      cases: [{ verdict: 'ERROR', criteria: [] }],
    };
    const info = rateLimitDetails(antiSpamRun);
    expect(info.limited).toBe(true);
    expect(info.source).toBe('CHATBOT_ANTISPAM');
    expect(info.autoThrottled).toBe(true);
    expect(info.recommendedDelayMs).toBeGreaterThanOrEqual(3000);

    const quotaRun = {
      executionStatus: 'FAILED',
      errorCode: 'TARGET_HTTP_ERROR',
      errorMessage: '[GoogleGenerativeAI Error]: [429 Too Many Requests] RESOURCE_EXHAUSTED',
      summary: { rateLimit: { hits: 1 } },
      cases: [{ verdict: 'ERROR', criteria: [] }],
    };
    expect(rateLimitDetails(quotaRun).source).toBe('PROVIDER_QUOTA');
  });
});
