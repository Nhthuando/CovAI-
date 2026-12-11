import { GoogleGenerativeAI } from '@google/generative-ai';
import { isDailyGeminiQuota } from '../../utils/geminiQuota.js';
import { getOpenAiPoolKeys, getOpenAiPoolModels, getOpenAiSlotCooldownUntil } from '../openaiPool.service.js';
import { getGeminiPoolKeys, getGeminiPoolModels, isSlotExhausted } from '../geminiPool.service.js';

/**
 * Local demos and development may reuse this server's own AI key for an imported chatbot,
 * so nobody has to paste a key into the form. The key reaches the imported project's process,
 * so this is off unless an operator opts in, and never available in production.
 */
export const serverLlmKeyEnabled = (env = process.env) =>
    env.AI_EVALUATION_USE_SERVER_LLM_KEY === 'true' && env.NODE_ENV !== 'production';

const OPENAI_VAR = /OPENAI|GPT/i;
const GEMINI_VAR = /GEMINI|GOOGLE/i;
const CUSTOM_ENDPOINT_VAR = /(?:BASE|URL|URI|HOST|ENDPOINT|PROXY)/i;

// Keys whose day quota a chatbot has used up, with the time they are tried again.
const spentUntil = new Map();
const SPENT_FOR_MS = 60 * 60 * 1000;

/** The evaluated chatbot reported that the day quota of this key is used up; the next run gets another key. */
export const markServerLlmKeySpent = (key, now = Date.now()) => { if (key) spentUntil.set(key, now + SPENT_FOR_MS); };
const isSpent = (key, now = Date.now()) => (spentUntil.get(key) || 0) > now;

/**
 * Returns a key matching the single provider the chatbot needs, or null when the caller must supply one.
 * A target that redirects traffic to a custom endpoint never receives the server key.
 */
export function resolveServerLlmKey(config, env = process.env) {
    if (!serverLlmKeyEnabled(env)) return null;
    if (Object.keys(config?.environment || {}).some(name => CUSTOM_ENDPOINT_VAR.test(name))) return null;
    const names = config?.llmEnvVars || [];
    if (!names.length) return null;
    if (names.every(name => OPENAI_VAR.test(name))) {
        const keys = getOpenAiPoolKeys(env);
        const [model] = getOpenAiPoolModels(null, env);
        // Keep the first healthy key instead of rotating: the same key lets a run reuse the warm chatbot.
        return keys.find(key => !isSpent(key) && !getOpenAiSlotCooldownUntil(key, model)) || keys[0] || null;
    }
    if (names.every(name => GEMINI_VAR.test(name))) {
        const keys = getGeminiPoolKeys(env);
        const [model] = getGeminiPoolModels(null, { env });
        return keys.find(key => !isSpent(key) && !isSlotExhausted(key, model)) || keys[0] || null;
    }
    return null;
}

const PROBE_TIMEOUT_MS = 4_000;
const probeGeminiKey = async (key, modelId) => {
    const model = new GoogleGenerativeAI(key).getGenerativeModel({ model: modelId, generationConfig: { maxOutputTokens: 1 } });
    await model.generateContent('ok', { timeout: PROBE_TIMEOUT_MS });
};

/**
 * The same key as resolveServerLlmKey, after checking that its day quota is not used up. Without this check every
 * answer of the chatbot would be an error that says nothing about the chatbot.
 */
export async function findUsableServerLlmKey(config, env = process.env, probe = probeGeminiKey) {
    const tried = new Set();
    let key = resolveServerLlmKey(config, env);
    if (!key || !getGeminiPoolKeys(env).includes(key)) return key;
    const [model] = getGeminiPoolModels(null, { env });
    while (key && !tried.has(key)) {
        tried.add(key);
        try {
            await probe(key, model);
            return key;
        } catch (error) {
            // A busy provider recovers while the chatbot starts; only a used-up day quota calls for another key.
            if (!isDailyGeminiQuota(error)) return key;
            markServerLlmKeySpent(key);
            key = resolveServerLlmKey(config, env);
        }
    }
    return key;
}
