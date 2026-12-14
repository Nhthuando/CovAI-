import { test } from 'node:test';
import assert from 'node:assert/strict';
import { explainError } from './errorExplain.js';

test('Gemini key rejection keeps provider details out of the explanation', () => {
  const error = explainError({ code: 'TARGET_HTTP_ERROR', message: 'Your chatbot returned HTTP 500: [400 Bad Request] API key not valid. Please pass a valid API key. [{"@type":"type.googleapis.com/google.rpc.ErrorInfo","reason":"API_KEY_INVALID"}]' });
  assert.equal(error.kind, 'KEY');
  assert.ok(error.title.includes('Gemini'));
  assert.ok(error.hint.includes('Gemini API key'));
  assert.ok(error.detail.includes('API key not valid'));
});

test('OpenAI key rejection identifies the provider', () => {
  const error = explainError('Your chatbot returned HTTP 401: Incorrect API key provided: sk-proj-***. You can find your API key at https://platform.openai.com/account/api-keys.');
  assert.equal(error.kind, 'KEY');
  assert.ok(error.title.includes('OpenAI'));
});

test('quota errors inside an HTTP 500 response are recognized', () => {
  assert.equal(explainError('Your chatbot returned HTTP 500: [429 Too Many Requests] RESOURCE_EXHAUSTED').kind, 'QUOTA');
});

test('timeout codes are recognized without timeout text', () => {
  assert.equal(explainError({ code: 'TARGET_TIMEOUT', message: 'The chatbot did not answer in 30 s' }).kind, 'TIMEOUT');
});

test('connection failures are recognized', () => {
  assert.equal(explainError('connect ECONNREFUSED 127.0.0.1:3001').kind, 'CONNECTION');
});

test('temporary server failures are recognized', () => {
  assert.equal(explainError('Your chatbot returned HTTP 503: Support assistant is temporarily unavailable.').kind, 'UNAVAILABLE');
});

test('chatbot logs remain in technical details', () => {
  const error = explainError('Your chatbot returned HTTP 500: boom. Chatbot log: Error: x at foo (/app/a.js:1:1)');
  assert.equal(error.kind, 'UNAVAILABLE');
  assert.ok(!error.hint.includes('Chatbot log'));
  assert.ok(error.detail.includes('Chatbot log:\n'));
  assert.ok(error.detail.includes('/app/a.js'));
});

test('short plain messages remain readable without technical details', () => {
  const error = explainError('Profile is archived.');
  assert.equal(error.kind, 'OTHER');
  assert.equal(error.hint, 'Profile is archived.');
  assert.equal(error.detail, null);
});

test('missing errors use the supplied fallback', () => {
  const error = explainError(null, { fallbackTitle: "Couldn't connect to your chatbot", fallbackHint: 'Check the chatbot URL and test credentials.' });
  assert.equal(error.kind, 'OTHER');
  assert.equal(error.title, "Couldn't connect to your chatbot");
  assert.equal(error.hint, 'Check the chatbot URL and test credentials.');
  assert.equal(error.detail, null);
});

const owned = (code, message = '') => {
  const { kind, owner } = explainError({ code, message });
  return `${kind}/${owner}`;
};

test("CovAI's own failures are never blamed on the chatbot", () => {
  assert.equal(owned('QUEUE_DELIVERY_TIMEOUT', 'QUEUE_DELIVERY_TIMEOUT'), 'QUEUE/COVAI');
  assert.equal(owned('WORKER_INTERRUPTED', 'WORKER_INTERRUPTED'), 'INTERRUPTED/COVAI');
  assert.equal(owned('INSUFFICIENT_AI_QUOTA', 'Insufficient daily AI quota to start evaluation'), 'COVAI_QUOTA/COVAI');
  assert.equal(owned('DATABASE_BUSY', 'The database is temporarily busy'), 'INTERNAL/COVAI');
});

test('a chatbot login error is not reported as a wrong AI key', () => {
  assert.equal(owned('TARGET_HTTP_ERROR', 'Your chatbot returned HTTP 401: {"message":"Please login"}'), 'LOGIN/SETUP');
  assert.equal(owned('TARGET_HTTP_ERROR', 'Your chatbot returned HTTP 401: gemini PERMISSION_DENIED'), 'KEY/SETUP');
  assert.equal(owned('TARGET_HTTP_ERROR', 'Your chatbot returned HTTP 500: boom. Chatbot log: GET /me HTTP 401'), 'UNAVAILABLE/CHATBOT');
});

test('a wrong route or request format points back to the connection settings', () => {
  assert.equal(owned('TARGET_HTTP_ERROR', 'Your chatbot returned HTTP 400: question is required'), 'REJECTED/SETUP');
  const route = explainError({ code: 'TARGET_HTTP_ERROR', message: 'Your chatbot returned HTTP 404: Not Found' });
  assert.equal(route.kind, 'ROUTE');
  assert.equal(route.action.view, 'connect');
});

test('a project that did not start is not blamed on anyone', () => {
  assert.equal(owned('CHATBOT_START_FAILED', 'The chatbot timed out while starting'), 'START/UNKNOWN');
});

test('every CovAI validation error names an owner', () => {
  assert.equal(owned('MANAGED_STARTUP_UNSUPPORTED', 'No AI SDK or Chatbot endpoint was detected in this repository snapshot.'), 'NOT_DETECTED/UNKNOWN');
  assert.equal(owned('RUN_LIMIT', 'At most two evaluation runs can be active per project'), 'RUN_LIMIT/COVAI');
  assert.equal(owned('PROFILE_NOT_APPROVED', 'Approve the benchmark before running'), 'OTHER/SETUP');
});

test('chatbot anti-spam rate limits are separated from upstream AI provider quota', () => {
  const antiSpam = explainError({
    code: 'TARGET_RATE_LIMIT',
    message: 'Your chatbot returned HTTP 429: Too many messages sent in a short time. Please slow down.',
  });
  assert.equal(antiSpam.kind, 'CHATBOT_RATE_LIMIT');
  assert.equal(antiSpam.owner, 'CHATBOT');
  assert.equal(antiSpam.action?.view, 'questions');

  const upstreamQuota = explainError({
    code: 'TARGET_RATE_LIMIT',
    message: 'Your chatbot returned HTTP 429: [GoogleGenerativeAI Error]: [429 Too Many Requests] RESOURCE_EXHAUSTED',
  });
  assert.equal(upstreamQuota.kind, 'QUOTA');
  assert.equal(upstreamQuota.owner, 'PROVIDER');
});
