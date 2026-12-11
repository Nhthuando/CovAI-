import { describe, expect, it } from '@jest/globals';
import { APP_CRASH_PREFIX, canApplySystemDraftRun, summarizeSystemFailure } from '../../../shared/systemCaseCoverage.js';

describe('canApplySystemDraftRun', () => {
  it('requires a completed run that proved at least one scenario', () => {
    expect(canApplySystemDraftRun(null)).toBe(false);
    expect(canApplySystemDraftRun({ status: 'FAILED', passedTests: 0 })).toBe(false);
    expect(canApplySystemDraftRun({ status: 'CANCELED', passedTests: 3 })).toBe(false);
    expect(canApplySystemDraftRun({ status: 'FAILED', passedTests: 35 })).toBe(true);
    expect(canApplySystemDraftRun({ status: 'PASSED' })).toBe(true);
  });
});

describe('summarizeSystemFailure', () => {
  it('leads with the application crash when one was recorded', () => {
    const summary = summarizeSystemFailure(`${APP_CRASH_PREFIX} Objects are not valid as a React child\nlocator.click: Timeout 5000ms exceeded`);
    expect(summary).toContain('crashed (blank page)');
  });
});
