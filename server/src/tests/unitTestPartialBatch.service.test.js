import { describe, expect, it } from '@jest/globals';
import { removeFailedTests } from '../services/unitTestPartialBatch.service.js';

const code = `const subject = require('./subject');

describe('math', () => {
  it('adds', () => { expect(subject.add(1, 1)).toBe(2); });
  it('subtracts', () => { expect(subject.sub(1, 1)).toBe(5); });
  describe('edge', () => {
    it('only one', () => { expect(1).toBe(2); });
  });
  it.each([[1], [2]])('doubles %i', (n) => { expect(n).toBe(n); });
});
`;
const failure = (title, ancestorTitles = ['math']) => ({ title, ancestorTitles });

describe('removeFailedTests', () => {
  it('removes only the failing test and leaves its siblings byte-identical', () => {
    const result = removeFailedTests(code, [failure('subtracts')]);
    expect(result.removed).toEqual(['math subtracts']);
    expect(result.code).toBe(code.replace(/ {2}it\('subtracts'.*\n/, ''));
  });

  it('removes a suite once none of its tests remain', () => {
    const result = removeFailedTests(code, [failure('only one', ['math', 'edge'])]);
    expect(result.code).not.toContain("describe('edge'");
    expect(result.code).toContain("it('adds'");
  });

  it('maps a failing row to its parameterized test', () => {
    const result = removeFailedTests(code, [failure('doubles 2')]);
    expect(result.code).not.toContain('it.each');
    expect(result.code).toContain("it('adds'");
  });

  it('refuses to remove a test the project already had', () => {
    expect(removeFailedTests(code, [failure('adds')], new Set(['math adds']))).toBeNull();
  });

  it('refuses when a failure is not in the source or nothing would remain', () => {
    expect(removeFailedTests(code, [failure('unknown')])).toBeNull();
    expect(removeFailedTests("it('a', () => {});", [failure('a', [])])).toBeNull();
  });
});
