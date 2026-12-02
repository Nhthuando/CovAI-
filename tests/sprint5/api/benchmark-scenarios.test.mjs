import { afterAll, beforeAll, expect, test } from '@jest/globals';
import request from 'supertest';
import { evaluationFixture, gatewayPath, knowledgeCase, responseData, seedEvaluationRun } from '../evaluation-fixture.mjs';

const configuration = { generatorModel: 'gemini-2.5-flash-lite', model: 'gemini-2.5-flash' };
const policy = 'Orders can be returned within 30 days.';
const approvedCase = knowledgeCase({ caseKey: 'happy-path-1', taskType: 'HAPPY_PATH', sourceQuote: policy });
const versionPath = id => `/profile-versions/${id}`;
const proposalPath = id => `${versionPath(id)}/propose`;
const consentMessage = 'Save a draft with benchmark-generation consent before requesting a proposal';
let fixture;
let draft;
let approved;

beforeAll(async () => {
  fixture = await evaluationFixture({ connectionTransport: async () => ({ answer: 'OK' }) });
  const { api, createDraft, saveDraft, db } = fixture;
  const source = await responseData(api('post', '/sources').send({ name: 'Return window', content: policy }), 201);
  const initial = (await createDraft()).versions[0];
  await db.aiEvaluationProfileVersion.update({ where: { id: initial.id }, data: { id: 'draft-1' } });
  draft = await saveDraft('draft-1', {
    revision: initial.revision,
    definition: { sourceIds: [source.id], judge: { ...configuration, generationConsent: true } },
    cases: [approvedCase],
  });
  approved = await fixture.benchmark([approvedCase], {
    sourceIds: [source.id], judge: { ...configuration, generationConsent: true },
  });
});
afterAll(async () => { await fixture?.close(); });

async function expectError(response, status, code, message) {
  expect((await response.expect(status)).body).toMatchObject(code ? { code, message } : { message });
}

test('TC_BSG_04 rejects generator and judge IDs that normalize to the same model', async () => {
  const { api } = fixture;
  const current = await responseData(api('get', versionPath(draft.id)), 200);
  const definition = {
    ...current.definition,
    judge: { ...current.definition.judge, generatorModel: 'models/Gemini-2.5-Flash', model: 'gemini-2.5-flash' },
  };
  await expectError(api('patch', versionPath(draft.id)).send({
    revision: current.revision, definition, cases: current.cases.map(item => item.definition),
  }), 400, 'SAME_MODEL_NOT_ALLOWED',
  'Generator model and Judge model must be distinct to mitigate self-preference bias (both resolve to "gemini-2.5-flash").');
});

test('TC_BSG_05 requires a consented draft for a proposal', async () => {
  const { api, createDraft, saveDraft } = fixture;
  const initial = (await createDraft()).versions[0];
  const unconsented = await saveDraft(initial.id, {
    revision: initial.revision, definition: { judge: { ...configuration, generationConsent: false } }, cases: [],
  });
  for (const version of [unconsented, approved]) {
    await expectError(api('post', proposalPath(version.id)).send({}), 422, 'PROPOSAL_CONSENT_REQUIRED', consentMessage);
  }
});

test('TC_BSG_16 returns an internal error when historical preparation JSON is malformed', async () => {
  const { api, db, project, owner, createDraft, saveDraft } = fixture;
  const initial = (await createDraft()).versions[0];
  const current = await saveDraft(initial.id, { revision: initial.revision, definition: initial.definition, cases: [] });
  const job = await db.job.create({ data: {
    projectId: project.id, userId: owner.id, type: 'AI_EVALUATION_PREPARE',
    status: 'SUCCESS', resultJson: '{CORRUPTED_JSON',
  } });
  try {
    await expectError(api('patch', versionPath(current.id)).send({
      revision: current.revision, definition: current.definition, cases: [],
    }), 500, 'INTERNAL_ERROR', 'Evaluation could not complete. Check server configuration and retry.');
  } finally {
    await db.job.delete({ where: { id: job.id } });
  }
});

test('TC_BSG_17 requires authentication on benchmark proposal routes', async () => {
  const { api } = fixture;
  for (const [method, path] of [['get', '/profiles'], ['post', proposalPath(draft.id)], ['get', '/preparations/prep-1']]) {
    await expectError(api(method, path, 'anonymous'), 401, null, 'Token not found!');
  }
});

test('TC_BSG_18 rejects duplicate case keys in a draft save', async () => {
  const [existing] = draft.cases;
  await expectError(fixture.api('patch', versionPath(draft.id)).send({
    revision: draft.revision, definition: draft.definition, cases: [existing.definition, existing.definition],
  }), 422, 'DUPLICATE_CASE', 'Case keys must be unique');
});

test('TC_BSG_21 blocks proposals when evaluation is disabled for the project', async () => {
  const { api, db, project } = fixture;
  await db.aiEvaluationProjectSettings.create({ data: { projectId: project.id, settings: { enabled: false } } });
  try {
    await expectError(api('post', proposalPath(draft.id)).send({}), 503, 'FEATURE_DISABLED',
      'Chatbot evaluation is turned off for this project. Turn it ON in the Chatbot Evaluation tab.');
  } finally {
    await db.aiEvaluationProjectSettings.delete({ where: { projectId: project.id } });
  }
});

test('TC_BSG_22 denies benchmark proposals from a viewer', async () => {
  await expectError(fixture.api('post', proposalPath(draft.id), 'viewer').send({}),
    403, 'CAPABILITY_DENIED', 'Your role does not allow this action');
});

test('TC_BSG_23 returns a preparation ID for a consented draft', async () => {
  const { api, db } = fixture;
  const data = await responseData(api('post', proposalPath('draft-1')).send({}), 202);
  try {
    expect(data.jobId).toMatch(/\S/);
    expect(data.profileVersionId).toBe('draft-1');
  } finally {
    if (data.jobId) await db.job.updateMany({
      where: { id: data.jobId, status: 'QUEUED' }, data: { status: 'CANCELED', finishedAt: new Date() },
    });
  }
});

test('TC_BSG_24 creates another version for the same target', async () => {
  const name = 'Fixture chatbot';
  const original = await fixture.target(name, { endpoint: 'https://example.com/chat' });
  const next = await responseData(fixture.api('post', `/targets/${original.targetId}/versions`).send({
    name, config: { endpoint: 'https://example.com/v2/chat' },
  }), 201);
  expect(next.targetId).toBe(original.targetId);
  expect(next.versionId).toMatch(/\S/);
  expect(next.versionId).not.toBe(original.versionId);
});

test('TC_BSG_25 rejects missing endpoints, unsafe protocols, and empty target names', async () => {
  for (const [name, config, code, message] of [
    ['Fixture', {}, 'INVALID_INPUT', 'endpoint: External URL mode requires a valid HTTPS endpoint'],
    ['Fixture', { endpoint: 'http://example.com/chat' }, 'UNSAFE_ENDPOINT', 'Use a public HTTPS endpoint on port 443 without embedded credentials'],
    ['', { endpoint: 'https://example.com/chat' }, 'INVALID_NAME', 'Enter a target name (1-150 characters)'],
  ]) {
    await expectError(fixture.api('post', '/targets').send({ name, config }), 422, code, message);
  }
});

test('TC_BSG_26 returns the mapped chatbot answer in the connection test', async () => {
  const { targetId } = await fixture.target('Connection fixture', { endpoint: 'https://example.com/chat', auth: { type: 'none' } });
  const data = await responseData(fixture.api('post', `/targets/${targetId}/test-connection`).send({}), 200);
  expect(data.answer).toBe('OK');
});

test('TC_BSG_27 exposes the recorded conversation answer and latency to a viewer', async () => {
  const { api, db } = fixture;
  const { versionId } = await fixture.target('Evidence fixture');
  const run = await seedEvaluationRun(fixture, approved, versionId, {});
  const payload = { responses: [{ answer: 'OK' }], latencyMs: 120 };
  await db.aiEvaluationEvidence.create({ data: {
    id: 'ev-1', runId: run.id, kind: 'CONVERSATION', provenance: 'TARGET_REPORTED',
    availability: 'AVAILABLE', completeness: 'COMPLETE', payload, contentHash: 'fixture',
  } });
  expect(await responseData(api('get', '/evidence/ev-1', 'viewer'), 200))
    .toMatchObject({ kind: 'CONVERSATION', payload });
});

test('TC_BSG_28 rejects gateway tool calls without a session token', async () => {
  await expectError(request(fixture.app).post(`${gatewayPath}/sessions/session-1/tool-calls`).send({
    callId: 'call-1', toolName: 'refundOrder', arguments: { orderId: 42 },
  }), 401, 'INVALID_GATEWAY_TOKEN', 'Invalid session token');
});
