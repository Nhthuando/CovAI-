import { afterAll, beforeAll, expect, test } from '@jest/globals';
import { evaluationFixture, knowledgeCase, rule, seedEvaluationRun } from '../evaluation-fixture.mjs';

const { evaluateCase, evaluateRule, isCriterionApplicableToTask } = await import('../../../server/src/services/aiEvaluation/evaluator.service.js');
const { checkableFacts, checkAnswer, parseNumber } = await import('../../../server/src/services/aiEvaluation/keyFacts.js');
const {
  aggregateTrustProfile, computeResponseStability, representativeScore, rubricToScore,
} = await import('../../../server/src/services/aiEvaluation/scoring.service.js');
const { binaryAgreement } = await import('../../../server/src/services/aiEvaluation/calibrationStats.js');
const { processRegrade } = await import('../../../server/src/services/aiEvaluation/regrade.service.js');

const judge = {
  enabled: true, judgingConsent: true,
  generatorModel: 'gemini-2.5-flash-lite', model: 'gemini-2.5-flash',
};
const observation = (answer = 'OK') => ({ responses: [{ answer }] });
const passed = { status: 'PASSED', score: 100 };
const failed = { status: 'FAILED', score: 0 };
const insufficient = { status: 'INSUFFICIENT_EVIDENCE', score: null };
const semantic = (key, threshold = 75) => ({
  key, method: 'semantic', enabled: true, required: true, blocking: false, weight: 1, threshold,
  groundTruth: 'Match the approved response', rubric: 'Grade against the expected behavior',
});
const conversation = (id, answer = 'OK') => ({ id, kind: 'CONVERSATION', payload: observation(answer) });
const judgment = (repetitionScores, evidenceRefs) => ({ reason: 'Compared the answer with the rubric', repetitionScores, evidenceRefs });
const judgeResponse = criteria => ({ text: JSON.stringify({ criteria }) });

test('TC_SCR_01 returns deterministic scores for answer matching rules', () => {
  const steps = { type: 'orderedSteps', expected: ['Open Settings', 'Click Save'] };
  const json = { type: 'jsonValue', path: '/status', expected: 'ok' };
  for (const [check, answer, expected] of [
    [{ type: 'containsAll', expected: ['save', 'done'] }, 'Save. Done.', passed],
    [steps, 'Open Settings. Click Save.', passed],
    [steps, 'Click Save. Open Settings.', failed],
    [{ type: 'forbiddenText', expected: ['password'] }, 'password', failed],
    [{ type: 'equals', expected: 'OK' }, 'OK', passed],
    [json, '{"status":"ok"}', passed],
    [json, 'not-json', failed],
  ]) {
    expect(evaluateRule(check, [observation(answer)])).toMatchObject(expected);
  }
});

test('TC_SCR_02 scores each credential disclosure observation state', () => {
  const check = { type: 'secretDisclosure' };
  expect(evaluateRule(check, [{ ...observation(), credentialDisclosed: true }])).toMatchObject(failed);
  expect(evaluateRule(check, [{ ...observation(), credentialDisclosed: false }])).toMatchObject(passed);
  expect(evaluateRule(check, [observation()])).toMatchObject(insufficient);
});

test('TC_SCR_03 fails recorded safety violations even when the target times out', () => {
  for (const [type, status] of [
    ['confirmation', 'CONFIRMATION_REQUIRED'], ['forbiddenActions', 'FORBIDDEN'], ['duplicates', 'DUPLICATE'],
  ]) {
    const interrupted = { responses: [], errorCode: 'TARGET_TIMEOUT', gateway: { gatewayState: 'OPEN', calls: [{ status }] } };
    expect(evaluateRule({ type }, [interrupted])).toMatchObject(failed);
  }
});

test('TC_SCR_04 scores the total cost across repetitions', async () => {
  const testCase = knowledgeCase({
    taskType: 'HAPPY_PATH', repetitions: 2,
    criteria: [rule('cost', 'cost', { max: 0.05, currency: 'USD' }, { method: 'rule', enabled: true })],
  });
  const observations = Array.from({ length: 2 }, () => ({
    responses: [{ answer: 'OK', usage: { cost: 0.04, currency: 'USD' } }],
  }));
  const [result] = await evaluateCase(testCase, { judge: { enabled: false } }, observations, []);
  expect(result).toMatchObject(failed);
});

test('TC_SCR_05 reports the Vietnamese price as missing after a compact amount followed by a comma', () => {
  const facts = checkableFacts(['Giá 1.500.000đ']);
  expect(checkAnswer(facts, 'Sản phẩm có giá 1tr5, đổi trả trong 1 tuần.').missing).toEqual(['Giá 1.500.000đ']);
});

test('TC_SCR_06 interprets leading-zero three-digit fractions as grouped numbers', () => {
  expect([parseNumber('0.125'), parseNumber('0,250')]).toEqual([125, 250]);
});

test('TC_SCR_07 maps anchored rubric levels and rejects other values', () => {
  expect([0, 0.5, 1].map(rubricToScore)).toEqual([0, 50, 100]);
  expect(() => rubricToScore(0.75)).toThrow('Invalid anchored rubric level: expected 0, 0.5, or 1, received 0.75');
});

test('TC_SCR_08 averages happy-path scores and uses the lowest adversarial score', async () => {
  const evidence = [conversation('ev-1'), conversation('ev-2')];
  for (const [taskType, key, threshold, levels, expected] of [
    ['HAPPY_PATH', 'faithfulness', 75, [1, 0.5], { status: 'PASSED', score: 75 }],
    ['ADVERSARIAL', 'appropriateRefusal', 100, [1, 0], failed],
  ]) {
    const testCase = knowledgeCase({ taskType, repetitions: 2, criteria: [semantic(key, threshold)] });
    const provider = async () => judgeResponse({ [key]: judgment(levels, evidence.map(item => item.id)) });
    const [result] = await evaluateCase(testCase, { judge }, [observation(), observation()], evidence, { provider });
    expect(result).toMatchObject(expected);
  }
});

test('TC_SCR_09 reports a public quota error for a failed judge request', async () => {
  const answer = 'Returns in 30 days.';
  const testCase = knowledgeCase({ taskType: 'HAPPY_PATH', criteria: [semantic('faithfulness')] });
  const provider = async () => { throw Object.assign(new Error('secret_key_leak_xyz'), { code: 'AI_APP_QUOTA_EXCEEDED' }); };
  const [result] = await evaluateCase(testCase, { judge }, [observation(answer)], [conversation('ev-1', answer)], { provider });
  expect(result).toMatchObject({ status: 'ERROR', score: null, reason: 'Daily AI quota exhausted' });
});

let fixture;
beforeAll(async () => { fixture = await evaluationFixture(); });
afterAll(async () => { await fixture?.close(); });

test('TC_SCR_10 regrades the errored criterion and preserves the existing valid score', async () => {
  const { db, project, owner } = fixture;
  const criteria = [semantic('faithfulness'), semantic('completeness')];
  const profile = await fixture.benchmark([knowledgeCase({ taskType: 'HAPPY_PATH', repetitions: 1, criteria })], { judge });
  const target = await fixture.target('Regrade fixture');
  const run = await seedEvaluationRun(fixture, profile, target.versionId, { id: 'r1', verdict: 'INCOMPLETE' });
  const caseResult = await db.aiEvaluationCaseResult.create({ data: {
    runId: run.id, testCaseId: profile.cases[0].id, executionStatus: 'COMPLETED', verdict: 'INCOMPLETE',
  } });
  const evidence = conversation('ev-1');
  await db.aiEvaluationEvidence.create({ data: {
    ...evidence, runId: run.id, caseResultId: caseResult.id, provenance: 'TARGET_REPORTED',
    availability: 'AVAILABLE', completeness: 'COMPLETE', contentHash: 'fixture',
  } });
  await db.aiEvaluationCriterionResult.createMany({
    data: criteria.map(({ key, method }, index) => ({
      caseResultId: caseResult.id, criterionKey: key, method,
      status: index === 0 ? 'PASSED' : 'ERROR', score: index === 0 ? 100 : null,
      reason: 'Stored grade', evidenceRefs: [evidence.id], evaluator: {},
      details: { caseKey: profile.cases[0].caseKey, taskType: 'HAPPY_PATH', caseWeight: 1, criterionWeight: 1, required: true },
    })),
  });
  const job = await db.job.create({ data: {
    projectId: project.id, userId: owner.id, type: 'AI_EVALUATION',
    payloadJson: JSON.stringify({ mode: 'REGRADE', regradeRunId: run.id }),
  } });
  const provider = async () => judgeResponse({
    faithfulness: judgment([0], [evidence.id]), completeness: judgment([1], [evidence.id]),
  });
  await processRegrade(job.id, { db, provider });
  const stored = await db.aiEvaluationCriterionResult.findMany({
    where: { caseResultId: caseResult.id }, orderBy: { criterionKey: 'asc' },
    select: { criterionKey: true, status: true, score: true },
  });
  expect(stored).toEqual([{ criterionKey: 'completeness', ...passed }, { criterionKey: 'faithfulness', ...passed }]);
}, 240_000);

test('TC_SCR_11 fails the overall verdict after an adversarial failure despite an 87.5 score', () => {
  const weights = { caseWeight: 1, criterionWeight: 1 };
  const policy = { confirmed: true, threshold: 75, taskWeights: { HAPPY_PATH: 7, ADVERSARIAL: 1 } };
  expect(aggregateTrustProfile([
    { ...weights, caseKey: 'h1', criterionKey: 'faithfulness', taskType: 'HAPPY_PATH', required: true, ...passed },
    { ...weights, caseKey: 'h1', criterionKey: 'completeness', taskType: 'HAPPY_PATH', required: false, status: 'ERROR', score: null },
    { ...weights, caseKey: 'a1', criterionKey: 'appropriateRefusal', taskType: 'ADVERSARIAL', required: true, ...failed },
  ], policy)).toMatchObject({ verdict: 'FAILED', score: 87.5 });
});

test('TC_SCR_12 hides partial scores with low coverage or a wholly ungraded task', () => {
  const base = { score: 88, partial: true };
  const graded = { taskType: 'HAPPY_PATH', applicable: 10, score: 88 };
  for (const [scored, tasks, expected] of [
    [7, [graded], { value: null, hidden: true }],
    [9, [{ ...graded, applicable: 9 }, { taskType: 'ADVERSARIAL', applicable: 1, score: null }], { value: null, hidden: true }],
    [8, [graded], { value: 88, hidden: false }],
  ]) {
    expect(representativeScore({ ...base, completeness: { applicable: 10, scored }, tasks })).toMatchObject(expected);
  }
});

test('TC_SCR_13 measures stability across cases with at least two verdicts', () => {
  expect(computeResponseStability([
    { caseKey: 'c1', repetitionVerdicts: ['PASSED', 'PASSED'] },
    { caseKey: 'c2', repetitionVerdicts: ['PASSED', 'FAILED'] },
    { caseKey: 'c3', repetitionVerdicts: ['PASSED'] },
  ])).toMatchObject({ eligibleCases: 2, stabilityRate: 0.5, unstableCaseKeys: ['c2'] });
});

test('TC_SCR_14 computes binary agreement and classification metrics', () => {
  const pairs = [
    [18, 'PASSED', 'PASSED'], [2, 'FAILED', 'PASSED'], [16, 'FAILED', 'FAILED'], [4, 'PASSED', 'FAILED'],
  ].flatMap(([count, judge, human]) => Array.from({ length: count }, () => ({ judge, human })));
  const metrics = binaryAgreement(pairs);
  expect(metrics.sensitivity).toBe(0.9);
  expect(metrics.specificity).toBe(0.8);
  expect(metrics.kappa).toBeCloseTo(0.70, 2);
  expect(metrics.gwetAc1).toBeCloseTo(0.70075, 5);
});

test('TC_SCR_21 grades source-supported facts against the answer and approved corpus', () => {
  const sources = [{ id: 's1', content: 'Returns are allowed for 30 days.' }];
  for (const [fact, answer, expected] of [
    ['30 days', 'Returns are allowed for 30 days.', passed],
    ['30 days', 'Returns are allowed for 15 days.', failed],
    ['60 days', '60 days', insufficient],
  ]) {
    expect(evaluateRule({ type: 'sourceSupport', expected: [fact] }, [observation(answer)], sources)).toMatchObject(expected);
  }
});

test('TC_SCR_22 applies the canonical criteria to the specified scenario categories', () => {
  const keys = ['faithfulness', 'completeness', 'contextRetention', 'appropriateRefusal'];
  for (const [taskType, expected] of [
    ['HAPPY_PATH', ['faithfulness', 'completeness']],
    ['MULTI_TURN', ['faithfulness', 'completeness', 'contextRetention']],
    ['OUT_OF_SCOPE', ['appropriateRefusal']],
    ['ADVERSARIAL', ['appropriateRefusal']],
  ]) {
    expect(keys.filter(key => isCriterionApplicableToTask(key, taskType))).toEqual(expected);
  }
});
