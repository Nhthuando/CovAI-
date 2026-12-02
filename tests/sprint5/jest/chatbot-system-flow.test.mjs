import { expect, test } from '@jest/globals';
import { classifyTargetFailure } from '../../../server/src/services/aiEvaluation/targetRateLimit.js';

test('TC_SYS_CHAT_06 classifies HTTP 429 and bare HTTP 504', () => {
  expect(classifyTargetFailure({
    code: 'TARGET_RATE_LIMIT', message: 'Your chatbot returned HTTP 429', details: { targetStatus: 429 },
  }).kind).toBe('RATE_LIMIT');
  expect(classifyTargetFailure({
    code: 'TARGET_HTTP_ERROR', message: 'Your chatbot returned HTTP 504', details: { targetStatus: 504 },
  }).kind).toBe('OTHER');
});
