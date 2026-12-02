import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from '@jest/globals';
import { evaluationFixture, knowledgeCase, responseData } from '../evaluation-fixture.mjs';

const passed = 'PASSED';
const failed = 'FAILED';
const passReview = { verdict: passed, score: 100, rationale: 'Matches policy.' };
const judgeA = { model: 'judge-a', promptVersion: 'v1' };
let fixture, target, shared;
const api = (...args) => fixture.api(...args);
const profilePath = (profile, path) => `/profiles/${profile.id}/${path}`;
const reviewPath = id => `/criterion-results/${id}/reviews`;
const review = (id, body, actor) => api('post', reviewPath(id), actor).send(body);
const getCalibration = profile => responseData(api('get', profilePath(profile, 'calibration')), 200);
const getQueue = profile => responseData(api('get', profilePath(profile, 'blind-reviews')), 200);

async function seedProfile(rows) {
  if (!rows.length) return fixture.createDraft();
  const benchmark = await fixture.benchmark(rows.map((row, index) => knowledgeCase({ caseKey: `case-${index}`, risk: row.risk || 'LOW' })));
  const { db, project, owner } = fixture;
  const cases = await db.aiEvaluationTestCase.findMany({ where: { profileVersionId: benchmark.id }, orderBy: { caseKey: 'asc' } });
  const run = await db.aiEvaluationRun.create({ data: {
    projectId: project.id, targetVersionId: target.versionId, profileVersionId: benchmark.id,
    jobId: randomUUID(), idempotencyKey: randomUUID(), executionStatus: 'COMPLETED', manifest: {}, finishedAt: new Date(),
  } });

  const ids = [];
  for (const [index, row] of rows.entries()) {
    const status = row.status || passed;
    const result = await db.aiEvaluationCaseResult.create({ data: {
      runId: run.id, testCaseId: cases[index].id, executionStatus: 'COMPLETED', verdict: status,
    } });
    const criterion = await db.aiEvaluationCriterionResult.create({ data: {
      ...(row.id ? { id: row.id } : {}), caseResultId: result.id, criterionKey: 'correctness',
      method: row.evaluator ? 'semantic' : 'rule', status, score: status === passed ? 100 : 0,
      reason: 'Matches policy', evidenceRefs: [], details: {}, evaluator: row.evaluator || {},
    } });
    ids.push(criterion.id);
    if (row.human) await db.aiEvaluationHumanReview.create({ data: {
      criterionResultId: criterion.id, reviewerId: owner.id, verdict: row.human,
      score: row.human === passed ? 100 : 0, rationale: 'Seeded review', createdAt: new Date('2026-01-01T00:00:00Z'),
    } });
  }
  return { id: benchmark.profileId, ids };
}

beforeAll(async () => {
  fixture = await evaluationFixture();
  target = await fixture.target('Calibration fixture');
  shared = await seedProfile([{ evaluator: judgeA }]);
}, 240_000);

afterAll(async () => { await fixture?.close(); });

test('TC_CAL_01 removes a reviewed criterion from the blind queue', async () => {
  const profile = await seedProfile([{}]);
  const [{ criterionResultId }] = await getQueue(profile);
  await review(criterionResultId, { verdict: failed, score: 50, rationale: 'The answer omitted the refund window.' }).expect(201);
  expect(await getQueue(profile)).toEqual([]);
});

test('TC_CAL_02 rejects invalid review verdict, rationale, score, and extra fields', async () => {
  for (const mutation of [
    { score: -1 }, { score: 101 }, { score: 'NaN' }, { score: undefined },
    { rationale: ' ' }, { rationale: 'a'.repeat(10001) }, { rationale: undefined },
    { verdict: 'MAYBE' }, { verdict: undefined }, { extraField: true },
  ]) {
    const response = await review(shared.ids[0], { ...passReview, ...mutation }).expect(422);
    expect(response.body.code).toBe('INVALID_INPUT');
  }
});

test('TC_CAL_03 excludes non-binary human verdicts from comparable pairs', async () => {
  for (const verdict of ['INSUFFICIENT_EVIDENCE', 'NOT_APPLICABLE']) {
    const profile = await seedProfile([{ human: passed }, {}]);
    await review(profile.ids[1], { verdict, score: null, rationale: 'Missing evidence context.' }).expect(201);
    expect((await getCalibration(profile)).comparable).toBe(1);
  }
});

test('TC_CAL_04 reports the six-pair agreement metrics', async () => {
  const pairs = [[passed, passed, 100], [passed, passed, 100], [passed, failed, 50],
    [failed, passed, 50], [failed, failed, 0], [failed, failed, 0]];
  const profile = await seedProfile(pairs.map(([status]) => ({ status, evaluator: judgeA })));
  for (const [index, [, verdict, score]] of pairs.entries()) {
    await review(profile.ids[index], { verdict, score, rationale: 'Policy checked' }).expect(201);
  }
  const result = await getCalibration(profile);
  expect(result.comparable).toBe(6);
  expect(result.confusionMatrix).toEqual({ bothPass: 2, judgePassHumanFail: 1, judgeFailHumanPass: 1, bothFail: 2 });
  for (const [actual, expected] of [
    [result.agreementRate, 2 / 3], [result.expectedAgreement, 0.5], [result.cohensKappa, 1 / 3],
    [result.meanAbsoluteScoreDifference, 100 / 6], [result.overall.gwetAc1, 1 / 3],
  ]) {
    expect(actual).toEqual(expect.any(Number));
    expect(Math.abs(actual - expected)).toBeLessThanOrEqual(1e-9);
  }
});

test('TC_CAL_05 reports kappa for empty, discordant, perfect, and degenerate pairs', async () => {
  for (const [pairs, kappa] of [
    [[], null], [[[passed, failed]], 0], [[[passed, passed], [failed, failed]], 1], [[[passed, passed], [passed, passed]], null],
  ]) {
    const profile = await seedProfile(pairs.map(([status, human]) => ({ status, human })));
    expect((await getCalibration(profile)).cohensKappa).toBe(kappa);
  }
});

test('TC_CAL_07 limits the calibration cohort to the dominant judge version', async () => {
  const profile = await seedProfile([
    ...Array.from({ length: 6 }, () => ({ human: passed, evaluator: judgeA })),
    { status: failed, human: failed, evaluator: { model: 'judge-b', promptVersion: 'v1' } },
    { status: failed, human: failed },
  ]);
  expect(await getCalibration(profile)).toMatchObject({ comparable: 8, overall: { n: 6 }, excludedOtherJudgeVersions: 2 });
});

test('TC_CAL_08 denies review submission by a viewer', async () => {
  const response = await review(shared.ids[0], { ...passReview, rationale: 'Matches the policy.' }, 'viewer').expect(403);
  expect(response.body).toMatchObject({ code: 'CAPABILITY_DENIED', message: 'Your role does not allow this action' });
});

function calibrationRequests(actor) {
  return [
    api('get', profilePath(shared, 'calibration'), actor),
    api('get', profilePath(shared, 'blind-reviews'), actor),
    review(shared.ids[0], passReview, actor),
  ];
}

test('TC_CAL_09 hides calibration and reviews from non-members', async () => {
  for (const request of calibrationRequests('outsider')) {
    expect((await request.expect(404)).body).toMatchObject({ code: 'PROJECT_NOT_FOUND', message: 'Project not found' });
  }
});

test('TC_CAL_10 requires authentication for calibration and review endpoints', async () => {
  for (const request of calibrationRequests('anonymous')) {
    expect((await request.expect(401)).body.message).toBe('Token not found!');
  }
});

test('TC_CAL_11 allows viewers to read calibration and blind reviews', async () => {
  for (const path of ['calibration', 'blind-reviews']) {
    await api('get', profilePath(shared, path), 'viewer').expect(200);
  }
});

test('TC_CAL_12 omits AI verdict details from the blind review item', async () => {
  const item = (await getQueue(shared)).find(row => row.criterionResultId === shared.ids[0]);
  expect(item).toBeDefined();
  for (const key of ['status', 'score', 'reason', 'evaluator']) expect(item).not.toHaveProperty(key);
});

test('TC_CAL_13 uses the latest review in the confusion matrix', async () => {
  const profile = await seedProfile([{ human: failed }]);
  await review(profile.ids[0], { verdict: passed, score: 100, rationale: 'Rechecked the policy.' }).expect(201);
  expect((await getCalibration(profile)).confusionMatrix)
    .toEqual({ bothPass: 1, judgePassHumanFail: 0, judgeFailHumanPass: 0, bothFail: 0 });
});

test('TC_CAL_14 includes only high-risk disagreements', async () => {
  const profile = await seedProfile([
    { id: 'c-high-disagree', risk: 'HIGH', status: passed, human: failed },
    { id: 'c-high-agree', risk: 'HIGH', status: passed, human: passed },
    { id: 'c-low-disagree', risk: 'LOW', status: failed, human: passed },
  ]);
  expect((await getCalibration(profile)).highRiskDisagreements).toEqual(['c-high-disagree']);
});
