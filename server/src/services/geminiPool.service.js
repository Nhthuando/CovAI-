import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { AI_MODELS, GEMINI_MODEL_IDS, normalizeModelId } from '../../../shared/aiModels.js';
import { geminiQuotaError, isDailyGeminiQuota } from '../utils/geminiQuota.js';

function parseRetrySeconds(error) {
    const details = Array.isArray(error?.errorDetails) ? error.errorDetails : [];
    for (const detail of details) {
        if (String(detail?.['@type'] || '').endsWith('RetryInfo')) {
            const match = String(detail.retryDelay ?? '').match(/^\s*([\d.]+)\s*s?\s*$/i);
            if (match && Number.isFinite(Number(match[1]))) return Number(match[1]);
        }
    }
    const fromMessage = String(error?.message || '').match(/retry in ([\d.]+)s/i)?.[1];
    return fromMessage && Number.isFinite(Number(fromMessage)) ? Number(fromMessage) : null;
}

const DEFAULT_COOLDOWN_MS = 60_000;
const MIN_COOLDOWN_MS = 15_000;
const OVERLOAD_COOLDOWN_MS = 4_000;
const MAX_COOLDOWN_MS = 120_000;
const MAX_POOL_KEY_INDEX = 20;

const busyNotifierStorage = new AsyncLocalStorage();
const slotCooldownUntil = new Map();
const slotDailyExhausted = new Map();
let roundRobinCursor = 0;

export function withAiBusyNotifier(notifier, operation) {
    if (typeof notifier !== 'function') return operation();
    return busyNotifierStorage.run(notifier, operation);
}

export function createThrottledBusyNotifier(handler, minIntervalMs = 3000) {
    let lastSwitchAt = 0;
    return async event => {
        if (!event || typeof handler !== 'function') return;
        const now = Date.now();
        if (event.type !== 'rate_limit_wait' && now - lastSwitchAt < minIntervalMs) {
            return;
        }
        if (event.type !== 'rate_limit_wait') {
            lastSwitchAt = now;
        }
        await handler(event);
    };
}

export async function notifyAiBusy(event) {
    const notifier = busyNotifierStorage.getStore();
    if (typeof notifier !== 'function') return;
    try {
        await notifier(event);
    } catch (err) {
        console.warn('[GeminiPool] Busy notifier error:', err?.message || err);
    }
}

function fingerprintKey(apiKey) {
    return createHash('sha256').update(String(apiKey || '')).digest('hex').slice(0, 16);
}

function slotKey(apiKey, modelId) {
    return `${fingerprintKey(apiKey)}:${modelId}`;
}

export function getGeminiPoolKeys(env = process.env) {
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

    if (typeof env.GEMINI_API_KEY_POOL === 'string' && env.GEMINI_API_KEY_POOL.trim()) {
        for (const item of env.GEMINI_API_KEY_POOL.split(/[\s,;]+/)) {
            pushKey(item);
        }
    }

    for (let index = 1; index <= MAX_POOL_KEY_INDEX; index++) {
        pushKey(env[`GEMINI_POOL_KEY_${index}`]);
    }

    return keys;
}

export function hasGeminiPoolKeys(env = process.env) {
    return getGeminiPoolKeys(env).length > 0;
}

export function getGeminiPoolModels(preferredModel = null, { strictModel = false, env = process.env } = {}) {
    const normalizedPreferred = preferredModel ? normalizeModelId(preferredModel) : null;
    if (strictModel && normalizedPreferred && GEMINI_MODEL_IDS.includes(normalizedPreferred)) {
        return [normalizedPreferred];
    }

    const configuredPoolModels = typeof env.GEMINI_POOL_MODELS === 'string' && env.GEMINI_POOL_MODELS.trim()
        ? env.GEMINI_POOL_MODELS.split(/[\s,;]+/)
            .map(m => normalizeModelId(m))
            .filter(m => m && GEMINI_MODEL_IDS.includes(m))
        : [];

    const baseModels = configuredPoolModels.length > 0
        ? configuredPoolModels
        : AI_MODELS.slice(0, 2).map(model => model.id);

    const models = [];
    const pushModel = modelId => {
        if (!modelId || models.includes(modelId)) return;
        models.push(modelId);
    };

    if (configuredPoolModels.length > 0 && normalizedPreferred && !configuredPoolModels.includes(normalizedPreferred)) {
        // Explicit GEMINI_POOL_MODELS takes priority over non-pool defaults (e.g. 5-RPM 3.8-flash)
        for (const modelId of baseModels) {
            pushModel(modelId);
        }
    } else {
        if (normalizedPreferred && GEMINI_MODEL_IDS.includes(normalizedPreferred)) {
            pushModel(normalizedPreferred);
        }
        for (const modelId of baseModels) {
            pushModel(modelId);
        }
    }

    return models.length > 0 ? models : [AI_MODELS[0].id];
}

export function isSlotExhausted(apiKey, modelId, now = Date.now()) {
    const id = slotKey(apiKey, modelId);
    const blocked = slotDailyExhausted.get(id);
    if (!blocked) return null;
    if (blocked.resetAt && Date.parse(blocked.resetAt) > now) {
        return blocked;
    }
    slotDailyExhausted.delete(id);
    return null;
}

export function getSlotCooldownUntil(apiKey, modelId, now = Date.now()) {
    const id = slotKey(apiKey, modelId);
    const until = slotCooldownUntil.get(id);
    if (!until) return 0;
    if (until > now) return until;
    slotCooldownUntil.delete(id);
    return 0;
}

// Requests of the last minute per slot, and the limit per minute once the provider has named it. Knowing both keeps a
// burst from being refused: every refused request counts against the same limit and only makes the wait longer.
const MINUTE_MS = 60_000;
const slotStarts = new Map();
const slotMinuteLimit = new Map();

const recentStarts = (id, now) => {
    const starts = (slotStarts.get(id) || []).filter(at => now - at < MINUTE_MS);
    slotStarts.set(id, starts);
    return starts;
};

export function markPoolSlotUsed(apiKey, modelId, now = Date.now()) {
    const id = slotKey(apiKey, modelId);
    recentStarts(id, now).push(now);
}

const learnMinuteLimit = (modelId, error) => {
    const violation = (error?.errorDetails || []).flatMap(detail => detail?.violations || [])
        .find(item => /RequestsPerMinute/i.test(item?.quotaId || ''));
    const limit = Number.parseInt(violation?.quotaValue, 10);
    if (limit > 0) slotMinuteLimit.set(modelId, limit);
};

const isMomentaryExhaustion = error =>
    /Resource has been exhausted/i.test(String(error?.message || '')) && !error?.errorDetails?.length;

export function markPoolSlotRateLimited(apiKey, modelId, reported, env = process.env) {
    if (!apiKey || !modelId) return { daily: false, cooldownMs: 0 };
    const error = reported?.code === 'AI_QUOTA_EXCEEDED' && reported.cause ? reported.cause : reported;
    const id = slotKey(apiKey, modelId);
    learnMinuteLimit(modelId, error);
    if (isDailyGeminiQuota(error)) {
        const quotaErr = geminiQuotaError(error, modelId);
        slotDailyExhausted.set(id, quotaErr);
        return { daily: true, quotaError: quotaErr, cooldownMs: 0 };
    }
    // "Resource has been exhausted" without a named quota or a retry time is a short jam at the provider: the same key
    // answers again seconds later. Resting it for a minute emptied the whole pool within one batch.
    if (isMomentaryExhaustion(error)) {
        markPoolSlotOverloaded(apiKey, modelId);
        return { daily: false, cooldownMs: OVERLOAD_COOLDOWN_MS };
    }
    const configuredCooldown = Number.parseInt(env.GEMINI_POOL_COOLDOWN_MS || '', 10);
    const baseCooldown = Number.isFinite(configuredCooldown) && configuredCooldown > 0
        ? configuredCooldown
        : DEFAULT_COOLDOWN_MS;
    const suggestedSeconds = parseRetrySeconds(error);
    const cooldownMs = Number.isFinite(suggestedSeconds)
        ? Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, (suggestedSeconds + 1) * 1000))
        : baseCooldown;
    slotCooldownUntil.set(id, Date.now() + cooldownMs);
    return { daily: false, cooldownMs };
}

// "503 overloaded" is the state of Google's servers for a moment and says nothing about the key's quota. A full
// minute of rest for each one would leave a burst of requests without any key, so these keys rest only briefly.
export function markPoolSlotOverloaded(apiKey, modelId, cooldownMs = OVERLOAD_COOLDOWN_MS) {
    if (!apiKey || !modelId) return;
    slotCooldownUntil.set(slotKey(apiKey, modelId), Date.now() + cooldownMs);
    const failures = (modelFailures.get(modelId) || 0) + 1;
    modelFailures.set(modelId, failures);
    if (failures >= MODEL_FAILURES_BEFORE_REST) modelRestUntil.set(modelId, Date.now() + MODEL_REST_MS);
}

// A model can be down for minutes for everybody. After a few refusals in a row without any answer it is left alone
// for a while, then one refusal is enough to rest it again. The first model of a request is never left out.
const MODEL_FAILURES_BEFORE_REST = 4;
const MODEL_REST_MS = 60_000;
const modelFailures = new Map();
const modelRestUntil = new Map();

export function markPoolModelAnswered(modelId) {
    modelFailures.delete(modelId);
    modelRestUntil.delete(modelId);
}

/**
 * Builds candidate (key, model) slots in round-robin order so consecutive requests
 * spread evenly across all keys first before switching models.
 */
export function selectHealthyPoolSlots({
    keys,
    models,
    avoidModels = [],
    excludeSlotKeys = new Set(),
    now = Date.now(),
} = {}) {
    if (!Array.isArray(keys) || keys.length === 0 || !Array.isArray(models) || models.length === 0) {
        return { healthy: [], minWaitMs: 0, allDailyExhausted: false, totalSlots: 0 };
    }

    const avoidSet = new Set((avoidModels || []).filter(Boolean));
    const orderedModels = [
        ...models.filter(m => !avoidSet.has(m)),
        ...models.filter(m => avoidSet.has(m)),
    ];

    const isResting = model => model !== models[0] && (modelRestUntil.get(model) || 0) > now;
    const allSlots = [];
    const keyOffset = roundRobinCursor % keys.length;
    roundRobinCursor = (roundRobinCursor + 1) % 1_000_000;

    for (let mIdx = 0; mIdx < orderedModels.length; mIdx++) {
        const model = orderedModels[mIdx];
        for (let i = 0; i < keys.length; i++) {
            const keyIndex = (keyOffset + i) % keys.length;
            const apiKey = keys[keyIndex];
            allSlots.push({
                apiKey,
                keyIndex,
                keyLabel: `pool-key-${keyIndex + 1}`,
                model,
                id: `${fingerprintKey(apiKey)}:${model}`,
            });
        }
    }

    const healthy = [];
    let earliestCooldownUntil = Infinity;
    let nonDailySlots = 0;

    for (const slot of allSlots) {
        if (excludeSlotKeys.has(slot.id)) continue;
        if (isSlotExhausted(slot.apiKey, slot.model, now)) continue;
        nonDailySlots++;
        if (isResting(slot.model)) {
            earliestCooldownUntil = Math.min(earliestCooldownUntil, modelRestUntil.get(slot.model));
            continue;
        }
        const coolUntil = getSlotCooldownUntil(slot.apiKey, slot.model, now);
        if (coolUntil > now) {
            if (coolUntil < earliestCooldownUntil) earliestCooldownUntil = coolUntil;
            continue;
        }
        const starts = recentStarts(slot.id, now);
        if (starts.length >= (slotMinuteLimit.get(slot.model) ?? Infinity)) {
            earliestCooldownUntil = Math.min(earliestCooldownUntil, starts[0] + MINUTE_MS);
            continue;
        }
        healthy.push({ ...slot, used: starts.length });
    }
    // The least used key of a model goes first; the order of the models stays.
    healthy.sort((a, b) => orderedModels.indexOf(a.model) - orderedModels.indexOf(b.model) || a.used - b.used);

    const minWaitMs = healthy.length === 0 && Number.isFinite(earliestCooldownUntil)
        ? Math.max(1000, earliestCooldownUntil - now)
        : 0;

    return {
        healthy,
        minWaitMs,
        allDailyExhausted: nonDailySlots === 0 && allSlots.length > 0,
        totalSlots: allSlots.length,
    };
}

export function resetGeminiPoolState() {
    slotCooldownUntil.clear();
    slotDailyExhausted.clear();
    slotStarts.clear();
    modelFailures.clear();
    modelRestUntil.clear();
    slotMinuteLimit.clear();
    roundRobinCursor = 0;
}

export function isRateLimitOrBusyError(error) {
    if (!error) return false;
    const status = Number(error.status ?? error.statusCode);
    if (status === 429 || status === 503) return true;
    const message = String(error.message || '');
    return /\b(429|503)\b|RESOURCE_EXHAUSTED|quota exceeded|rate limit|Service Unavailable|high demand|overloaded|UNAVAILABLE/i.test(message);
}
