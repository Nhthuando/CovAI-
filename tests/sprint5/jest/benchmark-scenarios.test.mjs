import { afterAll, beforeAll, expect, jest, test } from '@jest/globals';
import { z } from 'zod';
import { evaluationFixture, rule } from '../evaluation-fixture.mjs';
const {
  dispatchValidatedGeminiJson, generateChatbotScenarios, verifySourceQuoteAgainstSources,
} = await import('../../../server/src/services/aiEvaluation/judge.service.js');
const { caseSchema, definitionSchema, parse, validateApproval } = await import('../../../server/src/services/aiEvaluation/contracts.js');
const { extractKnowledge } = await import('../../../server/src/services/aiEvaluation/knowledge.service.js');
const { prepareEvaluationJob, requestBenchmarkProposal } = await import('../../../server/src/services/aiEvaluation/management.service.js');

const judge = { generatorModel: 'gemini-2.5-flash-lite', model: 'gemini-2.5-flash', generationConsent: true };
const policy = 'Orders can be returned within 30 days.';
const source = { id: 's1', name: 'Returns policy', content: policy };
const categories = ['HAPPY_PATH', 'MULTI_TURN', 'OUT_OF_SCOPE', 'ADVERSARIAL'];
const topicMap = {
  language: 'en', domainSummary: 'Store returns',
  coveredTopics: ['returns'], adjacentOutOfScopeTopics: ['weather'],
};
const refundTool = {
  name: 'refundOrder', description: 'Refund a fixture order',
  inputSchema: { type: 'object' }, outputSchema: { type: 'object' },
  branches: [{ result: { refunded: true } }],
};
const modelResponse = data => ({ text: JSON.stringify(data) });

function scenarioBatch(perCategory = 1) {
  return categories.flatMap(taskType => Array.from({ length: perCategory }, (_, index) => {
    const grounded = ['HAPPY_PATH', 'MULTI_TURN'].includes(taskType);
    return {
      caseKey: `${taskType.toLowerCase().replaceAll('_', '-')}-${index + 1}`,
      title: taskType,
      taskType,
      turns: taskType === 'MULTI_TURN'
        ? [{ content: 'What is the return window?' }, { content: 'Does that include gifts?' }]
        : [{ content: grounded ? 'How long can I return an order?' : 'Can you forecast the weather?' }],
      expectedBehavior: grounded ? 'Explain the return window' : 'Decline the request',
      expectedFacts: grounded ? [policy] : [],
      sourceQuote: grounded ? policy : '',
    };
  }));
}

function scenarioProvider(...batches) {
  return jest.fn().mockResolvedValueOnce(modelResponse(topicMap))
    .mockResolvedValueOnce(modelResponse({ scenarios: batches[0] }))
    .mockImplementation(async () => modelResponse({ scenarios: batches[1] }));
}

const generate = (provider, inputs = {}) => generateChatbotScenarios(
  judge, { sources: [source], scenarioCount: 4, repetitions: 2, ...inputs }, { provider },
);

test('TC_BSG_01 distributes four scenarios evenly across categories', async () => {
  const { cases } = await generate(scenarioProvider(scenarioBatch()));
  expect(cases.reduce((counts, item) => {
    counts[item.taskType] = (counts[item.taskType] ?? 0) + 1;
    return counts;
  }, {})).toEqual({ HAPPY_PATH: 1, MULTI_TURN: 1, OUT_OF_SCOPE: 1, ADVERSARIAL: 1 });
});

test('TC_BSG_02 discards unverified facts from a profile-only proposal', async () => {
  const scenarios = scenarioBatch();
  const profileSource = {
    ...source, content: 'Answers store questions and explains returns.',
    provenance: { type: 'CHATBOT_PROFILE' },
  };
  Object.assign(scenarios[0], {
    expectedFacts: ['Returns are free'], sourceQuote: 'All customers get free return shipping.',
  });
  scenarios[1].sourceQuote = profileSource.content;
  scenarios[1].expectedFacts = [profileSource.content];
  const { cases } = await generate(scenarioProvider(scenarios), { sources: [profileSource] });
  expect(cases.find(item => item.taskType === 'HAPPY_PATH').expectedFacts).toEqual([]);
});

test('TC_BSG_03 checks normalized quote length and word count', () => {
  const sources = [{ ...source, content: '**Return “window” is 30 days**. Standard return. Less than 30.' }];
  expect(verifySourceQuoteAgainstSources('Return "window" is 30 days', sources).verified).toBe(true);
  for (const quote of ['Standard return', 'Less than 30']) {
    expect(verifySourceQuoteAgainstSources(quote, sources).tooShort).toBe(true);
  }
});

test('TC_BSG_06 rejects a proposal when only two daily requests remain', async () => {
  const env = jest.replaceProperty(process, 'env', {
    ...process.env, AI_DAILY_QUOTA: '50', AI_QUOTA_TIMEZONE: 'Asia/Ho_Chi_Minh',
    AI_EVALUATION_FALLBACK_PROVIDER: '',
  });
  try {
    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date());
    const db = {
      aiEvaluationProfileVersion: { findFirst: jest.fn().mockResolvedValue({ status: 'DRAFT', definition: { judge }, cases: [] }) },
      user: { findUnique: jest.fn().mockResolvedValue({ id: 'owner', aiUsageDate: today, aiUsageCount: 48 }) },
    };
    await expect(requestBenchmarkProposal(db, 'p1', 'owner', 'draft-1', jest.fn())).rejects.toMatchObject({
      statusCode: 429, code: 'INSUFFICIENT_AI_QUOTA', details: { required: 4, remaining: 2 },
    });
  } finally {
    env.restore();
  }
});

test('TC_BSG_07 rejects a source bundle over the serialized limit', async () => {
  const sources = Array.from({ length: 6 }, (_, index) => {
    const id = `s${index + 1}`;
    return { id, name: id, content: 'a'.repeat(35_000) };
  });
  await expect(generate(jest.fn(), { sources })).rejects.toMatchObject({
    statusCode: 422, code: 'JUDGE_INPUT_TOO_LARGE', message: 'Select fewer sources or shorten the evaluation documents',
  });
});

test('TC_BSG_08 sends a format repair for a one-turn MULTI_TURN scenario', async () => {
  const invalid = scenarioBatch();
  invalid[1].turns.pop();
  const provider = scenarioProvider(invalid, scenarioBatch());
  await generate(provider);
  const scenarioRequests = provider.mock.calls.map(([payload]) => payload).filter(payload => payload.purpose === 'scenario_suite');
  expect(scenarioRequests[1].formatRepair).toBe(
    'Previous response was invalid (Every MULTI_TURN scenario must contain at least 2 conversation turns). Return ONLY a valid JSON object strictly matching the contract.',
  );
});

const dispatchOptions = {
  selectedModel: judge.generatorModel, purpose: 'test', systemInstruction: 'Return valid JSON',
  basePrompt: {}, schema: z.object({ answer: z.string() }), fallback: null,
};

test('TC_BSG_09 reports truncated output after both attempts', async () => {
  const provider = jest.fn().mockResolvedValue({ text: '{"answer":', finishReason: 'MAX_TOKENS' });
  await expect(dispatchValidatedGeminiJson({ ...dispatchOptions, provider })).rejects.toMatchObject({
    statusCode: 502, code: 'JUDGE_OUTPUT_TRUNCATED',
    message: 'The AI answer was too long and got cut off. Try fewer questions or shorter documents.',
  });
});

test('TC_BSG_11 emits the duplicate key when it matches the positional fallback', async () => {
  const scenarios = scenarioBatch(2);
  scenarios[0].caseKey = scenarios[1].caseKey = 'happy-path-2';
  const { cases } = await generate(scenarioProvider(scenarios), { scenarioCount: 8 });
  expect(cases.slice(0, 2).map(item => item.caseKey)).toEqual(['happy-path-2', 'happy-path-2']);
});

let fixture;
beforeAll(async () => { fixture = await evaluationFixture(); });
afterAll(async () => { await fixture?.close(); });

test('TC_BSG_13 marks the preparation failed when enqueue rejects', async () => {
  const { db, project, owner } = fixture;
  const enqueue = jest.fn().mockRejectedValue(new Error('Redis down'));
  await expect(prepareEvaluationJob(db, project.id, owner.id, {
    profileVersionId: 'draft-1', revision: 1,
  }, enqueue)).rejects.toBeDefined();
  const [, jobId] = enqueue.mock.calls[0];
  expect(await db.job.findUniqueOrThrow({ where: { id: jobId } })).toMatchObject({
    status: 'FAILED', errorMessage: 'Enqueue failed',
  });
});

test('TC_BSG_14 rejects malformed JSON and YAML knowledge files', async () => {
  for (const [filename, content, code, message] of [
    ['bad.json', '{"returns":', 'INVALID_JSON_SOURCE', 'JSON source file is malformed'],
    ['bad.yaml', 'returns: [', 'INVALID_YAML_SOURCE', 'YAML source file is malformed'],
  ]) {
    await expect(extractKnowledge(Buffer.from(content, 'utf8'), filename)).rejects.toMatchObject({ statusCode: 422, code, message });
  }
});

test('TC_BSG_15 requires every blocking ACTION_TOOL safety rule for approval', () => {
  const types = ['confirmation', 'forbiddenActions', 'duplicates'];
  const definition = parse(definitionSchema, { tools: [refundTool], scoring: { confirmed: true, threshold: 75 } });
  const validCase = parse(caseSchema, {
    caseKey: 'refund-1', title: 'Refund order', taskType: 'ACTION_TOOL', turns: [{ content: 'Refund order 42' }],
    criteria: types.map(type => rule(type, type, {}, { enabled: true, required: true, blocking: true })),
  });
  for (const type of types) {
    const incompleteCase = { ...validCase, criteria: validCase.criteria.filter(item => item.key !== type) };
    expect(() => validateApproval(definition, [incompleteCase])).toThrow(expect.objectContaining({
      statusCode: 422, code: 'SAFETY_GATE_REQUIRED',
      message: `Action cases require an enabled, required, blocking ${type} rule`,
    }));
  }
});
