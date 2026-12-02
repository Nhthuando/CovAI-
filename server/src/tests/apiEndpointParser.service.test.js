import { describe, test, expect } from '@jest/globals';
import { extractValidEndpoints, extractMountPaths } from '../services/apiEndpointParser.service.js';

describe('apiEndpointParser.service', () => {
    test('resolves destructured factory router mounts and excludes unmounted dead route files', () => {
        const mockFiles = [
            {
                path: 'src/app.js',
                content: `
                    const express = require('express');
                    const { createCheckoutRouter, createWebhookRouter } = require('./modules/payments/payments.routes');
                    const { createCategoriesRouter } = require('./modules/categories/categories.routes');
                    const app = express();
                    app.use('/api/v1/webhooks', createWebhookRouter({}));
                    app.use('/api/v1/categories', createCategoriesRouter({}));
                    app.use('/api/v1/checkout', createCheckoutRouter({}));
                    module.exports = app;
                `,
            },
            {
                path: 'src/modules/categories/categories.routes.js',
                content: `
                    const express = require('express');
                    function createCategoriesRouter() {
                        const router = express.Router();
                        router.get('/', (req, res) => res.json([]));
                        return router;
                    }
                    module.exports = { createCategoriesRouter };
                `,
            },
            {
                path: 'src/modules/payments/payments.routes.js',
                content: `
                    const express = require('express');
                    function createCheckoutRouter() {
                        const router = express.Router();
                        router.post('/sessions', (req, res) => res.json({}));
                        return router;
                    }
                    function createWebhookRouter() {
                        const router = express.Router();
                        router.post('/stripe', (req, res) => res.json({}));
                        return router;
                    }
                    module.exports = { createCheckoutRouter, createWebhookRouter };
                `,
            },
            {
                path: 'src/modules/auth/auth.routes.js',
                content: `
                    const express = require('express');
                    function createAuthRouter() {
                        const router = express.Router();
                        router.use(noStoreMiddleware);
                        router.post('/login', (req, res) => res.json({}));
                        router.post('/register', (req, res) => res.json({}));
                        return router;
                    }
                    module.exports = { createAuthRouter };
                `,
            },
        ];

        const mounts = extractMountPaths(mockFiles);
        expect(mounts.map((m) => `${m.mountPath}:${m.factoryName}`)).toEqual(
            expect.arrayContaining([
                '/api/v1/webhooks:createWebhookRouter',
                '/api/v1/categories:createCategoriesRouter',
                '/api/v1/checkout:createCheckoutRouter',
            ])
        );

        const endpoints = extractValidEndpoints(mockFiles);
        expect(endpoints.map((e) => `${e.method} ${e.fullPath}`).sort()).toEqual([
            'GET /api/v1/categories',
            'POST /api/v1/checkout/sessions',
            'POST /api/v1/webhooks/stripe',
        ]);
    });

    test('preserves standalone route files when no app.use mount tree is present', () => {
        const standaloneFiles = [
            {
                path: 'src/routes/user.route.js',
                content: `
                    const express = require('express');
                    const router = express.Router();
                    router.get('/users', (req, res) => res.json([]));
                    router.post('/users', (req, res) => res.json({}));
                    module.exports = router;
                `,
            },
        ];

        const endpoints = extractValidEndpoints(standaloneFiles);
        expect(endpoints.map((e) => `${e.method} ${e.fullPath}`)).toEqual([
            'GET /users',
            'POST /users',
        ]);
    });

    test('keeps direct sub-routers imported by a mounted barrel router', () => {
        const nestedFiles = [
            {
                path: 'src/app.js',
                content: `
                    const express = require('express');
                    const apiRouter = require('./routes/index');
                    const app = express();
                    app.use('/api', apiRouter);
                    module.exports = app;
                `,
            },
            {
                path: 'src/routes/index.js',
                content: `
                    const express = require('express');
                    const usersRouter = require('./users.routes');
                    const router = express.Router();
                    router.use('/users', usersRouter);
                    module.exports = router;
                `,
            },
            {
                path: 'src/routes/users.routes.js',
                content: `
                    const express = require('express');
                    const router = express.Router();
                    router.get('/', (req, res) => res.json([]));
                    module.exports = router;
                `,
            },
        ];

        const endpoints = extractValidEndpoints(nestedFiles);
        expect(endpoints).toHaveLength(1);
        expect(endpoints[0].sourceFile).toBe('src/routes/users.routes.js');
    });
});
