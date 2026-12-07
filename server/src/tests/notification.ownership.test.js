import { describe, test, expect, beforeEach, jest } from '@jest/globals';
import express from 'express';
import request from 'supertest';

const ALICE_ID = 'cnotificationuseralice0001';
const BOB_ID = 'cnotificationuserbob000002';
const ALICE_NOTIF_ID = 'cnotificationitemalice001';
const MISSING_NOTIF_ID = 'cnotificationitemmiss0009';

const notifications = new Map();

const mockPrisma = {
    notification: {
        findFirst: jest.fn(async ({ where, select }) => {
            const row = notifications.get(where?.id);
            if (!row) return null;
            if (where?.userId && row.userId !== where.userId) return null;
            if (!select) return { ...row };
            const picked = {};
            for (const [k, v] of Object.entries(select)) {
                if (v) picked[k] = row[k];
            }
            return picked;
        }),
        update: jest.fn(async ({ where, data }) => {
            const existing = notifications.get(where.id);
            if (!existing) {
                const err = new Error('Record not found');
                err.code = 'P2025';
                throw err;
            }
            const updated = { ...existing, ...data };
            notifications.set(where.id, updated);
            return updated;
        }),
    },
};

jest.unstable_mockModule('../config/prisma.js', () => ({
    default: mockPrisma,
}));

jest.unstable_mockModule('../middlewares/auth.middleware.js', () => ({
    authMiddleware: (req, _res, next) => {
        req.user = { id: req.headers['x-test-user'] || BOB_ID };
        next();
    },
}));

const { default: notificationRoute } = await import('../routes/notification.route.js');

function buildApp() {
    const app = express();
    app.use(express.json());
    app.use('/api/notifications', notificationRoute);
    app.use((err, _req, res, _next) => {
        const status = err.statusCode || err.status || 500;
        res.status(status).json({
            success: false,
            message: err.message || 'Internal server error',
            code: err.code,
        });
    });
    return app;
}

describe('TC_WH_14: Notification read ownership privacy (404 vs 403)', () => {
    let app;

    beforeEach(() => {
        jest.clearAllMocks();
        notifications.clear();
        notifications.set(ALICE_NOTIF_ID, {
            id: ALICE_NOTIF_ID,
            userId: ALICE_ID,
            projectId: 'cproj0000000000000000001',
            type: 'JOB_FINISHED',
            title: 'Job SUCCESS',
            message: 'Unit run finished',
            readAt: null,
        });
        app = buildApp();
    });

    test('TC_WH_14: Bob marking Alice notification as read returns HTTP 404 "Notification not found."', async () => {
        const res = await request(app)
            .patch(`/api/notifications/${ALICE_NOTIF_ID}/read`)
            .set('x-test-user', BOB_ID);

        expect(res.status).toBe(404);
        expect(res.body.message).toBe('Notification not found.');
        expect(notifications.get(ALICE_NOTIF_ID).readAt).toBeNull();
    });

    test('Owner Alice can mark her own notification as read with HTTP 200', async () => {
        const res = await request(app)
            .patch(`/api/notifications/${ALICE_NOTIF_ID}/read`)
            .set('x-test-user', ALICE_ID);

        expect(res.status).toBe(200);
        expect(res.body.success).toBe(true);
        expect(res.body.data.readAt).toBeTruthy();
        expect(notifications.get(ALICE_NOTIF_ID).readAt).toBeTruthy();
    });

    test('Non-existent notification returns HTTP 404 "Notification not found."', async () => {
        const res = await request(app)
            .patch(`/api/notifications/${MISSING_NOTIF_ID}/read`)
            .set('x-test-user', BOB_ID);

        expect(res.status).toBe(404);
        expect(res.body.message).toBe('Notification not found.');
    });
});
