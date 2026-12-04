// Turns raw chatbot / AI-provider failures into a plain title + hint. The raw text is kept as `detail`.
const PROVIDERS = [
  [/generativelanguage|googleapis|GoogleGenerativeAI|gemini|API_KEY_INVALID/i, 'Gemini'],
  [/openai|gpt-[0-9o]|sk-proj/i, 'OpenAI'],
  [/anthropic|claude/i, 'Anthropic'],
];

const RULES = [
  { kind: 'CANCELED', code: /^RUN_CANCELED$/, title: () => 'The run was stopped', hint: () => 'It was stopped before it finished.' },
  { kind: 'KNOWLEDGE', code: /^KNOWLEDGE_NOT_READY$/, test: /Knowledge readiness probe failed/i,
    title: () => "Your chatbot couldn't answer questions from your documents",
    hint: () => 'Make sure it loads your business documents, then run the evaluation again.' },
  { kind: 'KEY', test: /API[_ ]?KEY[_ ]?INVALID|api key not valid|incorrect api key|invalid[ _-]?api[ _-]?key|invalid x-api-key|authentication_error|unauthori[sz]ed|PERMISSION_DENIED|\b40[13]\b/i,
    title: provider => `${provider || 'The AI provider'} rejected your chatbot's API key`,
    hint: provider => (provider
      ? `Your chatbot calls ${provider}, but the key it was given isn't a valid ${provider} key. Use a ${provider} API key and try again.`
      : 'Check that the key belongs to the AI provider your chatbot uses and that it is still active.') },
  { kind: 'QUOTA', test: /\b429\b|RESOURCE_EXHAUSTED|quota|rate.?limit|too many requests|insufficient_quota|billing|credit balance/i,
    title: () => "Your chatbot's AI key ran out of quota",
    hint: () => 'The AI provider is limiting requests for this key. Wait a few minutes or use a key with a higher limit, then try again.' },
  { kind: 'MODEL', test: /model[^.]{0,80}(not found|not supported|does not exist|is not available|unavailable)|model_not_found/i,
    title: () => "Your chatbot asked for an AI model it can't use",
    hint: () => "Check the model name in your chatbot's settings, or use a key that has access to that model." },
  { kind: 'TIMEOUT', code: /TIMEOUT$/, test: /timed out|ETIMEDOUT|deadline exceeded|timeout/i,
    title: () => 'Your chatbot took too long to answer',
    hint: () => 'It may be busy or stuck. Try again, or check that it is not waiting on a slow AI call.' },
  { kind: 'CONNECTION', code: /^TARGET_CONNECTION_ERROR$/, test: /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|socket hang up|fetch failed/i,
    title: () => "We couldn't reach your chatbot",
    hint: () => 'Make sure it is running and that the address in the connection settings is correct.' },
  { kind: 'REPLY', code: /^(INVALID_TARGET_JSON|INVALID_ANSWER_MAPPING)$/, test: /did not return a usable answer/i,
    title: () => "We couldn't read your chatbot's reply",
    hint: () => 'Check the reply field in the connection settings.' },
  { kind: 'REJECTED', code: /^TARGET_REJECTED_QUESTION$/, test: /rejected the test question/i,
    title: () => 'Your chatbot rejected the test question',
    hint: () => 'Check the question field in the connection settings.' },
  { kind: 'UNAVAILABLE', test: /\b50[0234]\b|UNAVAILABLE|overloaded|high demand|temporarily/i,
    title: () => 'Your chatbot is temporarily unavailable',
    hint: () => 'It or its AI provider returned a server error. This is usually temporary, so try again in a few minutes.' },
];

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
  const rule = RULES.find(item => (item.code && item.code.test(code)) || (item.test && item.test.test(text)));
  if (rule) return { kind: rule.kind, title: rule.title(provider), hint: rule.hint(provider), detail };
  const plain = main && main.length <= 160 && !/[{}[\]<>]|Error:|\bat \S+\(/.test(main);
  const status = main.match(/HTTP (\d{3})/)?.[1];
  return {
    kind: 'OTHER',
    title: fallbackTitle,
    hint: plain ? main : status ? `Your chatbot returned an error (HTTP ${status}). See the technical details below.`
      : fallbackHint || (main ? 'See the technical details below.' : 'No error details are available.'),
    detail: plain ? null : detail,
  };
}
