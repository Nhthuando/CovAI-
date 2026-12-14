// Turns raw chatbot / AI-provider failures into a plain title + hint. The raw text is kept as `detail`.
const PROVIDERS = [
  [/generativelanguage|googleapis|GoogleGenerativeAI|gemini|API_KEY_INVALID/i, 'Gemini'],
  [/openai|gpt-[0-9o]|sk-proj/i, 'OpenAI'],
  [/anthropic|claude/i, 'Anthropic'],
];

// Whose problem an error is. "Not certain" is shown when the error alone cannot tell.
export const OWNER_LABELS = {
  COVAI: 'CovAI problem',
  SETUP: 'Setup issue',
  CHATBOT: 'Chatbot problem',
  PROVIDER: 'AI provider limit',
  UNKNOWN: 'Cause not certain',
};
const CHECK_CONNECTION = { label: 'Check connection', view: 'connect' };
const KEY_TEXT = /API[_ ]?KEY[_ ]?INVALID|api key not valid|incorrect api key|invalid[ _-]?api[ _-]?key|invalid x-api-key|authentication_error/i;
const ACCESS_TEXT = /unauthori[sz]ed|PERMISSION_DENIED|\b40[13]\b/i;
const PROVIDER_QUOTA_TEXT = /RESOURCE_EXHAUSTED|insufficient_quota|billing|credit balance|quotaMetric|quotaFailure|tokens? per min|requests? per (?:min|day)/i;
const ANTISPAM_TEXT = /\b429\b|too many (?:requests|messages|questions)|rate.?limit|anti[- ]?spam|slow down|throttl|(?:gửi|hỏi|nhắn)\s+(?:tin nhắn\s+|câu hỏi\s+)?quá\s+nhanh|wait before sending/i;

// Order matters: CovAI's own error codes come first, so its failures are never blamed on the chatbot by a keyword.
// `test` reads the whole error, `main` ignores the chatbot's log lines.
const RULES = [
  { kind: 'CANCELED', code: /^(RUN_CANCELED|USER_CANCELED)$/, title: 'The run was stopped', hint: 'It was stopped before it finished.' },
  { kind: 'INTERRUPTED', owner: 'COVAI', code: /^(WORKER_INTERRUPTED|EXECUTION_INTERRUPTED|INTERRUPTED|PREPARATION_INTERRUPTED)$/,
    title: 'CovAI was interrupted during this run',
    hint: 'This is not a problem with your chatbot. Run the evaluation again.' },
  { kind: 'QUEUE', owner: 'COVAI', code: /^(QUEUE_DELIVERY_TIMEOUT|ENQUEUE_FAILED|QUEUE_UNAVAILABLE)$/,
    title: "CovAI couldn't start this run",
    hint: 'Your chatbot was not called. Wait a minute and run the evaluation again.' },
  { kind: 'COVAI_QUOTA', owner: 'COVAI', code: /^(INSUFFICIENT_AI_QUOTA|AI_QUOTA_EXCEEDED|AI_JOB_BUDGET_EXCEEDED)$/,
    title: "You've used today's CovAI AI requests",
    hint: "This is CovAI's own daily limit, not your chatbot's key. Try again tomorrow or ask fewer questions." },
  { kind: 'BENCHMARK_OLD', owner: 'COVAI', code: /^AGENT_BENCHMARK_CHANGED$/,
    title: 'CovAI changed its grading rules since this run was queued',
    hint: 'Start a new run to use the current rules.' },
  { kind: 'EVIDENCE', owner: 'SETUP', code: /^EVIDENCE_LIMIT$/, action: { label: 'Edit questions', view: 'questions' },
    title: 'This run saved too much data',
    hint: 'Use fewer questions or ask each one fewer times.' },
  { kind: 'INTERNAL', owner: 'COVAI',
    code: /^(DATABASE_BUSY|INTERNAL_ERROR|EVALUATION_ERROR|QUOTA_REQUIRED|INVALID_LOOPBACK_LEASE|LOOPBACK_LEASE_INVALID|LOOPBACK_PORT_MISMATCH|CHATBOT_SESSION_CLEANUP_FAILED)$/,
    title: 'CovAI ran into an internal error',
    hint: 'This is not a problem with your chatbot. Try again in a minute.' },
  { kind: 'GRADER_MISSING', owner: 'COVAI', code: /^JUDGE_NOT_CONFIGURED$/,
    title: 'This CovAI server has no grading AI',
    hint: 'The server needs its own AI key before it can grade answers. Ask the person who runs CovAI to add one.' },
  { kind: 'RUN_LIMIT', owner: 'COVAI', code: /^RUN_LIMIT$/,
    title: 'Two runs are already active in this project',
    hint: 'CovAI runs at most two at a time. Wait for one to finish or cancel it.' },
  { kind: 'KEY_EXPIRED', owner: 'COVAI', code: /^EPHEMERAL_/,
    title: 'CovAI no longer has your key for this run',
    hint: 'Keys are kept in memory only and were cleared. Enter the key again and start a new run.' },
  { kind: 'KEY_MISSING', owner: 'SETUP', code: /^LLM_API_KEY_REQUIRED$/,
    title: 'Your chatbot needs an AI key to start',
    hint: 'Enter the key for the AI provider your chatbot uses.' },
  { kind: 'TOKEN_MISSING', owner: 'SETUP', code: /^(CREDENTIAL_REQUIRED|CREDENTIAL_REVOKED)$/, action: CHECK_CONNECTION,
    title: 'Your chatbot needs an access token',
    hint: 'Enter a token for a test account, or set Authentication to None if the chat route is public.' },
  { kind: 'FIELDS_MISSING', owner: 'SETUP', code: /^TARGET_FIELDS_REQUIRED$/, action: CHECK_CONNECTION,
    title: 'Some required request fields are empty',
    hint: (provider, main) => main },
  { kind: 'NO_FILES', owner: 'SETUP', code: /^(SNAPSHOT_REQUIRED|SNAPSHOT_NOT_FOUND|WORKSPACE_UNAVAILABLE)$/,
    title: "CovAI can't find your project's files",
    hint: 'Import the project again, then retry.' },
  { kind: 'NOT_DETECTED', owner: 'UNKNOWN', code: /^(MANAGED_STARTUP_UNSUPPORTED|LLM_ENV_VAR_NOT_DETECTED)$/, action: CHECK_CONNECTION,
    title: "CovAI didn't find a chatbot it can start in this project",
    hint: (provider, main) => main || 'If your chatbot is already online, connect it by its URL instead.' },
  { kind: 'START', owner: 'UNKNOWN', code: /^CHATBOT_START_FAILED$/, action: CHECK_CONNECTION,
    title: "Your project didn't start",
    hint: 'The cause can be a missing setting in your project or how CovAI starts it. The technical details show the last messages.' },
  { kind: 'KNOWLEDGE', owner: 'UNKNOWN', code: /^KNOWLEDGE_NOT_READY$/, test: /Knowledge readiness probe failed/i,
    title: "Your chatbot couldn't answer questions from your documents",
    hint: 'Make sure it loads your business documents, then run the evaluation again.' },
  // A bare 401/403 is the chatbot's own login. It is about the AI key only when the error names a provider or the key.
  { kind: 'KEY', owner: 'SETUP', match: (text, provider) => KEY_TEXT.test(text) || (provider && ACCESS_TEXT.test(text)), action: CHECK_CONNECTION,
    title: provider => `${provider || 'The AI provider'} rejected your chatbot's API key`,
    hint: provider => (provider
      ? `Your chatbot calls ${provider}, but the key it was given isn't a valid ${provider} key. Use a ${provider} API key and try again.`
      : 'Check that the key belongs to the AI provider your chatbot uses and that it is still active.') },
  { kind: 'LOGIN', owner: 'SETUP', main: /HTTP (401|403|419)\b|unauthori[sz]ed|csrf/i, action: CHECK_CONNECTION,
    title: 'Your chatbot asked CovAI to sign in',
    hint: 'The chat route needs a signed-in user. Add an access token for a test account in the connection settings.' },
  { kind: 'CHATBOT_RATE_LIMIT', owner: 'CHATBOT',
    action: { label: 'Adjust request pacing', view: 'questions' },
    match: (text, provider, code) => !provider && !PROVIDER_QUOTA_TEXT.test(text)
      && (/^(TARGET_RATE_LIMIT|TARGET_ANTISPAM_THROTTLE)$/.test(code) || ANTISPAM_TEXT.test(text)),
    title: 'Your chatbot blocked rapid test requests',
    hint: "Your chatbot's anti-spam or rate limiter blocked back-to-back questions — this is not an AI key quota issue. Run again with a 3s pause in sequential (1-by-1) mode." },
  { kind: 'QUOTA', owner: 'PROVIDER', test: /\b429\b|RESOURCE_EXHAUSTED|quota|rate.?limit|too many requests|insufficient_quota|billing|credit balance/i,
    title: "Your chatbot's AI key ran out of quota",
    hint: 'The AI provider is limiting requests for this key. Wait a few minutes or use a key with a higher limit, then try again.' },
  { kind: 'MODEL', owner: 'SETUP', test: /model[^.]{0,80}(not found|not supported|does not exist|is not available|unavailable)|model_not_found/i,
    title: "Your chatbot asked for an AI model it can't use",
    hint: "Check the model name in your chatbot's settings, or use a key that has access to that model." },
  { kind: 'ROUTE', owner: 'SETUP', main: /HTTP (404|405)\b/, action: CHECK_CONNECTION,
    title: 'CovAI called the wrong chat route',
    hint: 'Test the connection again so CovAI can find the right route, or correct it in the connection settings.' },
  { kind: 'REPLY', owner: 'SETUP', code: /^(INVALID_TARGET_JSON|INVALID_TARGET_SSE|INVALID_ANSWER_MAPPING|SESSION_UNAVAILABLE)$/, test: /did not return a usable answer/i, action: CHECK_CONNECTION,
    title: "We couldn't read your chatbot's reply",
    hint: 'Check the reply field in the connection settings.' },
  { kind: 'REJECTED', owner: 'SETUP', code: /^TARGET_REJECTED_QUESTION$/, test: /rejected the test question/i, main: /HTTP (400|422)\b/, action: CHECK_CONNECTION,
    title: "Your chatbot rejected CovAI's request format",
    hint: 'CovAI probably sent the question in the wrong field. Test the connection again so CovAI can correct it.' },
  { kind: 'TIMEOUT', owner: 'CHATBOT', code: /^(TARGET_TIMEOUT|CASE_TIMEOUT)$/, test: /timed out|ETIMEDOUT|deadline exceeded|timeout/i,
    title: 'Your chatbot took too long to answer',
    hint: 'It may be busy or stuck. Try again, or check that it is not waiting on a slow AI call.' },
  { kind: 'CONNECTION', owner: 'UNKNOWN', code: /^(TARGET_CONNECTION_ERROR|TARGET_DNS_ERROR)$/, test: /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|socket hang up|fetch failed/i, action: CHECK_CONNECTION,
    title: "We couldn't reach your chatbot",
    hint: 'Make sure it is running and that the address in the connection settings is correct.' },
  { kind: 'UNAVAILABLE', owner: 'CHATBOT', test: /\b50[0234]\b|UNAVAILABLE|overloaded|high demand|temporarily/i,
    title: 'Your chatbot is temporarily unavailable',
    hint: 'It or its AI provider returned a server error. This is usually temporary, so try again in a few minutes.' },
];
const wording = (value, ...args) => (typeof value === 'function' ? value(...args) : value);

function splitRaw(message) {
  const [main, log] = String(message || '').split(/\.?\s+Chatbot log:\s*/);
  return { main: main.trim(), log: (log || '').trim() };
}

export function explainError(input, { fallbackTitle = 'Something went wrong', fallbackHint } = {}) {
  const source = typeof input === 'string' ? { message: input } : (input || {});
  const code = typeof source.code === 'string' ? source.code : '';
  const { main, log } = splitRaw(source.message);
  const text = [code, main, log].join('\n');
  const detail = [main, log && `Chatbot log:\n${log}`].filter(Boolean).join('\n\n') || null;
  const provider = PROVIDERS.find(([pattern]) => pattern.test(text))?.[1] || null;
  const rule = RULES.find(item => item.code?.test(code) || item.test?.test(text) || item.main?.test(main) || item.match?.(text, provider, code));
  if (rule) return {
    kind: rule.kind, owner: rule.owner || null, action: rule.action || null,
    title: wording(rule.title, provider, main), hint: wording(rule.hint, provider, main), detail,
  };
  const plain = main && main.length <= 160 && !/[{}[\]<>]|Error:|\bat \S+\(/.test(main);
  const status = main.match(/HTTP (\d{3})/)?.[1];
  return {
    kind: 'OTHER',
    // A short CovAI message with its own code says which setting to change.
    owner: status ? 'CHATBOT' : plain && code && !code.startsWith('TARGET_') ? 'SETUP' : 'UNKNOWN',
    action: null,
    title: fallbackTitle,
    hint: plain ? main : status ? `Your chatbot returned an error (HTTP ${status}). See the technical details below.`
      : fallbackHint || (main ? 'See the technical details below.' : 'No error details are available.'),
    detail: plain ? null : detail,
  };
}
