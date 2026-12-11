import { createHash } from 'node:crypto';
import { isRateLimitOrBusyError, notifyAiBusy } from './geminiPool.service.js';

const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
const DEFAULT_OPENAI_MODEL = 'gpt-4.1-mini';
const DEFAULT_COOLDOWN_MS = 60_000;
const TIMEOUT_COOLDOWN_MS = 5 * 60_000;
const EXHAUSTED_COOLDOWN_MS = 15 * 60_000;
const INVALID_KEY_COOLDOWN_MS = 30 * 60_000;
const MAX_POOL_KEY_INDEX = 10;

const slotCooldownUntil = new Map();
const modelsRequiringResponsesApi = new Set();
const modelsWithoutReasoningEffort = new Set();
const modelsWithoutTemperature = new Set();
let roundRobinCursor = 0;

function fingerprintKey(apiKey) {
    return createHash('sha256').update(String(apiKey || '')).digest('hex').slice(0, 16);
}

function slotKey(apiKey, model) {
    return `${fingerprintKey(apiKey)}:${model}`;
}

export function getOpenAiPoolKeys(env = process.env) {
    if (env.GEMINI_REQUIRE_DEDICATED_KEYS === 'true') return [];
    const seen = new Set();
    const keys = [];
    const pushKey = raw => {
        if (typeof raw !== 'string') return;
        const trimmed = raw.trim();
        if (!trimmed || seen.has(trimmed)) return;
        seen.add(trimmed);
        keys.push(trimmed);
    };

    if (typeof env.OPENAI_API_KEY_POOL === 'string' && env.OPENAI_API_KEY_POOL.trim()) {
        for (const item of env.OPENAI_API_KEY_POOL.split(/[\s,;]+/)) {
            pushKey(item);
        }
    }
    for (let index = 1; index <= MAX_POOL_KEY_INDEX; index++) {
        pushKey(env[`OPENAI_POOL_KEY_${index}`]);
    }
    if (keys.length === 0 && String(env.AI_PRIMARY_PROVIDER || '').trim().toLowerCase() === 'openai') {
        pushKey(env.OPENAI_API_KEY);
    }
    return keys;
}

export function isOpenAiPrimaryActive(env = process.env) {
    if (env.GEMINI_REQUIRE_DEDICATED_KEYS === 'true') return false;
    if (String(env.AI_PRIMARY_PROVIDER || '').trim().toLowerCase() !== 'openai') return false;
    return getOpenAiPoolKeys(env).length > 0;
}

export function getOpenAiPoolModels(requestedModel = null, env = process.env) {
    const models = [];
    const pushModel = raw => {
        if (typeof raw !== 'string') return;
        const trimmed = raw.trim();
        if (!trimmed || /^gemini-/i.test(trimmed) || models.includes(trimmed)) return;
        models.push(trimmed);
    };

    if (requestedModel && !/^gemini-/i.test(String(requestedModel).trim())) {
        pushModel(requestedModel);
    }
    if (typeof env.OPENAI_POOL_MODELS === 'string' && env.OPENAI_POOL_MODELS.trim()) {
        for (const item of env.OPENAI_POOL_MODELS.split(/[\s,;]+/)) {
            pushModel(item);
        }
    }
    pushModel(env.OPENAI_MODEL);
    if (models.length === 0) {
        models.push(DEFAULT_OPENAI_MODEL);
    }
    return models;
}

export function getOpenAiBaseUrl(env = process.env) {
    return (env.OPENAI_BASE_URL?.trim() || DEFAULT_OPENAI_BASE_URL).replace(/\/+$/, '');
}

export function getOpenAiReasoningEffort(env = process.env) {
    return env.OPENAI_REASONING_EFFORT?.trim() || '';
}

export function getOpenAiSlotCooldownUntil(apiKey, model, now = Date.now()) {
    const id = slotKey(apiKey, model);
    const until = slotCooldownUntil.get(id);
    if (!until) return 0;
    if (until > now) return until;
    slotCooldownUntil.delete(id);
    return 0;
}

export function isOpenAiPermanentOrQuotaError(error) {
    const status = Number(error?.status ?? error?.statusCode);
    const message = String(error?.message || '');
    if (status === 401 || status === 402 || status === 403) return true;
    return /insufficient_quota|exceeded your current quota|billing|account.*deactivated|invalid_api_key|incorrect api key/i.test(message);
}

export function markOpenAiSlotFailed(apiKey, model, error, env = process.env) {
    if (!apiKey || !model) return { cooldownMs: 0, permanent: false };
    const status = Number(error?.status ?? error?.statusCode);
    const message = String(error?.message || '');
    const id = slotKey(apiKey, model);

    if (status === 401 || status === 403 || /invalid_api_key|incorrect api key/i.test(message)) {
        slotCooldownUntil.set(id, Date.now() + INVALID_KEY_COOLDOWN_MS);
        return { cooldownMs: INVALID_KEY_COOLDOWN_MS, permanent: true };
    }
    if (status === 402 || /insufficient_quota|exceeded your current quota|billing/i.test(message)) {
        slotCooldownUntil.set(id, Date.now() + EXHAUSTED_COOLDOWN_MS);
        return { cooldownMs: EXHAUSTED_COOLDOWN_MS, permanent: true };
    }

    const retryAfterMs = Number(error?.retryAfterMs);
    const configured = Number.parseInt(env.OPENAI_POOL_COOLDOWN_MS || '', 10);
    const baseCooldown = Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_COOLDOWN_MS;
    // A key that timed out usually keeps timing out, and every retry burns the
    // whole request timeout (~45s) before failover. Park it longer.
    const isTimeout = error?.code === 'AI_REQUEST_TIMEOUT' || /timed out|timeout/i.test(message);
    const configuredTimeoutCooldown = Number.parseInt(env.OPENAI_POOL_TIMEOUT_COOLDOWN_MS || '', 10);
    const timeoutCooldown = Number.isFinite(configuredTimeoutCooldown) && configuredTimeoutCooldown > 0
        ? configuredTimeoutCooldown
        : TIMEOUT_COOLDOWN_MS;
    const cooldownMs = Number.isFinite(retryAfterMs) && retryAfterMs > 0
        ? Math.min(120_000, Math.max(5_000, retryAfterMs))
        : isTimeout
            ? Math.max(baseCooldown, timeoutCooldown)
            : baseCooldown;
    slotCooldownUntil.set(id, Date.now() + cooldownMs);
    return { cooldownMs, permanent: false };
}

export function selectHealthyOpenAiSlots({
    keys,
    models,
    excludeSlotKeys = new Set(),
    now = Date.now(),
} = {}) {
    if (!Array.isArray(keys) || keys.length === 0 || !Array.isArray(models) || models.length === 0) {
        return { healthy: [], minWaitMs: 0, totalSlots: 0 };
    }

    const allSlots = [];
    const keyOffset = roundRobinCursor % keys.length;
    roundRobinCursor = (roundRobinCursor + 1) % 1_000_000;

    for (const model of models) {
        for (let i = 0; i < keys.length; i++) {
            const keyIndex = (keyOffset + i) % keys.length;
            const apiKey = keys[keyIndex];
            allSlots.push({
                apiKey,
                keyIndex,
                keyLabel: `openai-key-${keyIndex + 1}`,
                model,
                id: `${fingerprintKey(apiKey)}:${model}`,
            });
        }
    }

    const healthy = [];
    let earliestCooldownUntil = Infinity;

    for (const slot of allSlots) {
        if (excludeSlotKeys.has(slot.id)) continue;
        const coolUntil = getOpenAiSlotCooldownUntil(slot.apiKey, slot.model, now);
        if (coolUntil > now) {
            if (coolUntil < earliestCooldownUntil) earliestCooldownUntil = coolUntil;
            continue;
        }
        healthy.push(slot);
    }

    const minWaitMs = healthy.length === 0 && Number.isFinite(earliestCooldownUntil)
        ? Math.max(1000, earliestCooldownUntil - now)
        : 0;

    return { healthy, minWaitMs, totalSlots: allSlots.length };
}

export function isOpenAiFailoverEligibleError(error) {
    if (!error) return false;
    if (error.name === 'AbortError' || error.code === 'AI_JOB_BUDGET_EXCEEDED' || error.code === 'AI_APP_QUOTA_EXCEEDED' || error.code === 'JUDGE_CANCELED') {
        return false;
    }
    if (error.code === 'AI_REQUEST_TIMEOUT') return true;
    if (isRateLimitOrBusyError(error) || isOpenAiPermanentOrQuotaError(error)) return true;
    const status = Number(error.status ?? error.statusCode);
    if (status === 404 || status >= 500) return true;
    const message = String(error.message || '');
    return /fetch failed|network|socket|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|UND_ERR|other side closed|timed out|timeout/i.test(message);
}

function redactKey(text, apiKey) {
    const raw = String(text || '');
    return (apiKey ? raw.replaceAll(apiKey, '[redacted]') : raw).replace(/\s+/g, ' ').slice(0, 300);
}

function responseRequestId(response) {
    return response?.headers?.get?.('x-request-id') || response?.headers?.get?.('request-id') || null;
}

function responseProcessingMs(response) {
    const raw = response?.headers?.get?.('openai-processing-ms');
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
}

function buildOpenAiHttpError({ response, detail, model, endpoint, apiKey }) {
    const requestId = responseRequestId(response);
    const error = Object.assign(
        new Error(`OpenAI HTTP ${response.status}: ${redactKey(detail, apiKey)}`),
        {
            status: response.status,
            retryAfterMs: Number.isFinite(Number(response.headers?.get?.('retry-after')))
                ? Number(response.headers.get('retry-after')) * 1000
                : undefined,
            provider: 'openai',
            model,
            endpoint,
            requestId,
            processingMs: responseProcessingMs(response),
        },
    );
    return error;
}

function buildInstructionText(systemInstruction, { wantsJson, responseSchema } = {}) {
    const parts = [];
    if (systemInstruction && String(systemInstruction).trim()) {
        parts.push(String(systemInstruction).trim());
    }
    if (wantsJson) {
        parts.push('Return ONLY valid JSON.');
    }
    if (responseSchema) {
        parts.push(`Strictly match this JSON schema:\n${JSON.stringify(responseSchema)}`);
    }
    return parts.join('\n\n');
}

function parseResponsesOutputText(json) {
    if (typeof json?.output_text === 'string' && json.output_text.trim()) {
        return json.output_text;
    }
    const chunks = [];
    for (const item of json?.output || []) {
        if (Array.isArray(item?.content)) {
            for (const part of item.content) {
                if (typeof part?.text === 'string') {
                    chunks.push(part.text);
                }
            }
        }
    }
    return chunks.join('');
}

function normalizeUsage(rawUsage) {
    if (!rawUsage || typeof rawUsage !== 'object') return null;
    const promptTokenCount = rawUsage.prompt_tokens ?? rawUsage.input_tokens ?? 0;
    const candidatesTokenCount = rawUsage.completion_tokens ?? rawUsage.output_tokens ?? 0;
    const totalTokenCount = rawUsage.total_tokens ?? (promptTokenCount + candidatesTokenCount);
    return {
        promptTokenCount,
        candidatesTokenCount,
        totalTokenCount,
    };
}

/**
 * Calls OpenAI Chat Completions (automatically switching to OpenAI Responses API
 * for Codex / Responses-only models) and normalizes output to CovAI's internal format.
 */
export async function invokeOpenAiModel({
    apiKey,
    model,
    baseUrl = getOpenAiBaseUrl(),
    prompt,
    images = [],
    systemInstruction = null,
    maxOutputTokens = 8192,
    temperature,
    responseMimeType,
    responseSchema,
    reasoningEffort = getOpenAiReasoningEffort(),
    signal,
    fetchImpl = fetch,
}) {
    const wantsJson = responseMimeType === 'application/json' || Boolean(responseSchema);
    const fullSystem = buildInstructionText(systemInstruction, { wantsJson, responseSchema });
    const promptText = typeof prompt === 'string' ? prompt : JSON.stringify(prompt);
    const hasImages = Array.isArray(images) && images.some(img => img?.data);
    const apiMode = String(process.env.OPENAI_API_MODE || '').trim().toLowerCase();
    let useResponses = apiMode === 'responses' || modelsRequiringResponsesApi.has(model);

    const buildUserContent = forResponses => {
        if (!hasImages) return promptText;
        const items = [];
        for (const img of images) {
            if (!img?.data) continue;
            const url = img.data.includes(';base64,')
                ? img.data
                : `data:${img.mimeType || 'image/png'};base64,${img.data}`;
            if (forResponses) {
                items.push({ type: 'input_image', image_url: url });
            } else {
                items.push({ type: 'image_url', image_url: { url } });
            }
        }
        items.push({ type: forResponses ? 'input_text' : 'text', text: promptText });
        return items;
    };

    const sendChatCompletions = async () => {
        const messages = [];
        if (fullSystem) messages.push({ role: 'system', content: fullSystem });
        messages.push({ role: 'user', content: buildUserContent(false) });

        const body = {
            model,
            messages,
            max_completion_tokens: maxOutputTokens,
            ...(wantsJson ? { response_format: { type: 'json_object' } } : {}),
            ...(Number.isFinite(temperature) && !modelsWithoutTemperature.has(model) ? { temperature } : {}),
            ...(reasoningEffort && reasoningEffort !== 'none' && !modelsWithoutReasoningEffort.has(model)
                ? { reasoning_effort: reasoningEffort }
                : {}),
        };

        while (true) {
            const response = await fetchImpl(`${baseUrl}/chat/completions`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify(body),
                signal,
            });
            if (response.ok) {
                const json = await response.json();
                const choice = json?.choices?.[0];
                return {
                    text: choice?.message?.content || '',
                    actualModel: `openai/${json?.model || model}`,
                    requestId: responseRequestId(response),
                    usage: normalizeUsage(json?.usage),
                    finishReason: choice?.finish_reason === 'length' ? 'MAX_TOKENS' : (choice?.finish_reason || null),
                };
            }

            const rawErr = await response.text();
            let detail = rawErr;
            try {
                detail = JSON.parse(rawErr)?.error?.message || rawErr;
            } catch {
                // Keep plain error text
            }

            if ((response.status === 404 || response.status === 400)
                && /not a chat model|v1\/responses|responses endpoint|does not support chat completions/i.test(detail)) {
                modelsRequiringResponsesApi.add(model);
                useResponses = true;
                return null;
            }
            if (response.status === 400 && body.reasoning_effort && /reasoning_effort/i.test(detail)) {
                modelsWithoutReasoningEffort.add(model);
                delete body.reasoning_effort;
                continue;
            }
            if (response.status === 400 && body.temperature !== undefined && /temperature/i.test(detail)) {
                modelsWithoutTemperature.add(model);
                delete body.temperature;
                continue;
            }
            if (response.status === 400 && body.max_completion_tokens !== undefined && /max_completion_tokens/i.test(detail)) {
                body.max_tokens = body.max_completion_tokens;
                delete body.max_completion_tokens;
                continue;
            }

            throw buildOpenAiHttpError({
                response,
                detail,
                model,
                endpoint: `${baseUrl}/chat/completions`,
                apiKey,
            });
        }
    };

    const sendResponsesApi = async () => {
        const body = {
            model,
            ...(fullSystem ? { instructions: fullSystem } : {}),
            input: [{ role: 'user', content: buildUserContent(true) }],
            max_output_tokens: maxOutputTokens,
            ...(wantsJson ? { text: { format: { type: 'json_object' } } } : {}),
            ...(Number.isFinite(temperature) && !modelsWithoutTemperature.has(model) ? { temperature } : {}),
            ...(reasoningEffort && reasoningEffort !== 'none' && !modelsWithoutReasoningEffort.has(model)
                ? { reasoning: { effort: reasoningEffort } }
                : {}),
        };

        while (true) {
            const response = await fetchImpl(`${baseUrl}/responses`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${apiKey}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify(body),
                signal,
            });
            if (response.ok) {
                const json = await response.json();
                return {
                    text: parseResponsesOutputText(json),
                    actualModel: `openai/${json?.model || model}`,
                    requestId: responseRequestId(response),
                    usage: normalizeUsage(json?.usage),
                    finishReason: json?.incomplete_details?.reason === 'max_output_tokens' ? 'MAX_TOKENS' : (json?.status || null),
                };
            }

            const rawErr = await response.text();
            let detail = rawErr;
            try {
                detail = JSON.parse(rawErr)?.error?.message || rawErr;
            } catch {
                // Keep plain error text
            }

            if (response.status === 400 && body.reasoning && /reasoning/i.test(detail)) {
                modelsWithoutReasoningEffort.add(model);
                delete body.reasoning;
                continue;
            }
            if (response.status === 400 && body.temperature !== undefined && /temperature/i.test(detail)) {
                modelsWithoutTemperature.add(model);
                delete body.temperature;
                continue;
            }

            throw buildOpenAiHttpError({
                response,
                detail,
                model,
                endpoint: `${baseUrl}/responses`,
                apiKey,
            });
        }
    };

    if (!useResponses) {
        const chatResult = await sendChatCompletions();
        if (chatResult) return chatResult;
    }
    return sendResponsesApi();
}

export async function notifyOpenAiFailover({ fromSlot, nextSlot, error, fallbackToGemini = false }) {
    const status = Number(error?.status ?? error?.statusCode);
    const reason = isOpenAiPermanentOrQuotaError(error)
        ? 'quota/auth limit'
        : status === 429
            ? 'rate limit reached'
            : error?.code === 'AI_REQUEST_TIMEOUT'
                ? 'request timeout'
                : 'provider busy';

    if (fallbackToGemini) {
        const msg = `Primary AI (OpenAI) is unavailable (${reason}). Falling back to Gemini key pool — this may take extra time.`;
        console.warn(`[OpenAIPool] ${msg}`);
        await notifyAiBusy({
            type: 'rate_limit_switch',
            from: fromSlot ? `${fromSlot.keyLabel}:${fromSlot.model}` : 'openai',
            to: 'gemini-pool',
            message: msg,
        });
        return;
    }

    if (nextSlot) {
        const msg = `Primary AI (${fromSlot.keyLabel}) hit ${reason}. Switching to ${nextSlot.keyLabel} (${nextSlot.model}) — this may take extra time.`;
        console.warn(`[OpenAIPool] ${fromSlot.keyLabel}:${fromSlot.model} ${reason}; switching to ${nextSlot.keyLabel}:${nextSlot.model}`);
        await notifyAiBusy({
            type: 'rate_limit_switch',
            from: `${fromSlot.keyLabel}:${fromSlot.model}`,
            to: `${nextSlot.keyLabel}:${nextSlot.model}`,
            message: msg,
        });
    }
}

export function resetOpenAiPoolState() {
    slotCooldownUntil.clear();
    modelsRequiringResponsesApi.clear();
    modelsWithoutReasoningEffort.clear();
    modelsWithoutTemperature.clear();
    roundRobinCursor = 0;
}
