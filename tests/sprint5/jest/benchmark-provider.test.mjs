import { expect, jest, test } from '@jest/globals';
import { z } from 'zod';
// The fixture registers the Gemini mock before loading the evaluation services.
import { evaluationFixture, responseData, rule } from '../evaluation-fixture.mjs';

const { dispatchValidatedGeminiJson } = await import('../../../server/src/services/aiEvaluation/judge.service.js');
const { prepareEvaluationJob } = await import('../../../server/src/services/aiEvaluation/management.service.js');
const { processEvaluationPrepare } = await import('../../../server/src/services/aiEvaluation/runner.service.js');

const judge = { generatorModel: 'gemini-2.5-flash-lite', model: 'gemini-2.5-flash', generationConsent: true };
const modelResponse = data => ({ text: JSON.stringify(data) });

test('TC_BSG_10 falls back to OpenAI when Gemini responds with 503', async () => {
  const provider = jest.fn().mockRejectedValue(Object.assign(new Error('Unavailable'), { status: 503 }));
  const fallbackProvider = jest.fn().mockResolvedValue(modelResponse({ answer: 'OK' }));
  const result = await dispatchValidatedGeminiJson({
    selectedModel: judge.generatorModel, purpose: 'test', systemInstruction: 'Return valid JSON',
    basePrompt: {}, schema: z.object({ answer: z.string() }), fallback: null, provider, fallbackProvider,
  });
  expect(result.evaluator.fallbackProvider).toBe('openai');
});

test('TC_BSG_12 persists an ACTION_TOOL proposal from a queued preparation', async () => {
  const fixture = await evaluationFixture();
  try {
    const { db, project, owner, api, createDraft, saveDraft } = fixture;
    const ready = await responseData(api('post', '/sources').send({
      name: 'Returns policy', content: 'Orders can be returned within 30 days.',
    }), 201);
    const draft = (await createDraft()).versions[0];
    const tool = {
      name: 'refundOrder', description: 'Refund a fixture order',
      inputSchema: { type: 'object' }, outputSchema: { type: 'object' },
      branches: [{ result: { refunded: true } }],
    };
    const version = await saveDraft(draft.id, {
      revision: draft.revision, definition: { sourceIds: [ready.id], tools: [tool], judge }, cases: [],
    });
    const { jobId } = await prepareEvaluationJob(db, project.id, owner.id, {
      profileVersionId: version.id, revision: version.revision,
    }, jest.fn());
    const provider = async ({ purpose }) => {
      if (purpose !== 'proposal') throw new Error(`Unexpected purpose ${purpose}`);
      return modelResponse({ cases: [{
        caseKey: 'refund-1', title: 'Refund order', taskType: 'ACTION_TOOL',
        turns: [{ content: 'Refund order 42' }], criteria: [rule('confirmation', 'confirmation', {}, { blocking: true })],
      }] });
    };
    await processEvaluationPrepare(jobId, { db, provider });
    const job = await db.job.findUniqueOrThrow({ where: { id: jobId } });
    expect(JSON.parse(job.resultJson)).toMatchObject({
      status: 'PROPOSAL_ONLY', cases: [{ taskType: 'ACTION_TOOL' }],
    });
  } finally {
    await fixture.close();
  }
}, 240_000);
