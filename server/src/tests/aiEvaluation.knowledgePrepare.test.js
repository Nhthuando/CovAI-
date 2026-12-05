import { describe, test, expect, beforeAll, afterAll } from '@jest/globals';
import express from 'express';
import request from 'supertest';
import { evaluationDatabase } from './helpers/aiEvaluationDatabase.js';

process.env.DATABASE_URL = '';
process.env.NODE_ENV = 'test';
process.env.AI_EVALUATION_ENABLED = 'true';

const { createEvaluationRouter } = await import('../routes/aiEvaluation.route.js');
const { processEvaluationPrepare } = await import('../services/aiEvaluation/runner.service.js');

describe('TC_TUI_19 & TC_TUI_20: Knowledge document upload ingestion (TXT Ready, CSV ERROR)', () => {
    let harness;
    let db;
    let app;
    let owner;
    let editor;
    let project;
    const queued = [];

    const enqueue = async (type, jobId) => {
        queued.push({ type, jobId });
    };

    beforeAll(async () => {
        harness = await evaluationDatabase();
        db = harness.db;
        owner = await db.user.create({ data: { email: 'tui-owner@evaluation.invalid' } });
        editor = await db.user.create({ data: { email: 'tui-editor@evaluation.invalid' } });
        project = await db.project.create({ data: { ownerId: owner.id, name: 'Document Ingestion Project' } });
        await db.projectMember.create({ data: { projectId: project.id, userId: editor.id, role: 'EDITOR' } });

        app = express();
        app.use(express.json());
        app.use(
            '/api/projects/:projectId/ai-evaluations',
            createEvaluationRouter({
                db,
                enqueue,
                auth: (req, _res, next) => {
                    req.user = { id: req.headers['x-test-user'] || editor.id };
                    next();
                },
            }),
        );
    }, 120000);

    afterAll(async () => {
        await harness?.close();
    });

    test('TC_TUI_19: uploaded refund-policy.txt becomes READY after AI_EVALUATION_PREPARE processes it', async () => {
        const res = await request(app)
            .post(`/api/projects/${project.id}/ai-evaluations/sources/upload`)
            .set('x-test-user', editor.id)
            .attach('file', Buffer.from('Online orders can be returned within 30 days.', 'utf8'), 'refund-policy.txt');

        expect(res.status).toBe(202);
        expect(res.body.data.jobId).toBeTruthy();
        expect(res.body.data.sourceId).toBeTruthy();

        await processEvaluationPrepare(res.body.data.jobId, { db });

        const source = await db.aiEvaluationKnowledgeSource.findUnique({
            where: { id: res.body.data.sourceId },
        });
        expect(source.status).toBe('READY');
        expect(source.format).toBe('txt');
        expect(source.content).toBe('Online orders can be returned within 30 days.');

        const listRes = await request(app)
            .get(`/api/projects/${project.id}/ai-evaluations/sources`)
            .set('x-test-user', editor.id);
        expect(listRes.status).toBe(200);
        const listed = listRes.body.data.find((s) => s.id === res.body.data.sourceId);
        expect(listed?.status).toBe('READY');
    }, 30000);

    test('TC_TUI_20: unsupported refund-policy.csv stores ERROR with unsupported-format message instead of remaining PROCESSING', async () => {
        const res = await request(app)
            .post(`/api/projects/${project.id}/ai-evaluations/sources/upload`)
            .set('x-test-user', editor.id)
            .attach('file', Buffer.from('policy,30 days\n', 'utf8'), 'refund-policy.csv');

        expect(res.status).toBe(202);
        await processEvaluationPrepare(res.body.data.jobId, { db });

        const source = await db.aiEvaluationKnowledgeSource.findUnique({
            where: { id: res.body.data.sourceId },
        });
        expect(source.status).toBe('ERROR');
        expect(source.provenance?.errorCode).toBe('UNSUPPORTED_SOURCE');
        expect(source.provenance?.message).toMatch(/Use TXT, Markdown, DOCX/i);

        const job = await db.job.findUnique({ where: { id: res.body.data.jobId } });
        expect(job.status).toBe('FAILED');
    }, 30000);

    test('processEvaluationPrepare handles disabled env inside try/catch so PROCESSING source transitions cleanly to ERROR', async () => {
        const res = await request(app)
            .post(`/api/projects/${project.id}/ai-evaluations/sources/upload`)
            .set('x-test-user', editor.id)
            .attach('file', Buffer.from('30 day returns', 'utf8'), 'env-disabled.txt');

        expect(res.status).toBe(202);
        const prev = process.env.AI_EVALUATION_ENABLED;
        process.env.AI_EVALUATION_ENABLED = 'false';
        try {
            await processEvaluationPrepare(res.body.data.jobId, { db });
        } finally {
            process.env.AI_EVALUATION_ENABLED = prev;
        }

        const source = await db.aiEvaluationKnowledgeSource.findUnique({
            where: { id: res.body.data.sourceId },
        });
        expect(source.status).toBe('ERROR');
        expect(source.provenance?.errorCode).toBe('FEATURE_DISABLED');
    }, 30000);
});
