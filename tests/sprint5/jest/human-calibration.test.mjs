import { expect, test } from '@jest/globals';
import { correctedPassRate } from '../../../server/src/services/aiEvaluation/calibrationStats.js';

test('TC_CAL_06 handles insufficient, weak, and usable calibration', () => {
  const raw = { passed: 50, evaluated: 100 };
  expect(correctedPassRate(raw, { humanPositives: 9, humanNegatives: 9, sensitivity: 0.9, specificity: 0.9 }))
    .toMatchObject({ status: 'NOT_ENOUGH_CALIBRATION', needed: { positives: 1, negatives: 1 } });
  expect(correctedPassRate(raw, { humanPositives: 10, humanNegatives: 10, sensitivity: 0.5, specificity: 0.5 }).status)
    .toBe('JUDGE_TOO_WEAK');
  const { status, corrected, ci95 } = correctedPassRate(raw, {
    humanPositives: 10, humanNegatives: 10, sensitivity: 0.9, specificity: 0.9,
  });
  expect(status).toBe('CORRECTED');
  expect(Math.abs(corrected - 0.5)).toBeLessThanOrEqual(0.0001);
  expect(ci95).toHaveLength(2);
  expect(Math.abs(ci95[0] - 0.33565)).toBeLessThanOrEqual(0.0001);
  expect(Math.abs(ci95[1] - 0.66435)).toBeLessThanOrEqual(0.0001);
});
