import { describe, expect, it } from '@jest/globals';
import { findUsableServerLlmKey, markServerLlmKeySpent, resolveServerLlmKey, serverLlmKeyEnabled } from '../services/aiEvaluation/serverLlmKey.js';

const env = { AI_EVALUATION_USE_SERVER_LLM_KEY: 'true', OPENAI_POOL_KEY_1: 'openai-test-value', GEMINI_POOL_KEY_1: 'gemini-test-value' };
const openAiTarget = { llmEnvVars: ['OPENAI_API_KEY'], environment: {} };

describe('server LLM key for managed chatbots', () => {
  it('is off unless an operator opts in, and never on in production', () => {
    expect(serverLlmKeyEnabled({})).toBe(false);
    expect(resolveServerLlmKey(openAiTarget, { ...env, AI_EVALUATION_USE_SERVER_LLM_KEY: undefined })).toBeNull();
    expect(resolveServerLlmKey(openAiTarget, { ...env, NODE_ENV: 'production' })).toBeNull();
  });

  it('returns the key of the provider the chatbot needs', () => {
    expect(resolveServerLlmKey(openAiTarget, env)).toBe('openai-test-value');
  });

  it('leaves out a key whose day quota the chatbot used up, unless it is the only one', () => {
    const target = { llmEnvVars: ['GEMINI_API_KEY'], environment: {} };
    const twoKeys = { ...env, GEMINI_POOL_KEY_1: 'gemini-spent-value', GEMINI_POOL_KEY_2: 'gemini-second-value' };
    expect(resolveServerLlmKey(target, twoKeys)).toBe('gemini-spent-value');
    markServerLlmKeySpent('gemini-spent-value');
    expect(resolveServerLlmKey(target, twoKeys)).toBe('gemini-second-value');
    expect(resolveServerLlmKey(target, { ...env, GEMINI_POOL_KEY_1: 'gemini-spent-value' })).toBe('gemini-spent-value');
  });

  it('checks the key before a run and takes the next one only when the day quota is used up', async () => {
    const target = { llmEnvVars: ['GEMINI_API_KEY'], environment: {} };
    const keys = { ...env, GEMINI_POOL_KEY_1: 'probe-value-1', GEMINI_POOL_KEY_2: 'probe-value-2' };
    const asked = [];
    const daily = Object.assign(new Error('429'), { errorDetails: [{ violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] }] });
    const busy = new Error('503 high demand');
    const probe = async key => { asked.push(key); throw key === 'probe-value-1' ? daily : busy; };
    await expect(findUsableServerLlmKey(target, keys, probe)).resolves.toBe('probe-value-2');
    expect(asked).toEqual(['probe-value-1', 'probe-value-2']);
    await expect(findUsableServerLlmKey({ llmEnvVars: [] }, keys, probe)).resolves.toBeNull();
    expect(asked).toHaveLength(2);
  });

  it('does not guess for unknown or mixed providers', () => {
    expect(resolveServerLlmKey({ llmEnvVars: ['ANTHROPIC_API_KEY'] }, env)).toBeNull();
    expect(resolveServerLlmKey({ llmEnvVars: ['OPENAI_API_KEY', 'GEMINI_API_KEY'] }, env)).toBeNull();
    expect(resolveServerLlmKey({ llmEnvVars: [] }, env)).toBeNull();
  });

  it('never hands the key to a target that redirects traffic to another endpoint', () => {
    expect(resolveServerLlmKey({ ...openAiTarget, environment: { OPENAI_BASE_URL: 'https://elsewhere.test' } }, env)).toBeNull();
  });
});
