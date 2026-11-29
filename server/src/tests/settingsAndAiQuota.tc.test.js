import { jest } from '@jest/globals';
import {
    getAiQuotasSnapshot,
    recordGeminiTokenUsage,
    recordGeminiRateLimit,
    resetAiQuotas,
    updateQuotaLimit,
    maskApiKey,
    getTodayDateString,
} from '../services/geminiTokenTracker.service.js';
import {
    getAiQuotas,
    resetAiQuotasEndpoint,
    updateAiQuotaLimitEndpoint,
} from '../controllers/aiQuotaSettings.controller.js';
import {
    reserveAiQuota,
    consumeAiQuota,
    releaseAiQuota,
} from '../services/aiQuota.service.js';
import {
    nextMidnight,
    isDailyGeminiQuota,
    geminiQuotaError,
} from '../utils/geminiQuota.js';
import {
    createAiJobBudget,
    withAiJobBudget,
    currentAiJobBudget,
} from '../services/aiJobBudget.service.js';
import { meValid } from '../validators/user.validation.js';
import { setProjectEvaluationEnabled } from '../services/aiEvaluation/management.service.js';

const makeRes = () => {
    const res = { statusCode: 200, body: null };
    res.status = jest.fn((code) => { res.statusCode = code; return res; });
    res.json = jest.fn((payload) => { res.body = payload; return res; });
    return res;
};

describe('TC_QUO_01..TC_QUO_17 — Settings & AI Quota Validation Deep Verification', () => {
    const savedEnv = {};

    beforeEach(() => {
        for (const k of ['GEMINI_API_KEY', 'GEMINI_KEY_UNIT_TEST', 'GEMINI_KEY_INTEGRATION_TEST', 'GEMINI_KEY_E2E_TEST', 'GEMINI_KEY_CHATBOX', 'GEMINI_DEFAULT_TOKEN_QUOTA']) {
            savedEnv[k] = process.env[k];
        }
        process.env.GEMINI_API_KEY = 'AIzaSyFallbackKey1234567890';
        process.env.GEMINI_KEY_UNIT_TEST = 'AIzaSyDedicatedUnitKey987654';
        delete process.env.GEMINI_KEY_INTEGRATION_TEST;
        delete process.env.GEMINI_KEY_E2E_TEST;
        delete process.env.GEMINI_KEY_CHATBOX;
        delete process.env.GEMINI_DEFAULT_TOKEN_QUOTA;
        resetAiQuotas(null, true);
    });

    afterEach(() => {
        for (const [k, v] of Object.entries(savedEnv)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        resetAiQuotas(null, true);
    });

    test('TC_QUO_01: GET /api/settings/ai-quotas returns 4 channels, masked keys, and pool summary without raw key leaks', async () => {
        const res = makeRes();
        await getAiQuotas({ user: { id: 'u1' } }, res);

        expect(res.statusCode).toBe(200);
        expect(res.body.success).toBe(true);
        const { summary, channels } = res.body.data;
        expect(channels).toHaveLength(4);
        expect(channels.map(c => c.channelId)).toEqual(['UNIT_TEST', 'INTEGRATION_TEST', 'E2E_TEST', 'CHATBOX']);
        expect(summary.totalDistinctActiveKeys).toBe(2); // 1 dedicated + 1 shared fallback
        expect(summary.totalQuotaPool).toBe(2_000_000);
        expect(JSON.stringify(res.body)).not.toContain('AIzaSyFallbackKey1234567890');
        expect(JSON.stringify(res.body)).not.toContain('AIzaSyDedicatedUnitKey987654');
        expect(maskApiKey('AIzaSyDedicatedUnitKey987654')).toBe('AIzaSy...7654');
    });

    test('TC_QUO_02: recordGeminiTokenUsage tracks exact metadata, char/4 fallback, shared-key pool, and broadcasts WebSocket', () => {
        const emitted = [];
        const prevIo = global.io;
        global.io = { emit: (ev, data) => emitted.push({ ev, data }) };
        try {
            recordGeminiTokenUsage({
                taskType: 'UNIT_TEST',
                modelName: 'gemini-2.5-flash',
                usageMetadata: { promptTokenCount: 1200, candidatesTokenCount: 800, totalTokenCount: 2000 },
            });
            // Fallback char/4 estimation on CHATBOX (shares fallback key with INTEGRATION_TEST & E2E_TEST)
            recordGeminiTokenUsage({
                taskType: 'CHATBOX',
                modelName: 'gemini-2.5-flash-lite',
                promptText: 'A'.repeat(400),
                responseText: 'B'.repeat(200),
            });

            const snap = getAiQuotasSnapshot();
            const unit = snap.channels.find(c => c.channelId === 'UNIT_TEST');
            const chat = snap.channels.find(c => c.channelId === 'CHATBOX');
            const integ = snap.channels.find(c => c.channelId === 'INTEGRATION_TEST');

            expect(unit.channelUsedTokens).toMatchObject({ inputTokens: 1200, outputTokens: 800, totalTokens: 2000, requestCount: 1 });
            expect(chat.channelUsedTokens).toMatchObject({ inputTokens: 100, outputTokens: 50, totalTokens: 150, requestCount: 1 });
            // Shared key pooling: INTEGRATION_TEST effectiveUsedTokens reflects CHATBOX usage on same fallback key
            expect(integ.sharedWithChannels).toContain('CHATBOX');
            expect(integ.effectiveUsedTokens).toBe(150);
            expect(emitted.some(e => e.ev === 'ai_quotas:updated')).toBe(true);
        } finally {
            global.io = prevIo;
        }
    });

    test('TC_QUO_03: Rate limit status escalation (MISSING_KEY, RATE_LIMITED, WARNING >=80%) and recovery on next call', () => {
        // Trigger 429 rate limit on UNIT_TEST
        recordGeminiRateLimit({
            taskType: 'UNIT_TEST',
            error: { message: '429 Too Many Requests retry in 30s' },
        });
        let unit = getAiQuotasSnapshot().channels.find(c => c.channelId === 'UNIT_TEST');
        expect(unit.status).toBe('RATE_LIMITED');
        expect(unit.last429At).toBeTruthy();

        // Successful call clears rate limit; 85% usage triggers WARNING
        updateQuotaLimit('UNIT_TEST', 10_000);
        recordGeminiTokenUsage({
            taskType: 'UNIT_TEST',
            usageMetadata: { promptTokenCount: 5000, candidatesTokenCount: 3500, totalTokenCount: 8500 },
        });
        unit = getAiQuotasSnapshot().channels.find(c => c.channelId === 'UNIT_TEST');
        expect(unit.status).toBe('WARNING');
        expect(unit.usagePercent).toBe(85);

        // Missing key -> MISSING_KEY
        delete process.env.GEMINI_API_KEY;
        delete process.env.GEMINI_KEY_UNIT_TEST;
        unit = getAiQuotasSnapshot().channels.find(c => c.channelId === 'UNIT_TEST');
        expect(unit.status).toBe('MISSING_KEY');
    });

    test('TC_QUO_04: PATCH /api/settings/ai-quotas/limit validates bounds [10,000 .. 100,000,000] and syncs shared channels', async () => {
        // Missing channelId -> 400
        let res = makeRes();
        await updateAiQuotaLimitEndpoint({ body: { quotaLimit: 50000 } }, res);
        expect(res.statusCode).toBe(400);

        // Below minimum (9,999) -> 400
        res = makeRes();
        await updateAiQuotaLimitEndpoint({ body: { channelId: 'UNIT_TEST', quotaLimit: 9999 } }, res);
        expect(res.statusCode).toBe(400);

        // Above maximum (100,000,001) -> 400
        res = makeRes();
        await updateAiQuotaLimitEndpoint({ body: { channelId: 'UNIT_TEST', quotaLimit: 100_000_001 } }, res);
        expect(res.statusCode).toBe(400);

        // NaN -> 400
        res = makeRes();
        await updateAiQuotaLimitEndpoint({ body: { channelId: 'UNIT_TEST', quotaLimit: 'not-a-num' } }, res);
        expect(res.statusCode).toBe(400);

        // Valid min boundary (10,000) on shared fallback channel CHATBOX syncs INTEGRATION_TEST & E2E_TEST
        res = makeRes();
        await updateAiQuotaLimitEndpoint({ body: { channelId: 'CHATBOX', quotaLimit: 10_000 } }, res);
        expect(res.statusCode).toBe(200);
        expect(res.body.data.channels.find(c => c.channelId === 'CHATBOX').quotaLimit).toBe(10_000);
        expect(res.body.data.channels.find(c => c.channelId === 'INTEGRATION_TEST').quotaLimit).toBe(10_000);

        // Valid max boundary (100,000,000)
        res = makeRes();
        await updateAiQuotaLimitEndpoint({ body: { channelId: 'UNIT_TEST', quotaLimit: 100_000_000 } }, res);
        expect(res.statusCode).toBe(200);
        expect(res.body.data.channels.find(c => c.channelId === 'UNIT_TEST').quotaLimit).toBe(100_000_000);
    });

    test('TC_QUO_05: Edge Case — Unknown channelId in PATCH /limit and POST /reset must return 400 (not silently mutate INTEGRATION_TEST)', async () => {
        // Record tokens on INTEGRATION_TEST so we can detect silent mutation/reset!
        recordGeminiTokenUsage({
            taskType: 'INTEGRATION_TEST',
            usageMetadata: { promptTokenCount: 500, candidatesTokenCount: 500, totalTokenCount: 1000 },
        });
        const beforeLimit = getAiQuotasSnapshot().channels.find(c => c.channelId === 'INTEGRATION_TEST').quotaLimit;

        const resLimit = makeRes();
        await updateAiQuotaLimitEndpoint({ body: { channelId: 'UNKNOWN_BOGUS_CHANNEL', quotaLimit: 25_000 } }, resLimit);
        expect(resLimit.statusCode).toBe(400);
        expect(getAiQuotasSnapshot().channels.find(c => c.channelId === 'INTEGRATION_TEST').quotaLimit).toBe(beforeLimit);

        const resReset = makeRes();
        await resetAiQuotasEndpoint({ body: { channelId: 'UNKNOWN_BOGUS_CHANNEL' } }, resReset);
        expect(resReset.statusCode).toBe(400);
        expect(getAiQuotasSnapshot().channels.find(c => c.channelId === 'INTEGRATION_TEST').channelUsedTokens.totalTokens).toBe(1000);
    });

    test('TC_QUO_06: Edge Case — Fractional float quotaLimit (10000.75) must be rejected as non-integer token count', async () => {
        const res = makeRes();
        await updateAiQuotaLimitEndpoint({ body: { channelId: 'UNIT_TEST', quotaLimit: 10000.75 } }, res);
        expect(res.statusCode).toBe(400);
    });

    test('TC_QUO_07: POST /api/settings/ai-quotas/reset resets single shared channel, resets all, and resetLimits restores shared key limit', async () => {
        recordGeminiTokenUsage({ taskType: 'CHATBOX', usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 100, totalTokenCount: 200 } });
        recordGeminiTokenUsage({ taskType: 'INTEGRATION_TEST', usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 200, totalTokenCount: 500 } });

        // Reset CHATBOX only -> INTEGRATION_TEST keeps 500
        const resSingle = makeRes();
        await resetAiQuotasEndpoint({ body: { channelId: 'CHATBOX' } }, resSingle);
        expect(resSingle.statusCode).toBe(200);
        expect(resSingle.body.data.channels.find(c => c.channelId === 'CHATBOX').channelUsedTokens.totalTokens).toBe(0);
        expect(resSingle.body.data.channels.find(c => c.channelId === 'INTEGRATION_TEST').channelUsedTokens.totalTokens).toBe(500);
        expect(resSingle.body.data.channels.find(c => c.channelId === 'INTEGRATION_TEST').effectiveUsedTokens).toBe(500);

        // Reset all
        const resAll = makeRes();
        await resetAiQuotasEndpoint({ body: {} }, resAll);
        expect(resAll.statusCode).toBe(200);
        expect(resAll.body.data.summary.totalEffectiveUsedTokens).toBe(0);

        // Lower shared key limit then call resetAiQuotas(null, true) -> must restore default 1,000,000 limit on shared keys too!
        updateQuotaLimit('CHATBOX', 25_000);
        const afterResetLimits = resetAiQuotas(null, true);
        expect(afterResetLimits.channels.find(c => c.channelId === 'CHATBOX').quotaLimit).toBe(1_000_000);
    });

    test('TC_QUO_08: Atomic daily request quota reservation (reserveAiQuota, consumeAiQuota) and idempotency', async () => {
        const today = getTodayDateString();
        const userRow = { id: 'u1', aiUsageDate: today, aiUsageCount: 5 };
        const reservations = new Map();
        const mockDb = {
            $transaction: jest.fn(async (fn) => fn(mockDb)),
            $queryRaw: jest.fn().mockResolvedValue([{ id: 'u1' }]),
            user: {
                findUnique: jest.fn(async () => ({ ...userRow })),
                update: jest.fn(async ({ data }) => { Object.assign(userRow, data); return userRow; }),
            },
            aiQuotaReservation: {
                findUnique: jest.fn(async ({ where }) => reservations.get(where.userId_requestKey.requestKey) || null),
                create: jest.fn(async ({ data }) => {
                    const row = { id: `res-${reservations.size + 1}`, ...data };
                    reservations.set(data.requestKey, row);
                    return row;
                }),
                updateMany: jest.fn(async ({ where, data }) => {
                    for (const row of reservations.values()) {
                        if (row.id === where.id && row.status === where.status) {
                            row.status = data.status;
                            return { count: 1 };
                        }
                    }
                    return { count: 0 };
                }),
            },
        };

        const r1 = await reserveAiQuota({ userId: 'u1', requestKey: 'req-abc' }, mockDb);
        expect(userRow.aiUsageCount).toBe(6);
        // Retry with same requestKey -> idempotent, NO double increment!
        const r2 = await reserveAiQuota({ userId: 'u1', requestKey: 'req-abc' }, mockDb);
        expect(r2.id).toBe(r1.id);
        expect(userRow.aiUsageCount).toBe(6);

        await consumeAiQuota(r1.id, mockDb);
        expect(reservations.get('req-abc').status).toBe('CONSUMED');
    });

    test('TC_QUO_09: Daily request quota exhaustion throws 429 AI_APP_QUOTA_EXCEEDED and rolls over cleanly on a new day', async () => {
        const today = getTodayDateString();
        const userRow = { id: 'u1', aiUsageDate: today, aiUsageCount: 50 };
        const mockDb = {
            $transaction: jest.fn(async (fn) => fn(mockDb)),
            $queryRaw: jest.fn().mockResolvedValue([{ id: 'u1' }]),
            user: {
                findUnique: jest.fn(async () => ({ ...userRow })),
                update: jest.fn(async ({ data }) => { Object.assign(userRow, data); return userRow; }),
            },
            aiQuotaReservation: {
                findUnique: jest.fn().mockResolvedValue(null),
                create: jest.fn(async ({ data }) => ({ id: 'res-new', ...data })),
            },
        };

        await expect(reserveAiQuota({ userId: 'u1', requestKey: 'req-51' }, mockDb))
            .rejects.toMatchObject({ statusCode: 429, code: 'AI_APP_QUOTA_EXCEEDED', quotaPeriod: 'day' });

        // Next day rollover -> resets aiUsageCount to 1!
        userRow.aiUsageDate = '2020-01-01';
        const rolled = await reserveAiQuota({ userId: 'u1', requestKey: 'req-day2' }, mockDb);
        expect(rolled.status).toBe('RESERVED');
        expect(userRow.aiUsageCount).toBe(1);
        expect(userRow.aiUsageDate).toBe(today);
    });

    test('TC_QUO_10: releaseAiQuota refunds RESERVED slot once and refuses to refund CONSUMED reservations', async () => {
        const today = getTodayDateString();
        const userRow = { id: 'u1', aiUsageDate: today, aiUsageCount: 10 };
        const resMap = {
            'res-r': { id: 'res-r', userId: 'u1', usageDate: today, status: 'RESERVED' },
            'res-c': { id: 'res-c', userId: 'u1', usageDate: today, status: 'CONSUMED' },
        };
        const mockDb = {
            $transaction: jest.fn(async (fn) => fn(mockDb)),
            $queryRaw: jest.fn().mockResolvedValue([{ id: 'u1' }]),
            aiQuotaReservation: {
                findUnique: jest.fn(async ({ where }) => resMap[where.id] || null),
                updateMany: jest.fn(async ({ where, data }) => {
                    const row = resMap[where.id];
                    if (row && row.status === where.status) { row.status = data.status; return { count: 1 }; }
                    return { count: 0 };
                }),
            },
            user: {
                updateMany: jest.fn(async ({ data }) => { userRow.aiUsageCount -= data.aiUsageCount.decrement; return { count: 1 }; }),
            },
        };

        await releaseAiQuota('res-r', mockDb);
        expect(userRow.aiUsageCount).toBe(9);
        // Double release is idempotent (no second decrement)
        await releaseAiQuota('res-r', mockDb);
        expect(userRow.aiUsageCount).toBe(9);
        // Releasing CONSUMED does nothing
        await releaseAiQuota('res-c', mockDb);
        expect(userRow.aiUsageCount).toBe(9);
    });

    test('TC_QUO_11: geminiQuotaError distinguishes daily LA midnight reset vs transient retryDelay vs missing reset hint', () => {
        const now = new Date('2026-11-29T12:00:00.000Z');
        const dailyErr = geminiQuotaError({ message: 'Quota exceeded for GenerateRequestsPerDay' }, 'gemini-2.5-flash', now);
        expect(dailyErr).toMatchObject({ statusCode: 429, code: 'AI_QUOTA_EXCEEDED', quotaPeriod: 'day' });
        expect(dailyErr.resetAt).toBe(nextMidnight('America/Los_Angeles', now).toISOString());
        expect(isDailyGeminiQuota({ message: 'GenerateRequestsPerDay' })).toBe(true);

        const retryErr = geminiQuotaError({
            message: 'Rate limit exceeded',
            errorDetails: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '32s' }],
        }, 'gemini-2.5-flash', now);
        expect(retryErr).toMatchObject({ statusCode: 429, code: 'AI_QUOTA_EXCEEDED', quotaPeriod: 'unknown', resetAt: null });
        expect(retryErr.retryAt).toBe(new Date(now.getTime() + 32_000).toISOString());

        const bareErr = geminiQuotaError({ message: '429 Resource exhausted' }, 'gemini-2.5-flash', now);
        expect(bareErr.resetAt).toBeNull();
        expect(bareErr.retryAt).toBeNull();
        expect(bareErr.message).toMatch(/has not supplied a reset time/i);
    });

    test('TC_QUO_12: Edge Case — GET /api/users/ai-quota returns today usageDate after daily rollover and 404 when user is missing', async () => {
        const prisma = (await import('../config/prisma.js')).default;
        const { getQuota } = await import('../controllers/user.controller.js');
        const today = getTodayDateString();

        // 12a: User last used AI yesterday -> usedToday resets to 0, usageDate should reflect TODAY (not stale yesterday)
        const spy = jest.spyOn(prisma.user, 'findUnique').mockResolvedValueOnce({
            id: 'u1', name: 'Test', email: 't@t.com', aiUsageDate: '2020-01-01', aiUsageCount: 45, aiTokenUsage: 9000,
            githubOAuthScopes: null, passwordHash: 'x', createdAt: new Date(), updatedAt: new Date(),
        });
        try {
            const res = makeRes();
            await getQuota({ user: { id: 'u1' } }, res);
            expect(res.statusCode).toBe(200);
            expect(res.body.usedToday).toBe(0);
            expect(res.body.remainingRequests).toBe(50);
            expect(res.body.usageDate).toBe(today);
        } finally {
            spy.mockRestore();
        }

        // 12b: Missing user -> should return 404 (like me() and update()), NOT 500!
        const spyMissing = jest.spyOn(prisma.user, 'findUnique').mockResolvedValueOnce(null);
        try {
            const res404 = makeRes();
            await getQuota({ user: { id: 'missing-u' } }, res404);
            expect(res404.statusCode).toBe(404);
        } finally {
            spyMissing.mockRestore();
        }
    });

    test('TC_QUO_13: Per-job AI request budget enforces maxRequests (422), abort (409), and incomplete token accounting', async () => {
        const controller = new AbortController();
        const budget = createAiJobBudget({ maxRequests: 2, signal: controller.signal });

        await withAiJobBudget(budget, async () => {
            expect(currentAiJobBudget()).toBe(budget);
            await budget.beforeRequest();
            await budget.record({ promptTokenCount: 100, candidatesTokenCount: 50, totalTokenCount: 150 });
            await budget.beforeRequest();
            await budget.record({}); // missing totalTokenCount -> incomplete: true

            expect(budget.snapshot()).toMatchObject({ requests: 2, reportedRequests: 1, totalTokens: 150, incomplete: true });
            await expect(budget.beforeRequest()).rejects.toMatchObject({ statusCode: 422, code: 'AI_JOB_BUDGET_EXCEEDED' });

            controller.abort();
            await expect(budget.beforeRequest()).rejects.toMatchObject({ statusCode: 409 });
        });
    });

    test('TC_QUO_14: User profile settings validation (meValid) enforces name/bio/jobTitle bounds and 2 MB avatar limit', () => {
        expect(meValid.safeParse({ name: 'Alice', jobTitle: 'QA Lead', bio: 'Hello', avatarUrl: 'https://example.com/a.png' }).success).toBe(true);
        expect(meValid.safeParse({ name: '   ' }).success).toBe(false);
        expect(meValid.safeParse({ name: 'A'.repeat(101) }).success).toBe(false);
        expect(meValid.safeParse({ jobTitle: 'J'.repeat(101) }).success).toBe(false);
        expect(meValid.safeParse({ bio: 'B'.repeat(501) }).success).toBe(false);
        expect(meValid.safeParse({ avatarUrl: 'not-a-url' }).success).toBe(false);

        // >2 MB base64 data URL rejected
        const bigDataUrl = `data:image/png;base64,${'A'.repeat(2_900_000)}`;
        expect(meValid.safeParse({ avatarUrl: bigDataUrl }).success).toBe(false);
    });

    test('TC_QUO_15: Security Edge Case — meValid avatarUrl must reject XSS/unsafe schemes (javascript:, data:text/html, file:)', () => {
        expect(meValid.safeParse({ avatarUrl: 'javascript:alert(1)' }).success).toBe(false);
        expect(meValid.safeParse({ avatarUrl: 'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==' }).success).toBe(false);
        expect(meValid.safeParse({ avatarUrl: 'file:///etc/passwd' }).success).toBe(false);
    });

    test('TC_QUO_16: Chatbot Evaluation settings toggle rejects non-boolean values with 400 INVALID_INPUT', async () => {
        const mockDb = {
            aiEvaluationProjectSettings: {
                findUnique: jest.fn().mockResolvedValue(null),
                upsert: jest.fn().mockResolvedValue({ projectId: 'proj-1' }),
            },
        };
        await expect(setProjectEvaluationEnabled(mockDb, 'proj-1', 'true')).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_INPUT' });
        await expect(setProjectEvaluationEnabled(mockDb, 'proj-1', 1)).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_INPUT' });
        await expect(setProjectEvaluationEnabled(mockDb, 'proj-1', null)).rejects.toMatchObject({ statusCode: 400, code: 'INVALID_INPUT' });
        await expect(setProjectEvaluationEnabled(mockDb, 'proj-1', true)).resolves.toEqual({ projectEnabled: true });
    });

    test('TC_QUO_17: Project lifecycle governance status validation rejects invalid states, blocks reverting active projects, and enforces RBAC', async () => {
        const { validateLifecycleTransition, canManageProjectLifecycle, PROJECT_LIFECYCLE_STATES } = await import('../../../shared/portfolioGovernance.js');
        expect(PROJECT_LIFECYCLE_STATES).toEqual(expect.arrayContaining(['NOT_STARTED', 'DOING', 'COMPLETED', 'PAUSED', 'CANCELLED']));
        expect(validateLifecycleTransition({ currentStatus: 'NOT_STARTED', nextStatus: 'DOING', hasActivity: false })).toMatchObject({ allowed: true });
        expect(validateLifecycleTransition({ currentStatus: 'DOING', nextStatus: 'BOGUS_STATUS', hasActivity: true })).toMatchObject({ allowed: false, code: 'INVALID_LIFECYCLE_STATUS' });
        expect(validateLifecycleTransition({ currentStatus: 'DOING', nextStatus: 'NOT_STARTED', hasActivity: true })).toMatchObject({ allowed: false, code: 'CANNOT_REVERT_TO_NOT_STARTED' });
        expect(canManageProjectLifecycle('OWNER')).toBe(true);
        expect(canManageProjectLifecycle('VIEWER')).toBe(false);
    });
});
