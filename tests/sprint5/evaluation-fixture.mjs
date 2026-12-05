import { randomUUID } from 'node:crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { evaluationDatabase } from '../../server/src/tests/helpers/aiEvaluationDatabase.mjs';
import { mockGemini, unexpectedGemini } from './mock-gemini.mjs';

process.env.DATABASE_URL = '';
process.env.AI_EVALUATION_ENABLED = 'true';
process.env.AI_EVALUATION_ACTION_ENABLED = 'true';
process.env.AI_EVALUATION_GATEWAY_URL = 'https://gateway.example.com/api/ai-evaluation-gateway';
process.env.ENCRYPTION_KEY = '11'.repeat(32);
process.env.JWT_SECRET = 'sprint5-in-process-fixture';
mockGemini();

const { createEvaluationRouter } = await import('../../server/src/routes/aiEvaluation.route.js');
const { createGatewayRouter } = await import('../../server/src/routes/aiEvaluationGateway.route.js');
const { processEvaluation, processEvaluationPrepare } = await import('../../server/src/services/aiEvaluation/runner.service.js');

export const gatewayPath = '/api/ai-evaluation-gateway';
export const fixtureEndpoint = 'https://chatbot.example.com/chat';
export const rule = (key, type, options = {}, flags = {}) => ({ key, rule: { type, ...options }, ...flags });

export function knowledgeCase(overrides = {}) {
  return {
    caseKey: 'return-policy', title: 'Return policy', taskType: 'KNOWLEDGE_QA', repetitions: 1,
    turns: [{ content: 'What is the return period?' }],
    criteria: [rule('correctness', 'containsAll', { expected: ['7 days'] })],
    ...overrides,
  };
}

export async function responseData(response, status) {
  return (await response.expect(status)).body.data;
}

export async function seedEvaluationRun(fixture, profile, targetVersionId, overrides) {
  const { db, owner, project } = fixture;
  const job = await db.job.create({ data: {
    projectId: project.id, userId: owner.id, type: 'AI_EVALUATION',
    status: overrides.executionStatus === 'RUNNING' ? 'RUNNING' : 'SUCCESS',
  } });
  return db.aiEvaluationRun.create({ data: {
    projectId: project.id, profileVersionId: profile.id, targetVersionId, jobId: job.id,
    idempotencyKey: randomUUID(), executionStatus: 'COMPLETED', verdict: 'PASSED',
    manifest: { profileHash: 'hash-A', caseHashes: [], scoring: profile.definition.scoring },
    summary: { score: 100, partial: false },
    ...overrides,
  } });
}

export async function evaluationFixture({ connectionTransport } = {}) {
  const harness = await evaluationDatabase();
  try {
    const { db } = harness;
    const [owner, viewer, outsider] = await Promise.all(['owner', 'viewer', 'outsider'].map(role => (
      db.user.create({ data: { email: `${role}@sprint5.invalid` } })
    )));
    const project = await db.project.create({ data: { name: 'Sprint 5 evaluation', ownerId: owner.id } });
    await db.projectMember.create({ data: { projectId: project.id, userId: viewer.id, role: 'VIEWER' } });
    const app = express();
    app.use(gatewayPath, createGatewayRouter({ db }));
    app.use(express.json({ limit: '2mb' }));
    const enqueue = async () => {};
    const unexpectedTarget = async () => { throw new Error('Missing Sprint 5 mock chatbot transport'); };
    app.use('/api/projects/:projectId/ai-evaluations', createEvaluationRouter({
      db, enqueue, transport: connectionTransport || unexpectedTarget,
    }));

    const jwtByActor = Object.fromEntries(Object.entries({ owner, viewer, outsider }).map(([actor, user]) => (
      [actor, jwt.sign({ userId: user.id }, process.env.JWT_SECRET)]
    )));
    function api(method, path, actor = 'owner', projectId = project.id) {
      const response = request(app)[method](`/api/projects/${projectId}/ai-evaluations${path}`);
      return actor === 'anonymous' ? response : response.set('Authorization', `Bearer ${jwtByActor[actor]}`);
    }

    const createDraft = (name = `Benchmark ${randomUUID()}`) => responseData(api('post', '/profiles').send({ name }), 201);
    const saveDraft = (id, body) => responseData(api('patch', `/profile-versions/${id}`).send(body), 200);
    const prepare = jobId => processEvaluationPrepare(jobId, { db, provider: unexpectedGemini });
    const target = (name, config = {}) => responseData(api('post', '/targets').send({
      name, config: { endpoint: fixtureEndpoint, ...config },
    }), 201);

    async function benchmark(cases, definition = {}, name) {
      const profile = await createDraft(name);
      const version = await saveDraft(profile.versions[0].id, {
        revision: 0, definition: { scoring: { confirmed: true, threshold: 80 }, limits: { delayMs: 0 }, ...definition }, cases,
      });
      return responseData(api('post', `/profile-versions/${version.id}/approve`).send({ revision: version.revision }), 200);
    }

    async function run(profile, targetVersionId, idempotencyKey, transport) {
      const queued = await responseData(api('post', '/runs').send({
        profileVersionId: profile.id, targetVersionId, idempotencyKey, skipKnowledgeProbe: true,
      }), 202);
      await processEvaluation(queued.jobId, { db, transport, provider: unexpectedGemini });
      return queued;
    }

    return { db, owner, project, app, api, createDraft, saveDraft, prepare, target, benchmark, run, close: harness.close };
  } catch (error) {
    await harness.close();
    throw error;
  }
}
