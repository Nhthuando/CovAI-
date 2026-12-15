import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { z } from 'zod';

const geminiCalls = [];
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
                    geminiCalls.push({ key, model: options.model, request });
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

const openaiPool = await import('../services/openaiPool.service.js');
const geminiPool = await import('../services/geminiPool.service.js');
const { generateText, generateTextWithTelemetry } = await import('../services/gemini.service.js');
const { dispatchValidatedGeminiJson } = await import('../services/aiEvaluation/judge.service.js');

const originalEnv = { ...process.env };
const originalFetch = globalThis.fetch;

function clearProviderEnv() {
    delete process.env.AI_PRIMARY_PROVIDER;
    delete process.env.OPENAI_BASE_URL;
    delete process.env.OPENAI_MODEL;
    delete process.env.OPENAI_POOL_MODELS;
    delete process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY_POOL;
    delete process.env.OPENAI_API_MODE;
    delete process.env.OPENAI_REASONING_EFFORT;
    delete process.env.GEMINI_REQUIRE_DEDICATED_KEYS;
    delete process.env.GEMINI_API_KEY_POOL;
    delete process.env.GEMINI_POOL_MODELS;
    for (let i = 1; i <= 10; i++) delete process.env[`OPENAI_POOL_KEY_${i}`];
    for (let i = 1; i <= 20; i++) delete process.env[`GEMINI_POOL_KEY_${i}`];
}

beforeEach(() => {
    geminiCalls.length = 0;
    generateContent.mockReset();
    clearProviderEnv();
    openaiPool.resetOpenAiPoolState();
    geminiPool.resetGeminiPoolState();
});

afterEach(() => {
    globalThis.fetch = originalFetch;
    for (const key of Object.keys(process.env)) {
        if (!(key in originalEnv)) delete process.env[key];
    }
    Object.assign(process.env, originalEnv);
    openaiPool.resetOpenAiPoolState();
    geminiPool.resetGeminiPoolState();
});

describe('OpenAI primary pool with Gemini fallback', () => {
    it('activates only when AI_PRIMARY_PROVIDER=openai and at least 1 pool key is configured', () => {
        process.env.AI_PRIMARY_PROVIDER = 'openai';
        expect(openaiPool.isOpenAiPrimaryActive()).toBe(false);

        process.env.OPENAI_POOL_KEY_1 = 'sk-test-1';
        process.env.OPENAI_POOL_KEY_2 = 'sk-test-2';
        expect(openaiPool.isOpenAiPrimaryActive()).toBe(true);
        expect(openaiPool.getOpenAiPoolKeys()).toEqual(['sk-test-1', 'sk-test-2']);

        process.env.GEMINI_REQUIRE_DEDICATED_KEYS = 'true';
        expect(openaiPool.isOpenAiPrimaryActive()).toBe(false);
    });

    it('rotates between 2 OpenAI keys on 429 and emits busy notification', async () => {
        process.env.AI_PRIMARY_PROVIDER = 'openai';
        process.env.OPENAI_POOL_KEY_1 = 'sk-primary-1';
        process.env.OPENAI_POOL_KEY_2 = 'sk-primary-2';
        process.env.OPENAI_POOL_MODELS = 'gpt-4.1-mini';

        const fetchMock = jest.fn()
            .mockResolvedValueOnce({
                ok: false,
                status: 429,
                headers: new Map(),
                text: async () => JSON.stringify({ error: { message: 'Rate limit reached' } }),
            })
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({
                    model: 'gpt-4.1-mini',
                    choices: [{ message: { content: 'test("ok", () => expect(1).toBe(1));' }, finish_reason: 'stop' }],
                    usage: { prompt_tokens: 12, completion_tokens: 10, total_tokens: 22 },
                }),
            });
        globalThis.fetch = fetchMock;

        const notices = [];
        const res = await geminiPool.withAiBusyNotifier(
            event => { notices.push(event); },
            () => generateTextWithTelemetry('Write unit test', 'gemini-3.5-flash-lite', { temperature: 0 }),
        );

        expect(res.text).toContain('expect(1).toBe(1)');
        expect(res.telemetry.model).toBe('openai/gpt-4.1-mini');
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer sk-primary-1');
        expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe('Bearer sk-primary-2');
        expect(notices).toHaveLength(1);
        expect(notices[0].message).toMatch(/Switching to openai-key-2/i);
        expect(geminiCalls).toHaveLength(0);
    });

    it('auto-switches from /chat/completions to /responses for Codex-only models', async () => {
        process.env.AI_PRIMARY_PROVIDER = 'openai';
        process.env.OPENAI_POOL_KEY_1 = 'sk-codex-1';
        process.env.OPENAI_POOL_MODELS = 'codex-mini-latest';

        const fetchMock = jest.fn()
            .mockResolvedValueOnce({
                ok: false,
                status: 404,
                headers: new Map(),
                text: async () => JSON.stringify({ error: { message: 'This model is only supported in the v1/responses endpoint' } }),
            })
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({
                    model: 'codex-mini-latest',
                    output_text: 'test("codex", () => expect(true).toBe(true));',
                    usage: { input_tokens: 15, output_tokens: 12, total_tokens: 27 },
                    status: 'completed',
                }),
            });
        globalThis.fetch = fetchMock;

        const res = await generateTextWithTelemetry('Write unit test');
        expect(res.text).toContain('codex');
        expect(res.telemetry.model).toBe('openai/codex-mini-latest');
        expect(fetchMock.mock.calls[0][0]).toMatch(/\/chat\/completions$/);
        expect(fetchMock.mock.calls[1][0]).toMatch(/\/responses$/);
    });

    it('falls back to the 6-key Gemini pool when all OpenAI keys exhaust quota', async () => {
        process.env.AI_PRIMARY_PROVIDER = 'openai';
        process.env.OPENAI_POOL_KEY_1 = 'sk-empty-1';
        process.env.OPENAI_POOL_KEY_2 = 'sk-empty-2';
        process.env.OPENAI_POOL_MODELS = 'gpt-4.1-mini';
        process.env.GEMINI_POOL_KEY_1 = 'gem-fallback-1';
        process.env.GEMINI_POOL_MODELS = 'gemini-3.5-flash-lite,gemini-3.1-flash-lite';

        globalThis.fetch = jest.fn().mockResolvedValue({
            ok: false,
            status: 429,
            headers: new Map(),
            text: async () => JSON.stringify({ error: { message: 'You exceeded your current quota, insufficient_quota' } }),
        });
        generateContent.mockResolvedValueOnce({
            response: { text: () => 'ok-from-gemini-fallback', candidates: [] },
        });

        const notices = [];
        const res = await geminiPool.withAiBusyNotifier(
            event => { notices.push(event); },
            () => generateTextWithTelemetry('Write integration test'),
        );

        expect(res.text).toBe('ok-from-gemini-fallback');
        expect(res.telemetry.model).toBe('gemini-3.5-flash-lite');
        expect(geminiCalls).toHaveLength(1);
        expect(geminiCalls[0].key).toBe('gem-fallback-1');
        expect(notices.some(n => /Falling back to Gemini key pool/i.test(n.message))).toBe(true);
    });

    it('uses OpenAI primary in Chatbot Evaluation judge and falls back to Gemini pool on error', async () => {
        process.env.AI_PRIMARY_PROVIDER = 'openai';
        process.env.OPENAI_POOL_KEY_1 = 'sk-judge-1';
        process.env.OPENAI_POOL_KEY_2 = 'sk-judge-2';
        process.env.OPENAI_POOL_MODELS = 'gpt-4.1-mini';
        process.env.GEMINI_POOL_KEY_1 = 'gem-judge-fallback';
        process.env.GEMINI_POOL_MODELS = 'gemini-3.5-flash-lite,gemini-3.1-flash-lite';

        const fetchMock = jest.fn()
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({
                    model: 'gpt-4.1-mini',
                    choices: [{ message: { content: JSON.stringify({ score: 98, reason: 'OpenAI primary ok', evidenceRefs: ['e1'] }) }, finish_reason: 'stop' }],
                    usage: { prompt_tokens: 20, completion_tokens: 12, total_tokens: 32 },
                }),
            })
            .mockResolvedValue({
                ok: false,
                status: 503,
                headers: new Map(),
                text: async () => 'Service unavailable',
            });
        globalThis.fetch = fetchMock;

        const quota = { userId: 'u1', key: 'eval-oai', db: { user: { update: jest.fn(async () => ({ id: 'u1' })) } } };
        const schema = z.object({ score: z.number(), reason: z.string(), evidenceRefs: z.array(z.string()) });

        const primaryRes = await dispatchValidatedGeminiJson({
            selectedModel: 'gemini-3.8-flash',
            purpose: 'case_judge',
            systemInstruction: 'Return JSON.',
            basePrompt: { evidence: [{ id: 'e1' }] },
            schema,
            quota,
            fallback: null,
        });
        expect(primaryRes.result.reason).toBe('OpenAI primary ok');
        expect(primaryRes.evaluator.actualModel).toBe('openai/gpt-4.1-mini');

        generateContent.mockResolvedValueOnce({
            response: {
                text: () => JSON.stringify({ score: 90, reason: 'Gemini fallback ok', evidenceRefs: ['e1'] }),
                usageMetadata: { totalTokenCount: 25 },
                candidates: [],
            },
        });
        const fallbackRes = await dispatchValidatedGeminiJson({
            selectedModel: 'gemini-3.8-flash',
            purpose: 'case_judge',
            systemInstruction: 'Return JSON.',
            basePrompt: { evidence: [{ id: 'e1' }] },
            schema,
            quota,
            fallback: null,
        });
        expect(fallbackRes.result.reason).toBe('Gemini fallback ok');
        expect(fallbackRes.evaluator.actualModel).toBe('gemini-3.5-flash-lite');
    });

    it('routes preferGeminiPool batch and concurrent requests to Codex primary first and only falls back to Gemini on Codex error', async () => {
        process.env.AI_PRIMARY_PROVIDER = 'openai';
        process.env.OPENAI_POOL_KEY_1 = 'sk-codex-a';
        process.env.OPENAI_POOL_KEY_2 = 'sk-codex-b';
        process.env.OPENAI_POOL_MODELS = 'gpt-6.1-terra';
        process.env.GEMINI_POOL_KEY_1 = 'gem-batch-fallback';
        process.env.GEMINI_POOL_MODELS = 'gemini-3.5-flash-lite';

        const authSeen = [];
        globalThis.fetch = jest.fn(async (_url, init) => {
            authSeen.push(init.headers.Authorization);
            await new Promise(resolve => setTimeout(resolve, 15));
            return {
                ok: true,
                status: 200,
                headers: new Map(),
                json: async () => ({
                    model: 'gpt-6.1-terra',
                    choices: [{ message: { content: 'codex-batch-ok' }, finish_reason: 'stop' }],
                    usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
                }),
            };
        });

        const results = await Promise.all(
            Array.from({ length: 4 }, (_, i) =>
                generateText(`Batch file ${i}`, null, {
                    preferGeminiPool: true,
                    providerSlotBudget: 2,
                    maxOpenAiSlots: 2,
                }),
            ),
        );

        expect(results).toEqual(['codex-batch-ok', 'codex-batch-ok', 'codex-batch-ok', 'codex-batch-ok']);
        expect(authSeen).toHaveLength(4);
        expect(geminiCalls).toHaveLength(0);

        // Now simulate both Codex keys failing (quota exhausted) under a tight providerSlotBudget=2
        globalThis.fetch = jest.fn().mockResolvedValue({
            ok: false,
            status: 429,
            headers: new Map(),
            text: async () => JSON.stringify({ error: { message: 'insufficient_quota' } }),
        });
        generateContent.mockResolvedValueOnce({
            response: { text: () => 'gemini-after-codex-exhausted', candidates: [] },
        });

        const fallbackText = await generateText('Batch file after exhaustion', null, {
            preferGeminiPool: true,
            providerSlotBudget: 2,
            maxOpenAiSlots: 2,
        });
        expect(fallbackText).toBe('gemini-after-codex-exhausted');
        expect(geminiCalls).toHaveLength(1);
    });
});
