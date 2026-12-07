import { describe, test, expect, beforeAll, afterAll } from '@jest/globals';
import crypto from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { evaluationDatabase } from './helpers/aiEvaluationDatabase.js';

process.env.DATABASE_URL = '';
process.env.NODE_ENV = 'test';
process.env.AI_EVALUATION_ENABLED = 'true';
process.env.ENCRYPTION_KEY = '33'.repeat(32);

const { createEvaluationRouter } = await import('../routes/aiEvaluation.route.js');
const management = await import('../services/aiEvaluation/management.service.js');
const { processEvaluation } = await import('../services/aiEvaluation/runner.service.js');
const { parse, caseSchema, definitionSchema } = await import('../services/aiEvaluation/contracts.js');

describe('TC_SCR_19: VIEWER cannot mutate or export evaluation results', () => {
    let harness;
    let db;
    let app;
    let owner;
    let viewer;
    let project;
    let run;
    let criterionId;

    const enqueue = async () => {};

    beforeAll(async () => {
        harness = await evaluationDatabase();
        db = harness.db;
        owner = await db.user.create({ data: { email: 'scr19-owner@evaluation.invalid' } });
        viewer = await db.user.create({ data: { email: 'scr19-viewer@evaluation.invalid' } });
        project = await db.project.create({ data: { ownerId: owner.id, name: 'SCR19 Evaluation Project' } });
        await db.projectMember.create({ data: { projectId: project.id, userId: viewer.id, role: 'VIEWER' } });

        app = express();
        app.use(express.json());
        app.use(
            '/api/projects/:projectId/ai-evaluations',
            createEvaluationRouter({
                db,
                enqueue,
                auth: (req, _res, next) => {
                    req.user = { id: req.headers['x-test-user'] || viewer.id };
                    next();
                },
                transport: async () => ({ answer: 'Matches policy.' }),
            }),
        );

        const target = await management.saveTarget(db, project.id, {
            name: 'SCR19 Target',
            config: { endpoint: 'https://bot.example.com/chat' },
        });
        const profile = await management.createProfile(db, project.id, 'SCR19 Profile');
        const qa = parse(caseSchema, {
            caseKey: 'scr19-case-1',
            title: 'Policy check',
            taskType: 'HAPPY_PATH',
            turns: [{ content: 'Policy?' }],
            criteria: [{ key: 'faithfulness', method: 'rule', rule: { type: 'containsAll', expected: ['policy'] } }],
        });
        const saved = await management.saveProfile(db, project.id, profile.versions[0].id, {
            revision: 0,
            definition: parse(definitionSchema, { scoring: { confirmed: true, threshold: 70 } }),
            cases: [qa],
        });
        const approved = await management.approveProfile(db, project.id, saved.id, saved.revision, owner.id);
        run = await management.createRun(
            db,
            project.id,
            owner.id,
            {
                targetVersionId: target.versionId,
                profileVersionId: approved.id,
                idempotencyKey: crypto.randomUUID(),
            },
            { enqueue },
        );
        await processEvaluation(run.jobId, {
            db,
            transport: async () => ({ answer: 'Matches policy.' }),
        });

        const crit = await db.aiEvaluationCriterionResult.findFirst({
            where: { caseResult: { runId: run.id } },
            select: { id: true },
        });
        criterionId = crit.id;
    }, 120000);

    afterAll(async () => {
        await harness?.close();
    });

    test('TC_SCR_19: VIEWER receives HTTP 403 CAPABILITY_DENIED on regrade, review mutation, and report export', async () => {
        const base = `/api/projects/${project.id}/ai-evaluations`;

        const regradeRes = await request(app)
            .post(`${base}/runs/${run.id}/regrade`)
            .set('x-test-user', viewer.id)
            .send({});
        expect(regradeRes.status).toBe(403);
        expect(regradeRes.body.code).toBe('CAPABILITY_DENIED');

        const reviewRes = await request(app)
            .post(`${base}/criterion-results/${criterionId}/reviews`)
            .set('x-test-user', viewer.id)
            .send({ verdict: 'PASSED', score: 100, rationale: 'Matches policy.' });
        expect(reviewRes.status).toBe(403);
        expect(reviewRes.body.code).toBe('CAPABILITY_DENIED');

        const reportRes = await request(app)
            .get(`${base}/runs/${run.id}/report?format=json`)
            .set('x-test-user', viewer.id);
        expect(reportRes.status).toBe(403);
        expect(reportRes.body.code).toBe('CAPABILITY_DENIED');
    });

    test('OWNER can still export completed run report as JSON with HTTP 200', async () => {
        const res = await request(app)
            .get(`/api/projects/${project.id}/ai-evaluations/runs/${run.id}/report?format=json`)
            .set('x-test-user', owner.id);
        expect(res.status).toBe(200);
        expect(res.body.executionStatus).toBe('COMPLETED');
    });
});
