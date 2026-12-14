const RATE_LIMIT_TEXT = /\b429\b|RESOURCE_EXHAUSTED|too many (?:requests|messages|questions)|rate.?limit|quota|anti[- ]?spam|slow down|(?:gửi|hỏi|nhắn)\s+(?:tin nhắn\s+|câu hỏi\s+)?quá\s+nhanh|wait before sending/i;
const PROVIDER_QUOTA_TEXT = /RESOURCE_EXHAUSTED|googleapis|generativelanguage|GoogleGenerativeAI|openai|anthropic|claude|gpt-[0-9o]|gemini|insufficient_quota|billing|credit balance|tokens? per min|requests? per (?:min|day)|\bRPM\b|\bTPM\b|quotaMetric|quotaFailure/i;
const PER_MINUTE = /per\s?minute|RPM\b/i;
const PER_DAY = /per\s?day|daily/i;
const QUOTA_EXHAUSTED = /limit:\s*0\b|insufficient_quota|billing (hard )?limit|billing not active/i;
const TRANSIENT_TEXT = /503|high demand|overloaded|UNAVAILABLE|temporarily|fetch failed|ECONNRESET|ECONNABORTED|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|socket hang up|other side closed|UND_ERR_|network (error|timeout)|connect timeout/i;
const ANTISPAM_REPLY_RE = /^(?:(?:error|warning|notice|system)\b[:\s-]*)?(?:you(?:'re| are) (?:sending|asking) (?:messages|questions|requests) too (?:fast|quickly)|too many (?:messages|questions|requests)(?:[,.\s!]|$)|rate[- ]?limit(?:ed| exceeded)|please (?:wait|slow down)(?:[^.\n]{0,60})(?:before (?:sending|asking)|and try again)|spam (?:detected|protection)|bạn (?:đang )?(?:gửi|hỏi|nhắn|thao tác) (?:tin nhắn |câu hỏi |yêu cầu )?(?:quá nhanh|liên tục)|vui lòng (?:đợi|chờ|nghỉ)(?:[^.\n]{0,40})(?:trước khi (?:gửi|hỏi)|rồi thử lại))/i;
const BACKOFF_MS = [20_000, 40_000, 60_000, 60_000];

function parseRetryHintMs(text = '') {
    const seconds = text.match(/"retryDelay\\*"\s*:\s*\\*"(\d+(?:\.\d+)?)s/i)
        ?? text.match(/(?:retry|try again|wait|đợi|chờ)\s+(?:after|in|sau)?\s*(\d+(?:\.\d+)?)\s*(?:s|sec|seconds?|giây)\b/i);
    const tryAgain = seconds ? null : text.match(/try again in (\d+(?:\.\d+)?)\s*(ms|s|m)\b/i);
    const unitMs = { ms: 1, s: 1000, m: 60_000 };
    return seconds ? Number(seconds[1]) * 1000
        : tryAgain ? Number(tryAgain[1]) * unitMs[tryAgain[2].toLowerCase()] : null;
}

export function classifyRateLimitSource(error) {
    if (error?.code === 'TARGET_ANTISPAM_THROTTLE') return 'CHATBOT_ANTISPAM';
    const text = [error?.message, error?.targetBody].join('\n');
    if (PROVIDER_QUOTA_TEXT.test(text)) return 'PROVIDER_QUOTA';
    if (error?.details?.targetStatus === 429 || error?.code === 'TARGET_RATE_LIMIT') return 'CHATBOT_ANTISPAM';
    return PROVIDER_QUOTA_TEXT.test(text) ? 'PROVIDER_QUOTA' : 'CHATBOT_ANTISPAM';
}

export function detectAntiSpamAnswer(answer) {
    if (typeof answer !== 'string') return { throttled: false, retryAfterMs: null };
    const trimmed = answer.trim();
    if (!trimmed || trimmed.length > 320) return { throttled: false, retryAfterMs: null };
    if (!ANTISPAM_REPLY_RE.test(trimmed)) return { throttled: false, retryAfterMs: null };
    return {
        throttled: true,
        retryAfterMs: parseRetryHintMs(trimmed),
    };
}

export function classifyTargetFailure(error) {
    const code = error?.code;
    const status = error?.details?.targetStatus;
    const text = [error?.message, error?.targetBody].join('\n');

    if (
        code === 'TARGET_RATE_LIMIT' ||
        code === 'TARGET_ANTISPAM_THROTTLE' ||
        (code === 'TARGET_HTTP_ERROR' && status >= 400 && RATE_LIMIT_TEXT.test(text))
    ) {
        const perMinute = PER_MINUTE.test(text);
        const daily = PER_DAY.test(text) || (!perMinute && QUOTA_EXHAUSTED.test(text));
        const seconds = text.match(/"retryDelay\\*"\s*:\s*\\*"(\d+(?:\.\d+)?)s/i)
            ?? text.match(/retry in (\d+(?:\.\d+)?)\s*s\b/i);
        const tryAgain = seconds ? null : text.match(/try again in (\d+(?:\.\d+)?)\s*(ms|s|m)\b/i);
        const unitMs = { ms: 1, s: 1000, m: 60_000 };
        const retryAfterMs = seconds ? Number(seconds[1]) * 1000
            : tryAgain ? Number(tryAgain[1]) * unitMs[tryAgain[2].toLowerCase()] : null;
        const quota = perMinute ? Number(text.match(/"quotaValue\\*"\s*:\s*(?:\\*")?(\d+(?:\.\d+)?)/i)?.[1]) : null;
        const intervalMs = quota > 0 ? Math.min(30_000, Math.max(250, Math.ceil(60_000 / quota * 1.15))) : null;
        return { kind: daily ? 'DAILY_QUOTA' : 'RATE_LIMIT', retryAfterMs, intervalMs };
    }

    const transient = code === 'TARGET_CONNECTION_ERROR'
        || (code === 'TARGET_HTTP_ERROR' && status >= 500 && TRANSIENT_TEXT.test(text));
    return { kind: transient ? 'TRANSIENT' : 'OTHER', retryAfterMs: null, intervalMs: null };
}

export function createTargetPacer({
    sleep,
    now = Date.now,
    initialIntervalMs = null,
    defaultIntervalMs = 4500,
    maxWaitMs = 65_000,
    maxTotalWaitMs = 15 * 60_000,
}) {
    let cooldownUntil = 0;
    let nextSlot = 0;
    let lastDispatch = -Infinity;
    let interval = Number.isFinite(initialIntervalMs) && initialIntervalMs > 0 ? initialIntervalMs : null;
    let totalWaitMs = 0;
    let dailyQuotaError = null;
    const dailyQuota = new AbortController();

    return {
        async beforeRequest(signal) {
            signal?.throwIfAborted();
            if (dailyQuotaError) throw dailyQuotaError;
            if (interval === null) return;
            const waitSignal = signal ? AbortSignal.any([signal, dailyQuota.signal]) : dailyQuota.signal;
            let slot = null;
            for (;;) {
                const time = now();
                if (slot === null || slot < cooldownUntil) slot = Math.max(time, cooldownUntil, nextSlot);
                slot = Math.max(slot, lastDispatch + interval);
                nextSlot = Math.max(nextSlot, slot + interval);
                if (slot > time) await sleep(slot - time, waitSignal);
                signal?.throwIfAborted();
                if (dailyQuotaError) throw dailyQuotaError;
                if (slot >= cooldownUntil && slot >= lastDispatch + interval) {
                    lastDispatch = Math.max(slot, now());
                    return;
                }
            }
        },
        onRateLimit({ retryAfterMs, intervalMs }, retry) {
            const time = now();
            const backoff = retryAfterMs != null ? retryAfterMs + 1500 : BACKOFF_MS[retry];
            const wait = Math.min(maxWaitMs, Math.max(2000, backoff));
            const until = Math.max(cooldownUntil, time + wait);
            const addedWait = Math.max(0, until - Math.max(cooldownUntil, time));
            if (totalWaitMs + addedWait > maxTotalWaitMs) return false;
            totalWaitMs += addedWait;
            cooldownUntil = until;
            interval = intervalMs ?? interval ?? defaultIntervalMs;
            return true;
        },
        onDailyQuota(error) {
            dailyQuotaError ??= error;
            dailyQuota.abort(dailyQuotaError);
        },
        get dailyQuotaError() { return dailyQuotaError; },
        get totalWaitMs() { return totalWaitMs; },
        get waitingUntil() { return cooldownUntil; },
        get currentIntervalMs() { return interval; },
    };
}
