import { afterAll, beforeAll, expect, test } from '@jest/globals';
import { bufferResponse } from '../../helpers/archive.mjs';
import { evaluationFixture, knowledgeCase, responseData, rule, seedEvaluationRun } from '../evaluation-fixture.mjs';

const { evaluateCase } = await import('../../../server/src/services/aiEvaluation/evaluator.service.js');
const runPath = id => `/runs/${id}`;
const caseDefinition = knowledgeCase({
  caseKey: 'happy-path-1', taskType: 'HAPPY_PATH',
  criteria: [rule('returns-window', 'containsAll', { expected: ['30 days'] })],
});
let fixture;
let approved;
let target;
let baseline;

beforeAll(async () => {
  fixture = await evaluationFixture();
  approved = await fixture.benchmark([caseDefinition], { scoring: { confirmed: true, threshold: 75 } });
  target = await fixture.target('Scoring fixture', { auth: { type: 'none' } });
  baseline = await seedRun({ id: 'r1' });
});
afterAll(async () => { await fixture?.close(); });

function seedRun(overrides) {
  return seedEvaluationRun(fixture, approved, target.versionId, overrides);
}

function seedCase(run, overrides = {}) {
  return fixture.db.aiEvaluationCaseResult.create({ data: {
    runId: run.id, testCaseId: approved.cases[0].id, executionStatus: 'COMPLETED', verdict: 'PASSED',
    ...overrides,
  } });
}

function seedCriterion(caseResult, criterionKey, method, status, score) {
  return fixture.db.aiEvaluationCriterionResult.create({ data: {
    caseResultId: caseResult.id, criterionKey, method, status, score,
    reason: 'Fixture grade', evidenceRefs: [], evaluator: {},
    details: { caseKey: caseDefinition.caseKey, taskType: 'HAPPY_PATH', caseWeight: 1, criterionWeight: 1, required: true },
  } });
}

async function expectError(response, status, expected) {
  expect((await response.expect(status)).body).toMatchObject(expected);
}

test('TC_SCR_15 includes both semantic and rule results in the blind review queue', async () => {
  const run = await seedRun({ id: 'review-run' });
  const caseResult = await seedCase(run);
  await seedCriterion(caseResult, 'faithfulness', 'semantic', 'PASSED', 100);
  await seedCriterion(caseResult, 'keyFacts', 'rule', 'PASSED', 100);
  const queue = await responseData(fixture.api('get', `/profiles/${approved.profileId}/blind-reviews`, 'viewer'), 200);
  expect(queue).toEqual(expect.arrayContaining([
    expect.objectContaining({ criterionKey: 'faithfulness', method: 'semantic' }),
    expect.objectContaining({ criterionKey: 'keyFacts', method: 'rule' }),
  ]));
});

test('TC_SCR_16 displays a legacy passed run with a judge error as incomplete', async () => {
  const run = await seedRun({ id: 'legacy-run' });
  const caseResult = await seedCase(run);
  await seedCriterion(caseResult, 'faithfulness', 'semantic', 'PASSED', 100);
  await seedCriterion(caseResult, 'completeness', 'semantic', 'ERROR', null);
  const data = await responseData(fixture.api('get', runPath(run.id), 'viewer'), 200);
  expect(data).toMatchObject({ verdict: 'INCOMPLETE', summary: { errorCriteriaCount: 1 } });
});

test('TC_SCR_17 requires two to four distinct run IDs for comparison', async () => {
  for (const body of [{}, { runIds: ['r1'] }, { runIds: ['r1', 'r1'] }, { runIds: ['r1', 'r2', 'r3', 'r4', 'r5'] }]) {
    await expectError(fixture.api('post', '/comparisons', 'viewer').send(body), 422, {
      code: 'INVALID_COMPARISON', message: 'Choose two to four distinct evaluation runs',
    });
  }
});

test('TC_SCR_18 rejects a report export while the run is active', async () => {
  const run = await seedRun({ id: 'export-active', executionStatus: 'RUNNING', verdict: 'INCOMPLETE' });
  try {
    await expectError(fixture.api('get', `${runPath(run.id)}/report`).query({ format: 'json' }), 422, {
      code: 'RUN_ACTIVE', message: 'Wait for a terminal run before exporting',
    });
  } finally {
    await fixture.api('post', `${runPath(run.id)}/cancel`);
  }
});

test('TC_SCR_19 denies viewers access to regrade, review, and export actions', async () => {
  const { api } = fixture;
  for (const response of [
    api('post', '/runs/r1/regrade', 'viewer').send({}),
    api('post', '/criterion-results/cr1/reviews', 'viewer').send({ verdict: 'PASSED', score: 100, rationale: 'Matches policy.' }),
    api('get', '/runs/r1/report', 'viewer').query({ format: 'json' }),
  ]) {
    await expectError(response, 403, { code: 'CAPABILITY_DENIED' });
  }
});

test('TC_SCR_23 requires a JWT for run results and downloadable reports', async () => {
  for (const path of ['/runs/r1', '/runs/r1/cases', '/case-results/cr1', '/runs/r1/report?format=pdf']) {
    await expectError(fixture.api('get', path, 'anonymous'), 401, { message: 'Token not found!' });
  }
});

test('TC_SCR_24 queues a run for an approved benchmark', async () => {
  const { api } = fixture;
  const data = await responseData(api('post', '/runs').send({
    profileVersionId: approved.id, targetVersionId: target.versionId, idempotencyKey: 's5-run-01',
  }), 202);
  try {
    expect(data.id).toMatch(/\S/);
  } finally {
    if (data.id) await api('post', `${runPath(data.id)}/cancel`);
  }
});

test('TC_SCR_25 rejects a run for a draft benchmark', async () => {
  const draft = (await fixture.createDraft()).versions[0];
  await expectError(fixture.api('post', '/runs').send({
    profileVersionId: draft.id, targetVersionId: target.versionId, idempotencyKey: 's5-draft-run',
  }), 422, { code: 'PROFILE_NOT_APPROVED', message: 'Approve the benchmark before running' });
});

test('TC_SCR_26 records a canceled execution when an active run is canceled', async () => {
  const { api } = fixture;
  const run = await seedRun({ id: 'cancel-active', executionStatus: 'RUNNING', verdict: 'INCOMPLETE' });
  await api('post', `${runPath(run.id)}/cancel`);
  const data = await responseData(api('get', runPath(run.id)), 200);
  expect(data.executionStatus).toBe('CANCELED');
});

test('TC_SCR_27 links a rerun to its terminal parent', async () => {
  const { api } = fixture;
  const queued = await responseData(api('post', `${runPath(baseline.id)}/rerun`).send({ idempotencyKey: 's5-rerun-01' }), 202);
  try {
    const data = await responseData(api('get', runPath(queued.id)), 200);
    expect(data.parentRunId).toBe('r1');
  } finally {
    if (queued.id) await api('post', `${runPath(queued.id)}/cancel`);
  }
});

test('TC_SCR_28 exposes the recommendation for a failed criterion in case detail', async () => {
  const { db, api } = fixture;
  const run = await seedRun({ id: 'failed-run', verdict: 'FAILED', summary: { score: 0, partial: false } });
  const caseResult = await seedCase(run, { id: 'cr1', verdict: 'FAILED' });
  const [grade] = await evaluateCase(approved.cases[0].definition, approved.definition, [{
    responses: [{ answer: 'Returns are allowed.' }],
  }], []);
  await db.aiEvaluationCriterionResult.create({ data: { caseResultId: caseResult.id, ...grade } });
  const cases = await responseData(api('get', `${runPath(run.id)}/cases`, 'viewer'), 200);
  const failedCase = cases.find(item => item.verdict === 'FAILED');
  const data = await responseData(api('get', `/case-results/${failedCase.id}`, 'viewer'), 200);
  expect(data.criteria.find(item => item.criterionKey === grade.criterionKey).details.recommendation).toBe(
    'Compare the observed response with the source document and approved expectation; fix target behavior and rerun.',
  );
});

test('TC_SCR_29 downloads JSON and PDF evaluation reports with the expected filenames', async () => {
  const path = `${runPath(baseline.id)}/report`;
  const json = await fixture.api('get', path).query({ format: 'json' }).expect(200);
  expect(json.headers['content-type']).toMatch(/^application\/json(?:;|$)/);
  expect(json.headers['content-disposition']).toBe('attachment; filename="chatbot-evaluation-r1.json"');
  expect(json.body.id).toBe('r1');

  const pdf = await bufferResponse(fixture.api('get', path).query({ format: 'pdf' })).expect(200);
  expect(pdf.headers['content-type']).toMatch(/^application\/pdf(?:;|$)/);
  expect(pdf.headers['content-disposition']).toBe('attachment; filename="chatbot-evaluation-r1.pdf"');
  expect(pdf.body.subarray(0, 5).toString('ascii')).toBe('%PDF-');
});

test('TC_SCR_30 ranks completed runs only when evaluation contracts match', async () => {
  await seedRun({ id: 'r2' });
  await seedRun({ id: 'r3', manifest: { ...baseline.manifest, profileHash: 'hash-B' } });
  for (const [second, expected] of [
    ['r2', { compatible: true, rankable: true, warning: null }],
    ['r3', { compatible: false, rankable: false, warning: 'Evaluation contracts differ; results are not directly comparable.' }],
  ]) {
    const data = await responseData(fixture.api('post', '/comparisons', 'viewer').send({ runIds: ['r1', second] }), 200);
    expect(data).toMatchObject(expected);
  }
});
