import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { z } from 'zod';

const calls = [];
const generateContent = jest.fn();

await jest.unstable_mockModule('@google/generative-ai', () => ({
    GoogleGenerativeAI: class {
        constructor(key) {
            this.key = key;
        }
        getGenerativeModel(options) {
            const key = this.key;
            return {
                generateContent: (request, requestOptions) => {
                    calls.push({ key, model: options.model, request });
                    return generateContent({ key, model: options.model, request, requestOptions });
                },
            };
        }
    },
}));

await jest.unstable_mockModule('../services/aiQuota.service.js', () => ({
    reserveAiQuota: async () => ({ id: 'quota-fixture' }),
    consumeAiQuota: async () => {},
    incrementTokenUsage: async () => {},
}));

const pool = await import('../services/geminiPool.service.js');
const { generateText } = await import('../services/gemini.service.js');
const { dispatchValidatedGeminiJson } = await import('../services/aiEvaluation/judge.service.js');

const originalEnv = { ...process.env };

function clearPoolEnv() {
    delete process.env.GEMINI_API_KEY_POOL;
    delete process.env.GEMINI_POOL_MODELS;
    delete process.env.GEMINI_POOL_COOLDOWN_MS;
    delete process.env.GEMINI_REQUIRE_DEDICATED_KEYS;
    for (let i = 1; i <= 20; i++) {
        delete process.env[`GEMINI_POOL_KEY_${i}`];
    }
}

beforeEach(() => {
    calls.length = 0;
    generateContent.mockReset();
    clearPoolEnv();
    pool.resetGeminiPoolState();
});

afterEach(() => {
    for (const key of Object.keys(process.env)) {
        if (!(key in originalEnv)) delete process.env[key];
    }
    Object.assign(process.env, originalEnv);
    pool.resetGeminiPoolState();
});

describe('Gemini shared key pool', () => {
    it('collects unique keys from GEMINI_POOL_KEY_1..6 and disables pool in strict dedicated mode', () => {
        process.env.GEMINI_POOL_KEY_1 = 'key-a';
        process.env.GEMINI_POOL_KEY_2 = 'key-b';
        process.env.GEMINI_POOL_KEY_3 = 'key-a';
        process.env.GEMINI_POOL_KEY_4 = '  ';

        expect(pool.getGeminiPoolKeys()).toEqual(['key-a', 'key-b']);
        expect(pool.hasGeminiPoolKeys()).toBe(true);

        process.env.GEMINI_REQUIRE_DEDICATED_KEYS = 'true';
        expect(pool.getGeminiPoolKeys()).toEqual([]);
        expect(pool.hasGeminiPoolKeys()).toBe(false);
    });

    it('spreads requests round-robin across keys and fails over immediately on 429 with busy notice', async () => {
        process.env.GEMINI_POOL_KEY_1 = 'pool-k1';
        process.env.GEMINI_POOL_KEY_2 = 'pool-k2';
        process.env.GEMINI_POOL_MODELS = 'gemini-3.5-flash-lite,gemini-3.1-flash-lite';

        const rateLimited = Object.assign(new Error('429 Too Many Requests: GenerateRequestsPerMinute'), { status: 429 });
        generateContent
            .mockRejectedValueOnce(rateLimited)
            .mockResolvedValueOnce({ response: { text: () => 'ok-from-k2', candidates: [] } })
            .mockResolvedValueOnce({ response: { text: () => 'ok-second-call', candidates: [] } });

        const notices = [];
        const result1 = await pool.withAiBusyNotifier(
            event => { notices.push(event); },
            () => generateText('prompt 1'),
        );

        expect(result1).toBe('ok-from-k2');
        expect(calls.slice(0, 2).map(c => `${c.key}:${c.model}`)).toEqual([
            'pool-k1:gemini-3.5-flash-lite',
            'pool-k2:gemini-3.5-flash-lite',
        ]);
        expect(notices).toHaveLength(1);
        expect(notices[0]).toMatchObject({
            type: 'rate_limit_switch',
            from: 'pool-key-1:gemini-3.5-flash-lite',
            to: 'pool-key-2:gemini-3.5-flash-lite',
        });

        // Next request must skip the cooled-down slot (pool-k1:gemini-3.5-flash-lite)
        const result2 = await generateText('prompt 2');
        expect(result2).toBe('ok-second-call');
        expect(calls[2].key).toBe('pool-k2');
    });

    it('waits and notifies user when all pool slots are temporarily rate-limited, then recovers', async () => {
        process.env.GEMINI_POOL_KEY_1 = 'only-pool-k1';
        process.env.GEMINI_POOL_MODELS = 'gemini-3.5-flash-lite';
        process.env.GEMINI_POOL_COOLDOWN_MS = '25';

        const rateLimited = Object.assign(new Error('429 GenerateRequestsPerMinute'), { status: 429 });
        generateContent
            .mockRejectedValueOnce(rateLimited)
            .mockResolvedValueOnce({ response: { text: () => 'recovered-after-wait', candidates: [] } });

        const notices = [];
        const result = await pool.withAiBusyNotifier(
            event => { notices.push(event); },
            () => generateText('prompt wait'),
        );

        expect(result).toBe('recovered-after-wait');
        expect(notices.some(n => n.type === 'rate_limit_wait')).toBe(true);
        expect(notices.find(n => n.type === 'rate_limit_wait').message).toMatch(/extra time/i);
    });

    it('rotates Chatbot Evaluation judge across pool keys and models on 429 and emits busy notice', async () => {
        process.env.GEMINI_POOL_KEY_1 = 'judge-k1';
        process.env.GEMINI_POOL_KEY_2 = 'judge-k2';
        process.env.GEMINI_POOL_MODELS = 'gemini-3.5-flash-lite,gemini-3.1-flash-lite';

        const rateLimited = Object.assign(new Error('429 GenerateRequestsPerMinute'), { status: 429 });
        generateContent
            .mockRejectedValueOnce(rateLimited)
            .mockResolvedValueOnce({
                response: {
                    text: () => JSON.stringify({ score: 95, reason: 'Grounded', evidenceRefs: ['e1'] }),
                    usageMetadata: { totalTokenCount: 42 },
                    candidates: [],
                },
            });

        const notices = [];
        const judged = await pool.withAiBusyNotifier(
            event => { notices.push(event); },
            () => dispatchValidatedGeminiJson({
                selectedModel: 'gemini-3.1-flash-lite',
                purpose: 'case_judge',
                systemInstruction: 'Return JSON.',
                basePrompt: { evidence: [{ id: 'e1' }] },
                schema: z.object({
                    score: z.number(),
                    reason: z.string(),
                    evidenceRefs: z.array(z.string()),
                }),
                quota: { userId: 'u1', key: 'eval:1', db: { user: { update: jest.fn(async () => ({ id: 'u1' })) } } },
                fallback: null,
            }),
        );

        expect(judged.result).toEqual({ score: 95, reason: 'Grounded', evidenceRefs: ['e1'] });
        expect(calls.map(c => `${c.key}:${c.model}`)).toEqual([
            'judge-k1:gemini-3.1-flash-lite',
            'judge-k2:gemini-3.1-flash-lite',
        ]);
        expect(notices).toHaveLength(1);
        expect(notices[0].type).toBe('rate_limit_switch');
        expect(notices[0].message).toMatch(/Grading AI is busy/i);
    });
});

describe('requests per minute', () => {
    test('a key that reached the limit named by the provider rests until its minute is over', async () => {
        const pool = await import('../services/geminiPool.service.js');
        pool.resetGeminiPoolState();
        const model = 'gemini-3.5-flash-lite';
        const now = Date.now();
        const select = at => pool.selectHealthyPoolSlots({ keys: ['key-a', 'key-b'], models: [model], now: at });
        for (let index = 0; index < 3; index++) pool.markPoolSlotUsed('key-a', model, now - 30_000);
        expect(select(now).healthy.map(slot => slot.apiKey)).toEqual(['key-b', 'key-a']);
        pool.markPoolSlotRateLimited('key-b', model, Object.assign(new Error('429'), {
            status: 429, errorDetails: [{ violations: [{ quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier', quotaValue: '3' }] }],
        }));
        expect(select(now)).toMatchObject({ healthy: [], minWaitMs: expect.any(Number) });
        expect(select(now + 31_000).healthy.map(slot => slot.apiKey)).toContain('key-a');
        pool.resetGeminiPoolState();
    });
});

describe('a model that is down', () => {
    test('is left out after several refusals in a row and returns after an answer or a minute', async () => {
        const pool = await import('../services/geminiPool.service.js');
        pool.resetGeminiPoolState();
        const now = Date.now();
        const select = at => pool.selectHealthyPoolSlots({ keys: ['key-a'], models: ['first', 'second'], now: at }).healthy.map(slot => slot.model);
        for (let index = 0; index < 4; index++) {
            pool.markPoolSlotOverloaded('key-a', 'first', 0);
            pool.markPoolSlotOverloaded('key-a', 'second', 0);
        }
        expect(select(now + 5_000)).toEqual(['first']);
        expect(select(now + 70_000)).toEqual(['first', 'second']);
        pool.markPoolModelAnswered('second');
        expect(select(now + 5_000)).toEqual(['first', 'second']);
        pool.resetGeminiPoolState();
    });
});

test('a jam without a named quota rests the key for seconds, a named quota for longer', async () => {
    const pool = await import('../services/geminiPool.service.js');
    pool.resetGeminiPoolState();
    const jam = Object.assign(new Error('[429 Too Many Requests] Resource has been exhausted (e.g. check quota).'), { status: 429 });
    const quota = Object.assign(new Error('[429 Too Many Requests] You exceeded your current quota'), { status: 429 });
    expect(pool.markPoolSlotRateLimited('key-a', 'gemini-3.5-flash-lite', jam, {}).cooldownMs).toBeLessThan(10_000);
    const { geminiQuotaError } = await import('../utils/geminiQuota.js');
    expect(pool.markPoolSlotRateLimited('key-c', 'gemini-3.5-flash-lite', geminiQuotaError(jam, 'gemini-3.5-flash-lite'), {}).cooldownMs).toBeLessThan(10_000);
    expect(pool.markPoolSlotRateLimited('key-b', 'gemini-3.5-flash-lite', quota, {}).cooldownMs).toBeGreaterThanOrEqual(15_000);
    pool.resetGeminiPoolState();
});
