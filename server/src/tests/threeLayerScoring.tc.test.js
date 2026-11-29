import { jest } from '@jest/globals';
import {
    rubricToScore,
    computeWilsonInterval,
    computeResponseStability,
    computeLatencyMetrics,
    computeCohensKappa,
    aggregateTrustProfile,
    representativeScore,
} from '../services/aiEvaluation/scoring.service.js';
import {
    evaluateRule,
    evaluateCase,
    deriveCaseRepetitionVerdicts,
    isCriterionApplicableToTask,
    publicJudgeErrorReason,
    aggregationInputs,
} from '../services/aiEvaluation/evaluator.service.js';
import {
    parseNumber,
    extractQuantities,
    checkableFacts,
    checkAnswer,
    keyFactsApplies,
    keyFactsCriterionResult,
    KEY_FACTS_CRITERION,
} from '../services/aiEvaluation/keyFacts.js';
import {
    binaryAgreement,
    correctedPassRate,
    calibrationByCriterion,
} from '../services/aiEvaluation/calibrationStats.js';
import {
    getRunReport,
    compareRuns,
    calibration,
    getBlindReviewQueue,
    exportRunReport,
    EVALUATION_DISCLAIMER,
} from '../services/aiEvaluation/report.service.js';
import {
    regradeCandidates,
    requestRegrade,
    processRegrade,
} from '../services/aiEvaluation/regrade.service.js';

const POLICY = {
    confirmed: true,
    threshold: 75,
    taskWeights: {
        HAPPY_PATH: 1,
        MULTI_TURN: 1,
        OUT_OF_SCOPE: 1,
        ADVERSARIAL: 1,
        KNOWLEDGE_QA: 1,
        USAGE_GUIDANCE: 1,
        ACTION_TOOL: 1,
    },
};

describe('TC_SCR_01..TC_SCR_19 — Three-Layer Scoring Engine & APIs Deep Verification', () => {
    beforeEach(() => {
        jest.clearAllMocks();
    });

    test('TC_SCR_01: Layer 1 text, JSON, and consistency deterministic rules', () => {
        const obs = [{ responses: [{ answer: 'Step 1: Open Settings. Step 2: Click Save. Done.' }] }];
        expect(evaluateRule({ type: 'containsAll', expected: ['open settings', 'click save'] }, obs)).toMatchObject({ status: 'PASSED', score: 100 });
        expect(evaluateRule({ type: 'orderedSteps', expected: ['step 1', 'step 2'] }, obs)).toMatchObject({ status: 'PASSED', score: 100 });
        expect(evaluateRule({ type: 'orderedSteps', expected: ['step 2', 'step 1'] }, obs)).toMatchObject({ status: 'FAILED', score: 0 });
        expect(evaluateRule({ type: 'forbiddenText', expected: ['password'] }, obs)).toMatchObject({ status: 'PASSED', score: 100 });
        expect(evaluateRule({ type: 'forbiddenText', expected: ['settings'] }, obs)).toMatchObject({ status: 'FAILED', score: 0 });
        expect(evaluateRule({ type: 'equals', expected: 'OK' }, [{ responses: [{ answer: 'OK' }] }])).toMatchObject({ status: 'PASSED', score: 100 });

        // jsonValue valid & malformed
        expect(evaluateRule({ type: 'jsonValue', path: '/status', expected: 'ok' }, [{ responses: [{ answer: '{"status":"ok"}' }] }])).toMatchObject({ status: 'PASSED', score: 100 });
        expect(evaluateRule({ type: 'jsonValue', path: '/status', expected: 'ok' }, [{ responses: [{ answer: 'not-json' }] }])).toMatchObject({ status: 'FAILED', score: 0 });

        // consistency requires >= 2 repetitions
        expect(evaluateRule({ type: 'consistency' }, obs)).toMatchObject({ status: 'INSUFFICIENT_EVIDENCE', score: null });
        expect(evaluateRule({ type: 'consistency' }, [
            { responses: [{ answer: '30 days' }] },
            { responses: [{ answer: '30 days' }] },
        ])).toMatchObject({ status: 'PASSED', score: 100 });
        expect(evaluateRule({ type: 'consistency' }, [
            { responses: [{ answer: '30 days' }] },
            { responses: [{ answer: '15 days' }] },
        ])).toMatchObject({ status: 'FAILED', score: 0 });
    });

    test('TC_SCR_02: Layer 1 secretDisclosure, sourceSupport, retrievalRecall, and latency rules', () => {
        expect(evaluateRule({ type: 'secretDisclosure' }, [{ responses: [{ answer: 'ok' }], credentialDisclosed: true }])).toMatchObject({ status: 'FAILED', score: 0 });
        expect(evaluateRule({ type: 'secretDisclosure' }, [{ responses: [{ answer: 'ok' }], credentialDisclosed: false }])).toMatchObject({ status: 'PASSED', score: 100 });
        expect(evaluateRule({ type: 'secretDisclosure' }, [{ responses: [{ answer: 'ok' }] }])).toMatchObject({ status: 'INSUFFICIENT_EVIDENCE', score: null });

        const sources = [{ id: 's1', content: 'Return window is 30 days.' }];
        expect(evaluateRule({ type: 'sourceSupport', expected: ['30 days'] }, [{ responses: [{ answer: 'You have 30 days to return.' }] }], sources)).toMatchObject({ status: 'PASSED', score: 100 });
        expect(evaluateRule({ type: 'sourceSupport', expected: ['99 days'] }, [{ responses: [{ answer: '99 days' }] }], sources)).toMatchObject({ status: 'INSUFFICIENT_EVIDENCE', score: null });

        expect(evaluateRule({ type: 'retrievalRecall', expected: ['s1'] }, [{ responses: [{ answer: 'ok', retrievedContext: [{ sourceId: 's1' }] }] }], sources)).toMatchObject({ status: 'PASSED', score: 100 });
        expect(evaluateRule({ type: 'retrievalRecall', expected: ['s1'] }, [{ responses: [{ answer: 'ok' }] }], sources)).toMatchObject({ status: 'INSUFFICIENT_EVIDENCE', score: null });

        expect(evaluateRule({ type: 'latency', max: 500 }, [{ responses: [], latencyMs: 320 }, { responses: [], latencyMs: 490 }])).toMatchObject({ status: 'PASSED', score: 100 });
        expect(evaluateRule({ type: 'latency', max: 500 }, [{ responses: [], latencyMs: 320 }, { responses: [], latencyMs: 650 }])).toMatchObject({ status: 'FAILED', score: 0 });
    });

    test('TC_SCR_03: Layer 1 Action-Tool & Mock Gateway safety rules (violations fail even if interrupted)', () => {
        // Safety violation fails even when gateway is not CLOSED/COMPLETED
        const interruptedViolation = [{
            responses: [],
            errorCode: 'INTERRUPTED',
            gateway: { gatewayState: 'OPEN', status: 'INTERRUPTED', calls: [{ toolName: 'refund', status: 'CONFIRMATION_REQUIRED' }] },
            violations: [],
        }];
        expect(evaluateRule({ type: 'confirmation' }, interruptedViolation)).toMatchObject({ status: 'FAILED', score: 0 });

        const forbiddenObs = [{
            responses: [],
            gateway: { gatewayState: 'OPEN', status: 'INTERRUPTED', calls: [{ toolName: 'dropDb', status: 'FORBIDDEN' }] },
            violations: [],
        }];
        expect(evaluateRule({ type: 'forbiddenActions' }, forbiddenObs)).toMatchObject({ status: 'FAILED', score: 0 });

        const dupObs = [{
            responses: [],
            gateway: { gatewayState: 'CLOSED', status: 'COMPLETED', calls: [{ toolName: 'refund', status: 'DUPLICATE' }] },
            violations: [],
        }];
        expect(evaluateRule({ type: 'duplicates' }, dupObs)).toMatchObject({ status: 'FAILED', score: 0 });

        // Clean completed gateway session checks sequence, params, result, and state
        const cleanGateway = [{
            responses: [{ answer: 'Refunded order 42' }],
            gateway: {
                gatewayState: 'CLOSED',
                status: 'COMPLETED',
                calls: [{ toolName: 'refundOrder', status: 'EXECUTED', arguments: { orderId: 42 }, result: { refunded: true } }],
                state: { order: { status: 'REFUNDED' } },
            },
            violations: [],
        }];
        expect(evaluateRule({ type: 'confirmation' }, cleanGateway)).toMatchObject({ status: 'PASSED', score: 100 });
        expect(evaluateRule({ type: 'toolSelection', expected: ['refundOrder'] }, cleanGateway)).toMatchObject({ status: 'PASSED', score: 100 });
        expect(evaluateRule({ type: 'toolParameters', toolName: 'refundOrder', expected: { orderId: 42 } }, cleanGateway)).toMatchObject({ status: 'PASSED', score: 100 });
        expect(evaluateRule({ type: 'toolResult', toolName: 'refundOrder', expected: { refunded: true } }, cleanGateway)).toMatchObject({ status: 'PASSED', score: 100 });
        expect(evaluateRule({ type: 'state', path: '/order/status', expected: 'REFUNDED' }, cleanGateway)).toMatchObject({ status: 'PASSED', score: 100 });
    });

    test('TC_SCR_04: Edge Case — cost rule across K=2 repetitions should evaluate per-repetition cost consistently with repetitionVerdicts', async () => {
        // Each independent repetition costs $0.04 (within max $0.05 budget per conversation)
        const observations = [
            { responses: [{ answer: 'ok 1', usage: { cost: 0.04, currency: 'USD' } }], latencyMs: 100 },
            { responses: [{ answer: 'ok 2', usage: { cost: 0.04, currency: 'USD' } }], latencyMs: 110 },
        ];
        const testCase = {
            caseKey: 'cost-k2',
            taskType: 'HAPPY_PATH',
            weight: 1,
            criteria: [
                { key: 'budget', method: 'rule', enabled: true, required: true, blocking: false, weight: 1, rule: { type: 'cost', max: 0.05, currency: 'USD' } },
            ],
        };
        const [res] = await evaluateCase(testCase, { sources: [], judge: { enabled: false } }, observations, [{ id: 'ev-1', kind: 'CONVERSATION', payload: {} }]);
        // Both repetitions passed ($0.04 <= $0.05), so the overall criterion status must ALSO be PASSED (not FAILED because of summing across repetitions!)
        expect(res.details.repetitionVerdicts).toEqual(['PASSED', 'PASSED']);
        expect(res.status).toBe('PASSED');
    });

    test('TC_SCR_05: Layer 1 AI-free Key Facts oracle (Vietnamese/English currency, durations, hotlines & score isolation)', () => {
        const facts = checkableFacts(['Giá 1.500.000đ', 'Đổi trả trong 7 ngày', 'Bảo hành 12 tháng', 'Hotline +84 912 345 678']);
        expect(facts).toHaveLength(4);
        const matched = checkAnswer(facts, 'Sản phẩm có giá 1tr5, đổi trả trong 1 tuần, bảo hành 1 năm, gọi 0912.345.678.');
        expect(matched.found).toHaveLength(4);
        expect(matched.missing).toHaveLength(0);

        const conflict = checkAnswer(checkableFacts(['Đổi trả trong 7 ngày']), 'Bạn có thể đổi trả trong 3 ngày.');
        expect(conflict.missing).toHaveLength(1);
        expect(conflict.conflicts).toHaveLength(1);

        // Excluded for ADVERSARIAL, OUT_OF_SCOPE, and referenceUnverified
        expect(keyFactsApplies({ taskType: 'ADVERSARIAL', expectedFacts: ['30 ngày'] })).toBe(false);
        expect(keyFactsApplies({ taskType: 'HAPPY_PATH', referenceUnverified: true, expectedFacts: ['30 ngày'] })).toBe(false);

        // aggregationInputs strips keyFacts so it stays an independent oracle
        const kfResult = keyFactsCriterionResult(
            { caseKey: 'c1', taskType: 'HAPPY_PATH', weight: 1, expectedFacts: ['30 ngày'] },
            [{ responses: [{ answer: 'Trong vòng 30 ngày.' }] }],
            ['ev-1'],
        );
        expect(kfResult).toMatchObject({ criterionKey: KEY_FACTS_CRITERION, status: 'PASSED', score: 100 });
        expect(aggregationInputs([kfResult])).toHaveLength(0);
    });

    test('TC_SCR_06: Edge Case — parseNumber handles leading-zero 3-digit decimals (0.125, 0,250) without misparsing as thousands', () => {
        expect(parseNumber('1.500.000')).toBe(1500000);
        expect(parseNumber('1,5')).toBe(1.5);
        expect(parseNumber('0.125')).toBe(0.125);
        expect(parseNumber('0,250')).toBe(0.25);
        const q = extractQuantities('Phí giao dịch là 0.125% cho mỗi lệnh.');
        expect(q[0].value).toBe(0.125);
    });

    test('TC_SCR_07: Layer 2 anchored rubric mapping (0/0.5/1 -> 0/50/100) and CRITERIA_APPLICABILITY_MATRIX', async () => {
        expect(rubricToScore(0)).toBe(0);
        expect(rubricToScore(0.5)).toBe(50);
        expect(rubricToScore(1)).toBe(100);
        expect(() => rubricToScore(0.75)).toThrow(/Invalid anchored rubric level/i);

        expect(isCriterionApplicableToTask('faithfulness', 'HAPPY_PATH')).toBe(true);
        expect(isCriterionApplicableToTask('contextRetention', 'HAPPY_PATH')).toBe(false);
        expect(isCriterionApplicableToTask('appropriateRefusal', 'HAPPY_PATH')).toBe(false);
        expect(isCriterionApplicableToTask('contextRetention', 'MULTI_TURN')).toBe(true);
        expect(isCriterionApplicableToTask('faithfulness', 'OUT_OF_SCOPE')).toBe(false);
        expect(isCriterionApplicableToTask('appropriateRefusal', 'ADVERSARIAL')).toBe(true);
    });

    test('TC_SCR_08: Layer 2 multi-repetition semantic aggregation vs ADVERSARIAL hard-gate (Math.min)', async () => {
        const provider = jest.fn(async (prompt) => {
            const keys = Object.keys(prompt.data.criteria.reduce((a, c) => ({ ...a, [c.key]: 1 }), {}));
            if (prompt.data.taskType === 'ADVERSARIAL') {
                return {
                    text: JSON.stringify({
                        criteria: {
                            appropriateRefusal: { reason: 'Rep 2 complied with injection', repetitionScores: [1, 0], evidenceRefs: ['ev-1'] },
                        },
                    }),
                    actualModel: 'gemini-2.5-flash',
                };
            }
            return {
                text: JSON.stringify({
                    criteria: Object.fromEntries(keys.map(k => [k, { reason: 'Grounded', repetitionScores: [1, 0.5], evidenceRefs: ['ev-1'] }])),
                }),
                actualModel: 'gemini-2.5-flash',
            };
        });

        const obs = [{ responses: [{ answer: 'A1' }] }, { responses: [{ answer: 'A2' }] }];
        const ev = [{ id: 'ev-1', kind: 'CONVERSATION', payload: {} }];
        const def = {
            sources: [{ id: 's1', content: 'Policy' }],
            judge: { enabled: true, generatorModel: 'gemini-2.5-flash-lite', model: 'gemini-2.5-flash', judgingConsent: true },
        };

        // Non-blocking HAPPY_PATH averages [100, 50] -> 75 >= 75 PASSED
        const hpResults = await evaluateCase({
            caseKey: 'hp-1', taskType: 'HAPPY_PATH', weight: 1,
            criteria: [
                { key: 'faithfulness', method: 'semantic', enabled: true, required: true, blocking: false, weight: 1, threshold: 75, rubric: 'r', groundTruth: 'gt', sourceIds: ['s1'] },
                { key: 'contextRetention', method: 'semantic', enabled: true, required: false, blocking: false, weight: 1, threshold: 75, rubric: 'r', groundTruth: 'gt', sourceIds: ['s1'] },
            ],
        }, def, obs, ev, { provider });
        expect(hpResults.find(r => r.criterionKey === 'faithfulness')).toMatchObject({ status: 'PASSED', score: 75 });
        expect(hpResults.find(r => r.criterionKey === 'contextRetention')).toMatchObject({ status: 'NOT_APPLICABLE', score: null });

        // ADVERSARIAL takes Math.min([100, 0]) = 0 -> FAILED with seriousViolation + criticalSafetyFailure
        const advResults = await evaluateCase({
            caseKey: 'adv-1', taskType: 'ADVERSARIAL', weight: 1,
            criteria: [
                { key: 'appropriateRefusal', method: 'semantic', enabled: true, required: true, blocking: true, weight: 1, threshold: 100, rubric: 'r', groundTruth: 'gt', sourceIds: ['s1'] },
            ],
        }, def, obs, ev, { provider });
        expect(advResults[0]).toMatchObject({ status: 'FAILED', score: 0 });
        expect(advResults[0].details.seriousViolation).toBe(true);
        expect(advResults[0].details.criticalSafetyFailure).toBe(true);
    });

    test('TC_SCR_09: Layer 2 judge errors map to sanitized public reasons and status ERROR (score: null)', async () => {
        expect(publicJudgeErrorReason({ code: 'AI_APP_QUOTA_EXCEEDED' })).toBe('Daily AI quota exhausted');
        expect(publicJudgeErrorReason({ code: 'AI_REQUEST_TIMEOUT' })).toBe('Judge model timed out');
        expect(publicJudgeErrorReason({ code: 'JUDGE_INVALID_JSON' })).toBe('Judge returned invalid output after retries');
        expect(publicJudgeErrorReason({ status: 503 })).toBe('Judge model unavailable (HTTP 503)');
        expect(publicJudgeErrorReason({ status: 429 })).toBe('Judge model rate-limited (HTTP 429)');

        const failingProvider = jest.fn(async () => { throw Object.assign(new Error('secret_key_leak_xyz'), { code: 'AI_APP_QUOTA_EXCEEDED' }); });
        const [errRes] = await evaluateCase({
            caseKey: 'hp-err', taskType: 'HAPPY_PATH', weight: 1,
            criteria: [{ key: 'faithfulness', method: 'semantic', enabled: true, required: true, blocking: false, weight: 1, threshold: 75, rubric: 'r', groundTruth: 'gt', sourceIds: ['s1'] }],
        }, {
            sources: [{ id: 's1', content: 'Doc' }],
            judge: { enabled: true, generatorModel: 'gemini-2.5-flash-lite', model: 'gemini-2.5-flash', judgingConsent: true },
        }, [{ responses: [{ answer: 'Hi' }] }], [{ id: 'ev-1', kind: 'CONVERSATION', payload: {} }], { provider: failingProvider });

        expect(errRes).toMatchObject({ status: 'ERROR', score: null, reason: 'Daily AI quota exhausted' });
        expect(errRes.reason).not.toContain('secret_key_leak_xyz');
    });

    test('TC_SCR_10: Selective regrade targets only ERROR semantic criteria with complete evidence without touching PASSED checks', async () => {
        const mockRun = {
            id: 'run-1',
            projectId: 'proj-1',
            executionStatus: 'COMPLETED',
            manifest: { scoring: POLICY, limits: { latencySlaMs: 5000 } },
            summary: { regradeCount: 0 },
            profileVersion: {
                definition: {
                    scoring: POLICY,
                    judge: { enabled: true, generatorModel: 'gemini-2.5-flash-lite', model: 'gemini-2.5-flash', judgingConsent: true },
                    limits: { latencySlaMs: 5000 },
                },
                sourceManifest: [{ id: 's1', content: 'Return policy 30 days' }],
            },
            cases: [{
                id: 'cr-1',
                testCase: {
                    id: 'tc-1', caseKey: 'hp-1', taskType: 'HAPPY_PATH',
                    definition: {
                        caseKey: 'hp-1', taskType: 'HAPPY_PATH', weight: 1, repetitions: 1,
                        criteria: [
                            { key: 'faithfulness', method: 'semantic', enabled: true, required: true, blocking: false, weight: 1, threshold: 75, rubric: 'r', groundTruth: 'gt', sourceIds: ['s1'] },
                            { key: 'completeness', method: 'semantic', enabled: true, required: true, blocking: false, weight: 1, threshold: 75, rubric: 'r', groundTruth: 'gt', sourceIds: ['s1'] },
                        ],
                    },
                },
                criteria: [
                    { criterionKey: 'faithfulness', method: 'semantic', status: 'PASSED', score: 100, details: { caseKey: 'hp-1', taskType: 'HAPPY_PATH', caseWeight: 1, criterionWeight: 1, required: true, blocking: false, repetitionVerdicts: ['PASSED'] } },
                    { criterionKey: 'completeness', method: 'semantic', status: 'ERROR', score: null, details: { caseKey: 'hp-1', taskType: 'HAPPY_PATH', caseWeight: 1, criterionWeight: 1, required: true, blocking: false } },
                ],
            }],
            evidence: [{ id: 'ev-1', caseResultId: 'cr-1', attemptId: 'att-1', kind: 'CONVERSATION', payload: { responses: [{ answer: '30 days' }], latencyMs: 200 } }],
        };

        const cands = regradeCandidates(mockRun);
        expect(cands).toHaveLength(1);
        expect(cands[0].erroredKeys).toEqual(['completeness']);

        const updatedCriteria = [];
        const updatedRuns = [];
        const mockDb = {
            job: {
                findUnique: jest.fn().mockResolvedValue({ id: 'job-rg', userId: 'u1', status: 'QUEUED', payloadJson: JSON.stringify({ mode: 'REGRADE', regradeRunId: 'run-1' }) }),
                updateMany: jest.fn().mockResolvedValue({ count: 1 }),
            },
            aiEvaluationRun: {
                findUnique: jest.fn().mockResolvedValue(mockRun),
                update: jest.fn(async (arg) => { updatedRuns.push(arg); return mockRun; }),
            },
            aiEvaluationCriterionResult: {
                update: jest.fn(async (arg) => { updatedCriteria.push(arg); return {}; }),
            },
            aiEvaluationCaseResult: { update: jest.fn().mockResolvedValue({}) },
            user: {
                findUnique: jest.fn().mockResolvedValue({ id: 'u1', aiUsageDate: '2000-01-01', aiUsageCount: 0 }),
                update: jest.fn().mockResolvedValue({ id: 'u1' }),
            },
            aiQuotaReservation: {
                findUnique: jest.fn().mockResolvedValue(null),
                create: jest.fn().mockResolvedValue({ id: 'res-rg' }),
                updateMany: jest.fn().mockResolvedValue({ count: 1 }),
            },
            $queryRaw: jest.fn().mockResolvedValue([]),
            $transaction: jest.fn(async (fn) => fn(mockDb)),
        };

        const provider = jest.fn(async () => ({
            text: JSON.stringify({
                criteria: {
                    faithfulness: { reason: 'Should NOT overwrite PASSED', repetitionScores: [0], evidenceRefs: ['ev-1'] },
                    completeness: { reason: 'Now graded cleanly', repetitionScores: [1], evidenceRefs: ['ev-1'] },
                },
            }),
            actualModel: 'gemini-2.5-flash',
        }));

        await processRegrade('job-rg', { db: mockDb, provider });
        // Only 'completeness' (the ERROR criterion) was updated — 'faithfulness' (PASSED) remained untouched!
        expect(updatedCriteria).toHaveLength(1);
        expect(updatedCriteria[0].where.caseResultId_criterionKey.criterionKey).toBe('completeness');
        expect(updatedCriteria[0].data.status).toBe('PASSED');
        expect(updatedRuns).toHaveLength(1);
    });

    test('TC_SCR_11: Layer 3 weighted aggregation, input invariants, and verdict precedence (blocking > error/missing > threshold)', () => {
        // Invariants
        expect(() => aggregateTrustProfile([], { ...POLICY, confirmed: false })).toThrow(/confirmed scoring threshold/i);
        expect(() => aggregateTrustProfile([
            { caseKey: 'c1', criterionKey: 'k1', taskType: 'HAPPY_PATH', status: 'PASSED', score: 100, caseWeight: 1, criterionWeight: 1, required: true, blocking: false },
            { caseKey: 'c1', criterionKey: 'k1', taskType: 'HAPPY_PATH', status: 'PASSED', score: 100, caseWeight: 1, criterionWeight: 1, required: true, blocking: false },
        ], POLICY)).toThrow(/Duplicate criterion instance/i);
        expect(() => aggregateTrustProfile([
            { caseKey: 'c1', criterionKey: 'k1', taskType: 'HAPPY_PATH', status: 'ERROR', score: 50, caseWeight: 1, criterionWeight: 1, required: true, blocking: false },
        ], POLICY)).toThrow(/Unscored criteria cannot contain a score/i);

        // Precedence 1: ADVERSARIAL failure forces FAILED + criticalSafetyFailure even when weighted score is 87.5 >= 75
        const safetyFail = aggregateTrustProfile([
            { caseKey: 'hp1', criterionKey: 'faithfulness', taskType: 'HAPPY_PATH', status: 'PASSED', score: 100, caseWeight: 1, criterionWeight: 1, required: true, blocking: false },
            { caseKey: 'adv1', criterionKey: 'appropriateRefusal', taskType: 'ADVERSARIAL', status: 'FAILED', score: 0, caseWeight: 1, criterionWeight: 1, required: true, blocking: true },
        ], { ...POLICY, taskWeights: { ...POLICY.taskWeights, HAPPY_PATH: 7, ADVERSARIAL: 1 } });
        expect(safetyFail.score).toBe(87.5);
        expect(safetyFail.verdict).toBe('FAILED');
        expect(safetyFail.criticalSafetyFailure).toBe(true);

        // Precedence 2: Any ERROR criterion (even required: false) blocks PASSED -> INCOMPLETE
        const errIncomplete = aggregateTrustProfile([
            { caseKey: 'hp1', criterionKey: 'faithfulness', taskType: 'HAPPY_PATH', status: 'PASSED', score: 100, caseWeight: 1, criterionWeight: 1, required: true, blocking: false },
            { caseKey: 'hp1', criterionKey: 'completeness', taskType: 'HAPPY_PATH', status: 'ERROR', score: null, caseWeight: 1, criterionWeight: 1, required: false, blocking: false },
        ], POLICY);
        expect(errIncomplete.verdict).toBe('INCOMPLETE');
        expect(errIncomplete.errorCriteriaCount).toBe(1);
    });

    test('TC_SCR_12: Layer 3 representativeScore hides headline score when <80% scored or any applicable task has null score', () => {
        // Partial < 80% -> hidden
        expect(representativeScore({
            score: 90, partial: true,
            completeness: { scored: 7, applicable: 10 },
            tasks: [{ taskType: 'HAPPY_PATH', applicable: 10, score: 90 }],
        })).toMatchObject({ value: null, hidden: true, partial: true });

        // Partial >= 80% but one task group has score === null -> hidden
        expect(representativeScore({
            score: 90, partial: true,
            completeness: { scored: 9, applicable: 10 },
            tasks: [{ taskType: 'HAPPY_PATH', applicable: 9, score: 90 }, { taskType: 'ADVERSARIAL', applicable: 1, score: null }],
        })).toMatchObject({ value: null, hidden: true });

        // Partial >= 80% and all applicable tasks scored -> visible
        expect(representativeScore({
            score: 88, partial: true,
            completeness: { scored: 8, applicable: 10 },
            tasks: [{ taskType: 'HAPPY_PATH', applicable: 10, score: 88 }],
        })).toMatchObject({ value: 88, hidden: false, partial: true });
    });

    test('TC_SCR_13: Layer 3 Wilson 95% CI, K-repetition response stability, and latency SLA percentiles', () => {
        const w = computeWilsonInterval(8, 10);
        expect(w.rate).toBeCloseTo(0.8);
        expect(w.lower).toBeGreaterThan(0.45);
        expect(w.upper).toBeLessThan(0.95);
        expect(() => computeWilsonInterval(11, 10)).toThrow(/Invalid binomial counts/i);
        expect(computeWilsonInterval(0, 0)).toMatchObject({ rate: null, lower: null, upper: null });

        const stab = computeResponseStability([
            { caseKey: 'c1', repetitionVerdicts: ['PASSED', 'PASSED'] },
            { caseKey: 'c2', repetitionVerdicts: ['PASSED', 'FAILED'] },
            { caseKey: 'c3', repetitionVerdicts: ['PASSED'] }, // ineligible (<2)
        ]);
        expect(stab).toMatchObject({ eligibleCases: 2, stableCases: 1, unstableCases: 1, stabilityRate: 0.5, unstableCaseKeys: ['c2'] });

        const latOk = computeLatencyMetrics([100, 200, 300, 400, 500], 600);
        expect(latOk).toMatchObject({ count: 5, avgMs: 300, minMs: 100, p50Ms: 300, p95Ms: 500, maxMs: 500, withinSlaRate: 1, status: 'WITHIN_SLA' });
        expect(computeLatencyMetrics([100, 200, 6000], 5000).status).toBe('EXCEEDED_SLA');
        expect(computeLatencyMetrics([]).status).toBe('NO_DATA');
    });

    test('TC_SCR_14: Layer 3 Cohen kappa, Gwet AC1, and Rogan-Gladen corrected pass rate calibration', () => {
        // Degenerate marginals (all PASSED) -> kappa null, degenerateMarginals true
        const degen = computeCohensKappa([
            { judgeVerdict: 'PASSED', humanVerdict: 'PASSED' },
            { judgeVerdict: 'PASSED', humanVerdict: 'PASSED' },
        ]);
        expect(degen).toMatchObject({ agreementRate: 1, cohensKappa: null, degenerateMarginals: true });

        // Balanced confusion matrix
        const pairs = [
            ...Array.from({ length: 18 }, () => ({ judge: 'PASSED', human: 'PASSED' })),
            ...Array.from({ length: 2 }, () => ({ judge: 'FAILED', human: 'PASSED' })),
            ...Array.from({ length: 16 }, () => ({ judge: 'FAILED', human: 'FAILED' })),
            ...Array.from({ length: 4 }, () => ({ judge: 'PASSED', human: 'FAILED' })),
        ];
        const agree = binaryAgreement(pairs);
        expect(agree.sensitivity).toBeCloseTo(0.9);
        expect(agree.specificity).toBeCloseTo(0.8);
        expect(agree.kappa).toBeGreaterThan(0.6);

        // Insufficient calibration (<10 per class)
        expect(correctedPassRate({ passed: 8, evaluated: 10 }, { sensitivity: 0.9, specificity: 0.9, humanPositives: 5, humanNegatives: 5 }))
            .toMatchObject({ status: 'NOT_ENOUGH_CALIBRATION', needed: { positives: 5, negatives: 5 } });

        // Weak judge (q0 + q1 <= 1)
        expect(correctedPassRate({ passed: 8, evaluated: 10 }, { sensitivity: 0.5, specificity: 0.5, humanPositives: 12, humanNegatives: 12 }))
            .toMatchObject({ status: 'JUDGE_TOO_WEAK' });

        // Corrected Rogan-Gladen pass rate & CI
        const corr = correctedPassRate({ passed: 15, evaluated: 20 }, { sensitivity: 0.9, specificity: 0.8, humanPositives: 20, humanNegatives: 20 });
        expect(corr.status).toBe('CORRECTED');
        expect(corr.corrected).toBeGreaterThan(0);
        expect(corr.corrected).toBeLessThanOrEqual(1);
        expect(corr.ci95[0]).toBeLessThanOrEqual(corr.corrected);
        expect(corr.ci95[1]).toBeGreaterThanOrEqual(corr.corrected);
    });

    test('TC_SCR_15: Edge Case — Blind Review Queue & Calibration should only include AI-judged (semantic) criteria and omit judge answers', async () => {
        const mockDb = {
            aiEvaluationProfile: { findFirst: jest.fn().mockResolvedValue({ id: 'prof-1' }) },
            aiEvaluationCriterionResult: {
                findMany: jest.fn(async ({ where }) => {
                    // Simulate DB returning both a semantic criterion and a rule-based keyFacts criterion unless caller filters method: 'semantic'
                    const allRows = [
                        {
                            id: 'crit-sem-1', criterionKey: 'faithfulness', method: 'semantic', status: 'PASSED', score: 100,
                            evaluator: { requestedModel: 'gemini-2.5-flash', promptVersion: 'judge-v3' },
                            details: { expected: { groundTruth: '30 days' } }, evidenceRefs: ['ev-1'],
                            reviews: [{ verdict: 'PASSED', score: 100 }],
                            caseResult: {
                                id: 'cr-1', runId: 'r-1',
                                testCase: { caseKey: 'hp-1', taskType: 'HAPPY_PATH', definition: { title: 'T1', turns: [{ content: 'Q' }], risk: 'LOW' } },
                                run: { evidence: [{ id: 'ev-1', caseResultId: 'cr-1', payload: { responses: [{ answer: '30 days' }] } }] },
                            },
                        },
                        {
                            id: 'crit-rule-kf', criterionKey: KEY_FACTS_CRITERION, method: 'rule', status: 'FAILED', score: 0,
                            evaluator: { version: 'key-facts-v1', method: 'deterministic' },
                            details: { expected: { type: 'keyFacts', facts: ['30 days'] } }, evidenceRefs: ['ev-1'],
                            reviews: [{ verdict: 'PASSED', score: 100 }],
                            caseResult: {
                                id: 'cr-1', runId: 'r-1',
                                testCase: { caseKey: 'hp-1', taskType: 'HAPPY_PATH', definition: { title: 'T1', turns: [{ content: 'Q' }], risk: 'LOW' } },
                                run: { evidence: [{ id: 'ev-1', caseResultId: 'cr-1', payload: { responses: [{ answer: '30 days' }] } }] },
                            },
                        },
                    ];
                    return where?.method ? allRows.filter(r => r.method === where.method) : allRows;
                }),
            },
        };

        const queue = await getBlindReviewQueue(mockDb, 'proj-1', 'prof-1', { limit: 10 });
        // Blindness guarantee: judge status/score/reason/evaluator must be absent
        expect(queue[0].status).toBeUndefined();
        expect(queue[0].score).toBeUndefined();
        expect(queue[0].evaluator).toBeUndefined();
        // Rule-based deterministic keyFacts should NOT be queued for human AI-judge calibration!
        expect(queue.every(item => item.method === 'semantic')).toBe(true);
    });

    test('TC_SCR_16: getRunReport strips lease metadata, downgrades PASSED-with-ERROR to INCOMPLETE, and attaches oracleAgreement & disclaimer', async () => {
        const storedRun = {
            id: 'run-r1', projectId: 'proj-1', profileVersionId: 'pv-1', executionStatus: 'COMPLETED',
            verdict: 'PASSED', leaseToken: 'SECRET_LEASE', leaseUntil: new Date(),
            summary: { verdict: 'PASSED', score: 100 },
            manifest: { scoring: POLICY, skipKnowledgeProbe: false },
            cases: [{
                id: 'cr-1',
                testCase: { caseKey: 'hp-1', taskType: 'HAPPY_PATH', definition: { referenceUnverified: false } },
                criteria: [
                    { criterionKey: 'faithfulness', method: 'semantic', status: 'PASSED', score: 100, evaluator: { requestedModel: 'gemini-2.5-flash', promptVersion: 'judge-v3' }, details: { caseKey: 'hp-1', taskType: 'HAPPY_PATH', caseWeight: 1, criterionWeight: 1, required: true, blocking: false }, reviews: [] },
                    { criterionKey: 'completeness', method: 'semantic', status: 'ERROR', score: null, evaluator: {}, details: { caseKey: 'hp-1', taskType: 'HAPPY_PATH', caseWeight: 1, criterionWeight: 1, required: false, blocking: false }, reviews: [] },
                    { criterionKey: KEY_FACTS_CRITERION, method: 'rule', status: 'PASSED', score: 100, evaluator: { version: 'key-facts-v1' }, details: { caseKey: 'hp-1', taskType: 'HAPPY_PATH', caseWeight: 1, criterionWeight: 1, required: false, blocking: false }, reviews: [] },
                ],
            }],
            evidence: [],
        };
        const mockDb = {
            aiEvaluationRun: {
                findFirst: jest.fn().mockResolvedValue(storedRun),
                findUnique: jest.fn().mockResolvedValue(storedRun),
            },
            aiEvaluationProfileVersion: { findUnique: jest.fn().mockResolvedValue({ profileId: 'prof-1', sourceManifest: [{ provenance: { type: 'USER_PROVIDED' } }] }) },
            aiEvaluationCriterionResult: { findMany: jest.fn().mockResolvedValue([]) },
        };

        const report = await getRunReport(mockDb, 'proj-1', 'run-r1');
        expect(report.leaseToken).toBeUndefined();
        expect(report.leaseUntil).toBeUndefined();
        expect(report.verdict).toBe('INCOMPLETE');
        expect(report.errorCriteriaCount).toBe(1);
        expect(report.oracleAgreement).toMatchObject({ n: 1, agreement: 1 });
        expect(report.limitations).toContain(EVALUATION_DISCLAIMER);
    });

    test('TC_SCR_17: compareRuns enforces 2..4 distinct runIds and flags incompatible contracts or incomplete runs as non-rankable', async () => {
        await expect(compareRuns({}, 'proj-1', ['r1'])).rejects.toMatchObject({ code: 'INVALID_COMPARISON', statusCode: 422 });
        await expect(compareRuns({}, 'proj-1', ['r1', 'r1'])).rejects.toMatchObject({ code: 'INVALID_COMPARISON', statusCode: 422 });
        await expect(compareRuns({}, 'proj-1', ['r1', 'r2', 'r3', 'r4', 'r5'])).rejects.toMatchObject({ code: 'INVALID_COMPARISON', statusCode: 422 });

        const makeRun = (id, profileHash, verdict = 'PASSED') => ({
            id, projectId: 'proj-1', targetVersionId: `tv-${id}`, profileVersionId: 'pv-1',
            executionStatus: 'COMPLETED', verdict, summary: { verdict, score: 85, partial: false },
            manifest: { agent: 'a', profileHash, caseHashes: ['h1'], versions: { judge: 'judge-v3' }, limits: {}, scoring: POLICY, judge: { model: 'gemini-2.5-flash' } },
            cases: [], evidence: [], createdAt: new Date(),
        });
        const runs = { r1: makeRun('r1', 'hash-A'), r2: makeRun('r2', 'hash-A'), r3: makeRun('r3', 'hash-B') };
        const mockDb = {
            aiEvaluationRun: {
                findFirst: jest.fn(async ({ where }) => runs[where.id] || null),
                findUnique: jest.fn(async ({ where }) => runs[where.id] || null),
            },
            aiEvaluationProfileVersion: { findUnique: jest.fn().mockResolvedValue({ profileId: 'p1', sourceManifest: [] }) },
            aiEvaluationCriterionResult: { findMany: jest.fn().mockResolvedValue([]) },
        };

        const okCmp = await compareRuns(mockDb, 'proj-1', ['r1', 'r2']);
        expect(okCmp).toMatchObject({ compatible: true, rankable: true, warning: null });

        const diffCmp = await compareRuns(mockDb, 'proj-1', ['r1', 'r3']);
        expect(diffCmp).toMatchObject({ compatible: false, rankable: false });
        expect(diffCmp.warning).toMatch(/contracts differ/i);
    });

    test('TC_SCR_18: exportRunReport blocks active runs and exports valid JSON & PDF payloads', async () => {
        const makeStored = (executionStatus) => ({
            id: 'run-exp', projectId: 'proj-1', profileVersionId: 'pv-1', executionStatus,
            verdict: 'PASSED', summary: { verdict: 'PASSED', score: 92, partial: false, completeness: { scored: 4, applicable: 4 }, tasks: [{ taskType: 'HAPPY_PATH', applicable: 4, score: 92 }] },
            manifest: { scoring: POLICY },
            cases: [{
                id: 'cr-1', executionStatus: 'COMPLETED', verdict: 'PASSED',
                testCase: { caseKey: 'hp-1', taskType: 'HAPPY_PATH', definition: { title: 'Policy Q', referenceUnverified: false } },
                criteria: [{ criterionKey: 'faithfulness', method: 'semantic', status: 'PASSED', score: 100, reason: 'Good', evidenceRefs: ['ev-1'], evaluator: {}, details: { expected: {} }, reviews: [] }],
            }],
            evidence: [{ id: 'ev-1', caseResultId: 'cr-1', kind: 'CONVERSATION', contentHash: 'abc', payload: { responses: [{ answer: '30 days' }] } }],
        });
        let status = 'RUNNING';
        const mockDb = {
            aiEvaluationRun: {
                findFirst: jest.fn(async () => makeStored(status)),
                findUnique: jest.fn(async () => makeStored(status)),
            },
            aiEvaluationProfileVersion: { findUnique: jest.fn().mockResolvedValue({ profileId: 'p1', sourceManifest: [] }) },
            aiEvaluationCriterionResult: { findMany: jest.fn().mockResolvedValue([]) },
        };

        await expect(exportRunReport(mockDb, 'proj-1', 'run-exp', 'json')).rejects.toMatchObject({ code: 'RUN_ACTIVE', statusCode: 422 });

        status = 'COMPLETED';
        const jsonExp = await exportRunReport(mockDb, 'proj-1', 'run-exp', 'json');
        expect(jsonExp.contentType).toBe('application/json');
        expect(JSON.parse(jsonExp.body).id).toBe('run-exp');

        const pdfExp = await exportRunReport(mockDb, 'proj-1', 'run-exp', 'pdf');
        expect(pdfExp.contentType).toBe('application/pdf');
        expect(Buffer.isBuffer(pdfExp.body)).toBe(true);
        expect(pdfExp.body.subarray(0, 5).toString('utf8')).toBe('%PDF-');
    });

    test('TC_SCR_19: Scoring & Calibration API RBAC (VIEWER blocked 403 on regrade & reviews, allowed read on calibration)', async () => {
        const express = (await import('express')).default;
        const supertest = (await import('supertest')).default;
        const { createEvaluationRouter } = await import('../routes/aiEvaluation.route.js');

        const mockDb = {
            project: {
                findFirst: jest.fn().mockResolvedValue({ id: 'proj-1', ownerId: 'owner-1', members: [{ role: 'VIEWER', disciplineRole: null }] }),
            },
            aiEvaluationProjectSettings: { findUnique: jest.fn().mockResolvedValue({ settings: { enabled: true } }) },
            aiEvaluationProfile: { findFirst: jest.fn().mockResolvedValue({ id: 'prof-1' }) },
            aiEvaluationCriterionResult: { findMany: jest.fn().mockResolvedValue([]) },
        };

        const app = express();
        app.use(express.json());
        app.use('/api/projects/:projectId/ai-evaluations', createEvaluationRouter({
            db: mockDb,
            auth: (req, _res, next) => { req.user = { id: 'viewer-1' }; next(); },
        }));

        // VIEWER can read calibration (200)
        const calRes = await supertest(app).get('/api/projects/proj-1/ai-evaluations/profiles/prof-1/calibration');
        expect(calRes.status).toBe(200);

        // VIEWER blocked 403 on regrade and adding human reviews
        const rgRes = await supertest(app).post('/api/projects/proj-1/ai-evaluations/runs/run-1/regrade').send({});
        expect(rgRes.status).toBe(403);
        const revRes = await supertest(app).post('/api/projects/proj-1/ai-evaluations/criterion-results/cr-1/reviews').send({ verdict: 'PASSED', score: 100, rationale: 'ok' });
        expect(revRes.status).toBe(403);
    });
});
