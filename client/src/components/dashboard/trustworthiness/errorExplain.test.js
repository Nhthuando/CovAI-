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
