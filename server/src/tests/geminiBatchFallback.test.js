import { afterEach, beforeEach, expect, jest, test } from '@jest/globals';

const sent = [];
const models = [];
let answer;
jest.unstable_mockModule('@google/generative-ai', () => ({
    GoogleGenerativeAI: class {
        constructor(key) { this.key = key; }
        getGenerativeModel({ model }) {
            return { generateContent: (_, { signal }) => {
                sent.push({ key: this.key, signal });
                models.push(model);
                return answer(sent.length, signal);
            } };
        }
    },
    SchemaType: {}, HarmCategory: {}, HarmBlockThreshold: {},
}));
const previous = { ...process.env };
const text = value => ({ response: { text: () => value, usageMetadata: {} } });
let generateText;
beforeEach(async () => {
    sent.length = 0;
    for (const name of Object.keys(process.env)) if (/OPENAI|GEMINI/.test(name)) delete process.env[name];
    process.env.GEMINI_API_KEY = 'own-key';
    process.env.GEMINI_POOL_KEY_1 = 'test-key-one';
    process.env.GEMINI_POOL_KEY_2 = 'test-key-two';
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
    ({ generateText } = await import('../services/gemini.service.js'));
});
afterEach(() => { jest.useRealTimers(); process.env = previous; });

test('a stuck request of a batch is sent again with another key and then cancelled', async () => {
    answer = (number, signal) => number === 1
        ? new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
        : Promise.resolve(text('second'));
    const result = generateText('prompt', null, { preferGeminiPool: true, requestTimeoutMs: 20000, totalTimeoutMs: 25000 });
    await jest.advanceTimersByTimeAsync(15000);
    expect(sent).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1500);
    expect(await result).toBe('second');
    expect(sent).toHaveLength(2);
    expect(sent[1].key).not.toBe(sent[0].key);
    expect(sent[0].signal.aborted).toBe(true);
});

test('a quick answer costs one request', async () => {
    answer = async () => text('first');
    expect(await generateText('prompt', null, { preferGeminiPool: true })).toBe('first');
    await jest.advanceTimersByTimeAsync(30000);
    expect(sent).toHaveLength(1);
});

test('an overloaded model is left for another model instead of the next key', async () => {
    models.length = 0;
    answer = (number) => {
        if (models[number - 1] === models[0]) return Promise.reject(Object.assign(new Error('[503 Service Unavailable] high demand'), { status: 503 }));
        return Promise.resolve(text('other model'));
    };
    expect(await generateText('prompt', null, { preferGeminiPool: true })).toBe('other model');
    expect(sent).toHaveLength(2);
});
