import { describe, expect, it } from 'vitest';
import { questionResult, reportVerdict } from './reportHelpers';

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
});
