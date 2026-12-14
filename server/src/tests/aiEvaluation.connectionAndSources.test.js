import { test, expect, jest } from '@jest/globals';
import { addSourceToEmptyDrafts, currentSources, saveKnowledge } from '../services/aiEvaluation/knowledge.service.js';
import {
    applySourceIds,
    applySourcesToCase,
    isConnectionVerified,
    replacedSourceIds,
    rerunEvaluation,
    saveTarget,
    updateProfilePacing,
} from '../services/aiEvaluation/management.service.js';
import { compareRuns } from '../services/aiEvaluation/report.service.js';
import { probeChatbotKnowledgeReadiness } from '../services/aiEvaluation/chatbotRuntime.service.js';

const doc = (id, sourceKey, version, status = 'READY') => ({ id, sourceKey, version, status });

test('only the newest ready version of a document is current, plus a newer upload', () => {
    const rows = [doc('a1', 'a', 1), doc('a2', 'a', 2), doc('a3', 'a', 3, 'PROCESSING'), doc('b1', 'b', 1, 'ERROR'), doc('b2', 'b', 2)];
    expect(currentSources(rows).map(row => row.id)).toEqual(['a2', 'a3', 'b2']);
});

test('a draft follows a replaced document and drops a removed one', async () => {
    const rows = [doc('a1', 'a', 1, 'ARCHIVED'), doc('a2', 'a', 2), doc('b1', 'b', 1, 'ARCHIVED'), doc('c1', 'c', 1, 'PROCESSING')];
    const db = { aiEvaluationKnowledgeSource: { findMany: jest.fn(async ({ where }) => (where.id
        ? rows.filter(row => where.id.in.includes(row.id))
        : rows.filter(row => row.status === 'READY' && where.sourceKey.in.includes(row.sourceKey)))) } };
    const ids = ['a1', 'a2', 'b1', 'c1', 'unknown'];
    const replaced = await replacedSourceIds(db, 'p1', ids);
    expect([...replaced]).toEqual([['a1', 'a2'], ['b1', null]]);
    expect(applySourceIds(ids, replaced)).toEqual(['a2', 'c1', 'unknown']);
    expect(applySourcesToCase({ caseKey: 'x', criteria: [{ key: 'faithfulness', sourceIds: ['a1', 'b1'] }, { key: 'rule' }] }, replaced).criteria)
        .toEqual([{ key: 'faithfulness', sourceIds: ['a2'] }, { key: 'rule' }]);
});

const knowledgeDb = current => {
    const table = {
        findFirst: jest.fn(async ({ where }) => (where.status === 'READY' ? current : current && { version: current.version })),
        create: jest.fn(async ({ data }) => ({ id: 'new', ...data })),
        update: jest.fn(async ({ where }) => ({ ...current, id: where.id })),
        updateMany: jest.fn(async () => ({ count: 1 })),
    };
    const db = {
        $queryRaw: jest.fn(),
        aiEvaluationKnowledgeSource: table,
        aiEvaluationProfileVersion: { findMany: jest.fn(async () => []) },
    };
    db.$transaction = operation => operation(db);
    return { db, table };
};
const input = { name: 'README.md', format: 'MD', content: 'text', contentHash: 'h2', provenance: {} };

test('adding an edited document archives the version it replaces', async () => {
    const { db, table } = knowledgeDb({ id: 'old', version: 1, contentHash: 'h1' });
    await saveKnowledge(db, 'p1', input);
    expect(table.create.mock.calls[0][0].data.version).toBe(2);
    expect(table.updateMany).toHaveBeenCalledWith({
        where: { projectId: 'p1', sourceKey: 'README.md', status: 'READY', version: { lt: 2 } },
        data: { status: 'ARCHIVED' },
    });
});

test('adding the same text again keeps the existing document', async () => {
    const { db, table } = knowledgeDb({ id: 'old', version: 1, contentHash: 'h2' });
    await expect(saveKnowledge(db, 'p1', input)).resolves.toMatchObject({ id: 'old' });
    expect(table.create).not.toHaveBeenCalled();
});

test('a new document joins drafts without questions, but not one whose questions are being written', async () => {
    const updateMany = jest.fn();
    const db = {
        aiEvaluationProfileVersion: {
            findMany: jest.fn(async () => [
                { id: 'd1', revision: 3, definition: { sourceIds: ['s1'], context: 'c' } },
                { id: 'd2', revision: 1, definition: { sourceIds: [] } },
            ]),
            updateMany,
        },
        job: { findFirst: jest.fn(async ({ where }) => (where.payloadJson.contains.includes('d2') ? { id: 'job' } : null)) },
    };
    await addSourceToEmptyDrafts(db, 'p1', 's2');
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith({
        where: { id: 'd1', status: 'DRAFT', revision: 3 },
        data: { definition: { sourceIds: ['s1', 's2'], context: 'c' }, revision: { increment: 1 } },
    });
});

test('a connection counts as verified only after a test or graded run that still applies', () => {
    const version = { id: 'v1', config: { executionMode: 'MANAGED_PROJECT' } };
    const ok = { status: 'OK', testedAt: '2026-01-02T00:00:00Z', snapshotId: 's1' };
    const graded = { targetVersionId: 'v1', executionStatus: 'COMPLETED', verdict: 'FAILED', createdAt: '2026-01-01T00:00:00Z' };
    expect(isConnectionVerified({ version, test: ok, activeSnapshotId: 's1' })).toBe(true);
    expect(isConnectionVerified({ version, test: ok, activeSnapshotId: 's2' })).toBe(false);
    expect(isConnectionVerified({ version, test: null })).toBe(false);
    expect(isConnectionVerified({ version, test: null, runs: [graded] })).toBe(true);
    expect(isConnectionVerified({ version, test: { ...ok, status: 'FAILED' }, runs: [graded], activeSnapshotId: 's1' })).toBe(false);
    expect(isConnectionVerified({ version, test: null, runs: [{ ...graded, verdict: 'ERROR' }] })).toBe(false);
});

test('saving the same connection again creates no new version', async () => {
    const versions = [];
    const db = {
        $queryRaw: jest.fn(),
        aiEvaluationTarget: {
            findFirst: jest.fn(async () => ({ id: 't1', projectId: 'p1' })),
            create: jest.fn(async () => ({ id: 't1' })),
            update: jest.fn(async () => ({ id: 't1' })),
        },
        aiEvaluationTargetVersion: {
            findFirst: jest.fn(async () => versions.at(-1) || null),
            create: jest.fn(async ({ data }) => {
                const row = { credentialId: null, ...data, id: `v${data.version}` };
                versions.push(row);
                return row;
            }),
        },
    };
    db.$transaction = operation => operation(db);
    const connection = {
        name: 'Bot',
        config: {
            executionMode: 'EXTERNAL_URL',
            endpoint: 'https://bot.example.com/chat',
            auth: { type: 'none' },
        },
    };
    const first = await saveTarget(db, 'p1', connection, 't1');
    await expect(saveTarget(db, 'p1', connection, 't1')).resolves.toMatchObject({ versionId: first.versionId, unchanged: true });
    expect(versions).toHaveLength(1);
});

test('"Run again" looks up the newest connection of the same chatbot', async () => {
    const stop = new Error('stop before creating the run');
    const findFirst = jest.fn(async () => ({ id: 'v2' }));
    const findUnique = jest.fn(async () => { throw stop; });
    const run = { id: 'r1', projectId: 'p1', executionStatus: 'COMPLETED', targetVersionId: 'v1', profileVersionId: 'q1', snapshotId: null };
    const db = { aiEvaluationRun: { findFirst: async () => run, findUnique }, aiEvaluationTargetVersion: { findFirst } };
    await expect(rerunEvaluation(db, 'p1', 'u1', 'r1', { idempotencyKey: 'k1' })).rejects.toBe(stop);
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ orderBy: { version: 'desc' } }));
});

const caseRows = [
    { definition: { caseKey: 'a', taskType: 'HAPPY_PATH', turns: [{ content: 'Shipping rate?' }], expectedFacts: ['Shipping for orders is free in demo mode'] } },
    { definition: { caseKey: 'b', taskType: 'HAPPY_PATH', turns: [{ content: 'Edit address?' }], expectedFacts: ['Order shipping addresses cannot be edited'] } },
];
const probe = turnExecutor => probeChatbotKnowledgeReadiness({ targetConfig: {}, caseRows, sources: [], turnExecutor });
const failWith = fields => Object.assign(new Error(fields.message || 'failed'), fields);

test('a check question that fails once is asked again', async () => {
    let calls = 0;
    const result = await probe(async () => {
        calls += 1;
        if (calls === 1) throw failWith({ code: 'TARGET_CONNECTION_ERROR' });
        return { answer: 'Shipping for orders is free in demo mode', latencyMs: 1 };
    });
    expect(result.status).toBe('KNOWLEDGE_READY');
    expect(calls).toBe(3);
});

test('check questions without an answer do not stop the run', async () => {
    await expect(probe(async () => { throw failWith({ code: 'TARGET_CONNECTION_ERROR' }); }))
        .resolves.toMatchObject({ status: 'INCONCLUSIVE', ready: null });
});

test('a request the chatbot always rejects still stops the run early', async () => {
    const executor = jest.fn(async () => { throw failWith({ code: 'TARGET_HTTP_ERROR', message: 'question is required', details: { targetStatus: 400 } }); });
    await expect(probe(executor)).rejects.toMatchObject({ code: 'TARGET_HTTP_ERROR' });
    expect(executor).toHaveBeenCalledTimes(2);
});

test('updateProfilePacing updates delayMs and maxConcurrency on an APPROVED version without requiring a draft', async () => {
    let storedDefinition = {
        sourceIds: ['s1'],
        scenarioCount: 16,
        repetitions: 2,
        limits: { timeoutMs: 25000, delayMs: 1000, maxConcurrency: 2, maxResponseBytes: 131072, maxTotalRuntimeMs: 600000 },
        scoring: { threshold: 75, confirmed: true, taskWeights: { HAPPY_PATH: 1 } },
        judge: { enabled: true, generationConsent: true, judgingConsent: true },
    };
    const update = jest.fn(async ({ data }) => {
        storedDefinition = data.definition;
        return { id: 'pv1' };
    });
    const findFirst = jest.fn(async () => ({
        id: 'pv1',
        profileId: 'prof1',
        version: 1,
        revision: 4,
        status: 'APPROVED',
        definition: storedDefinition,
        cases: [],
    }));
    const db = {
        $queryRaw: jest.fn(),
        aiEvaluationProfileVersion: { findFirst, update },
    };
    db.$transaction = operation => operation(db);

    const updated = await updateProfilePacing(db, 'p1', 'pv1', { delayMs: 3000, maxConcurrency: 1 });
    expect(update).toHaveBeenCalledTimes(1);
    // Approved version revision must not unnecessarily invalidate or require draft status
    expect(update.mock.calls[0][0].data.revision).toBeUndefined();
    expect(updated.status).toBe('APPROVED');
    expect(updated.definition.limits.delayMs).toBe(3000);
    expect(updated.definition.limits.maxConcurrency).toBe(1);
});

test('compareRuns remains compatible across pacing changes and reports fixed/regressed questions', async () => {
    const baseManifest = {
        profileVersionId: 'pv1',
        profileHash: 'prof-hash-1',
        caseHashes: ['h1', 'h2'],
        sourceIds: ['s1'],
        scoring: { threshold: 75 },
        judge: { model: 'gemini-3.1-flash-lite', promptVersion: 'v1' },
    };
    const runsById = {
        r1: {
            id: 'r1',
            projectId: 'p1',
            targetVersionId: 'tv1',
            profileVersionId: 'pv1',
            executionStatus: 'COMPLETED',
            verdict: 'FAILED',
            createdAt: new Date('2026-06-01T10:00:00Z'),
            manifest: { ...baseManifest, limits: { delayMs: 1000, maxConcurrency: 2 } },
            summary: { score: 50, scenarioPassRate: { passRate: 0.5 }, latency: { avgMs: 1200 }, evidenceCompleteness: { complete: true } },
            evidence: [],
            cases: [
                { id: 'c1', verdict: 'PASSED', criteria: [], evidence: [], attempts: [], testCase: { caseKey: 'q1', taskType: 'HAPPY_PATH', definition: { title: 'Refund policy' } } },
                { id: 'c2', verdict: 'FAILED', criteria: [], evidence: [], attempts: [], testCase: { caseKey: 'q2', taskType: 'HAPPY_PATH', definition: { title: 'Shipping cost' } } },
            ],
        },
        r2: {
            id: 'r2',
            projectId: 'p1',
            targetVersionId: 'tv1',
            profileVersionId: 'pv1',
            executionStatus: 'COMPLETED',
            verdict: 'PASSED',
            createdAt: new Date('2026-06-01T10:15:00Z'),
            manifest: { ...baseManifest, limits: { delayMs: 3000, maxConcurrency: 1 } },
            summary: { score: 100, scenarioPassRate: { passRate: 1 }, latency: { avgMs: 900 }, evidenceCompleteness: { complete: true } },
            evidence: [],
            cases: [
                { id: 'c3', verdict: 'PASSED', criteria: [], evidence: [], attempts: [], testCase: { caseKey: 'q1', taskType: 'HAPPY_PATH', definition: { title: 'Refund policy' } } },
                { id: 'c4', verdict: 'PASSED', criteria: [], evidence: [], attempts: [], testCase: { caseKey: 'q2', taskType: 'HAPPY_PATH', definition: { title: 'Shipping cost' } } },
            ],
        },
    };
    const db = {
        aiEvaluationRun: {
            findFirst: jest.fn(async ({ where }) => (runsById[where.id] ? { id: where.id, executionStatus: 'COMPLETED' } : null)),
            findUnique: jest.fn(async ({ where }) => runsById[where.id] || null),
        },
        aiEvaluationProfileVersion: {
            findUnique: jest.fn(async () => ({ profileId: 'prof1' })),
        },
        aiEvaluationCriterionResult: {
            findMany: jest.fn(async () => []),
        },
    };

    const result = await compareRuns(db, 'p1', ['r1', 'r2']);
    expect(result.compatible).toBe(true);
    expect(result.delta.scoreDelta).toBe(50);
    expect(result.delta.passRateDelta).toBe(0.5);
    expect(result.delta.latencyAvgDeltaMs).toBe(-300);
    expect(result.delta.caseChanges).toMatchObject({ fixed: 1, regressed: 0, unchanged: 1 });
    expect(result.delta.caseChanges.items.find(item => item.caseKey === 'q2')).toMatchObject({
        change: 'FIXED',
        fromVerdict: 'FAILED',
        toVerdict: 'PASSED',
    });
});
