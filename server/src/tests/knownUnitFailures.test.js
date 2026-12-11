import { describe, expect, it } from '@jest/globals';
import { onlyKnownFailures } from '../utils/knownUnitFailures.js';

const known = [{ testFile: 'tests/stats.test.js', tests: ['stats service returns null'] }];
const failed = (testFile, title, extra = {}) => ({ testFile, title, status: 'failed', ...extra });

describe('onlyKnownFailures', () => {
  it('accepts a run whose only failure was there before', () => {
    expect(onlyKnownFailures([{ testFile: 'tests/a.test.js', title: 'ok', status: 'passed' }, failed('tests\\stats.test.js', 'returns null')], known)).toBe(true);
  });

  it('rejects any new failure, in the same file or in another', () => {
    expect(onlyKnownFailures([failed('tests/stats.test.js', 'returns null'), failed('tests/stats.test.js', 'other')], known)).toBe(false);
    expect(onlyKnownFailures([failed('tests/a.test.js', 'returns null')], known)).toBe(false);
  });

  it('rejects a suite that stopped loading and a run that reported nothing', () => {
    expect(onlyKnownFailures([failed('tests/stats.test.js', 'returns null', { isSuiteLevelFailure: true })], known)).toBe(false);
    expect(onlyKnownFailures([], known)).toBe(false);
  });
});
