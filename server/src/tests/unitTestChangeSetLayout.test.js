import { describe, expect, it } from '@jest/globals';
import { assembleUnitTestCandidate, testContentHash } from '../services/unitTestChangeSet.service.js';

const original = "const { add } = require('../math');\n\ntest('adds', () => { expect(add(1, 1)).toBe(2); });\n";
const mock = "jest.mock('../env', () => ({ KEY: 'x' }));\n\n";
const added = "\ntest('adds zero', () => { expect(add(1, 0)).toBe(1); });\n";
const assemble = proposed => assembleUnitTestCandidate({ original, proposed, testFile: 'tests/math.test.js', preserveReviewedLayout: true });

describe('reviewed draft layout', () => {
  it('keeps a reviewed file whose added mock sits above the original code', () => {
    const reviewed = mock + original + added;
    expect(assemble(reviewed).candidateHash).toBe(testContentHash(reviewed));
  });

  it('does not accept a reviewed file that changed or removed an existing test', () => {
    const changed = mock + original.replace('toBe(2)', 'toBe(3)') + added;
    expect(assemble(changed).candidateHash).not.toBe(testContentHash(changed));
    const removed = mock + "const { add } = require('../math');\n" + added;
    expect(assemble(removed).candidateHash).not.toBe(testContentHash(removed));
  });
});
