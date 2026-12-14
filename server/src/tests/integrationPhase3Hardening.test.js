import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { extractValidEndpoints } from "../services/apiEndpointParser.service.js";
import { extractTestRequests } from "../services/testSourceParser.service.js";
import { buildIntegrationTestPrompt } from "../services/integrationAiTestGenerator.service.js";
import { coverageHitMetrics } from "../services/integrationCoverageRound.service.js";
import { pruneScenariosFromCode } from "../services/scenarioManager.service.js";
import { discoverProjectIntegrationTests } from "../services/integrationWorkspace.service.js";
import { detectIntegrationFrameworks } from "../services/integrationDetection.service.js";
import { isTargetedEndpointSelection } from "../services/integrationApiService.service.js";

describe("Phase 3 Integration Engine Hardening (Fastify/Vitest Monorepo, Targeted Scope, Discovery)", () => {
  test("extractValidEndpoints propagates Fastify encapsulated plugin prefixes (/api/v1) and populates file metadata", () => {
    const sourceCode = [
      {
        path: "apps/api/src/app.js",
        content: `
          import Fastify from 'fastify';
          import accessoriesRoutes from './modules/accessories/accessories.routes.js';
          import healthRoutes from './modules/health/health.routes.js';

          export async function buildApp() {
            const app = Fastify({ logger: false });
            await app.register(healthRoutes);
            await app.register(
              async function v1Routes(api) {
                await api.register(accessoriesRoutes);
              },
              { prefix: '/api/v1' }
            );
            return app;
          }
        `,
      },
      {
        path: "apps/api/src/modules/health/health.routes.js",
        content: `
          export default async function healthRoutes(fastify) {
            fastify.get('/health/live', async () => ({ status: 'live' }));
          }
        `,
      },
      {
        path: "apps/api/src/modules/accessories/accessories.routes.js",
        content: `
          export default async function accessoriesRoutes(fastify) {
            fastify.get('/accessories', async () => ({ items: [] }));
            fastify.post('/accessories', async () => ({ id: 'acc-1' }));
          }
        `,
      },
    ];

    const endpoints = extractValidEndpoints(sourceCode);
    const keys = endpoints.map((e) => `${e.method} ${e.fullPath}`);
    expect(keys).toContain("GET /health/live");
    expect(keys).toContain("GET /api/v1/accessories");
    expect(keys).toContain("POST /api/v1/accessories");

    const accGet = endpoints.find(
      (e) => e.method === "GET" && e.fullPath === "/api/v1/accessories",
    );
    expect(accGet?.file).toBe(
      "apps/api/src/modules/accessories/accessories.routes.js",
    );
  });

  test("extractTestRequests parses Fastify app.inject({ method, url, payload }) requests", () => {
    const code = `
      import { describe, it, expect } from 'vitest';
      describe('POST /api/v1/accessories', () => {
        it('creates an accessory via Fastify inject', async () => {
          const res = await app.inject({
            method: 'POST',
            url: '/api/v1/accessories',
            payload: { name: 'Helmet', price: 120000 }
          });
          expect(res.statusCode).toBe(201);
        });
      });
    `;
    const reqs = extractTestRequests(
      code,
      "apps/api/tests/integration/accessories.test.js",
    );
    expect(reqs).toHaveLength(1);
    expect(reqs[0]).toMatchObject({
      method: "POST",
      path: "/api/v1/accessories",
      expectedStatus: 201,
      payload: { name: "Helmet", price: 120000 },
    });
  });

  test("buildIntegrationTestPrompt emits Vitest + Fastify + Strict Targeted Scope rules", () => {
    const prompt = buildIntegrationTestPrompt({
      endpoints: [
        {
          method: "GET",
          path: "/api/v1/accessories",
          fullPath: "/api/v1/accessories",
          routerFile: "apps/api/src/modules/accessories/accessories.routes.js",
          sourceFile: "apps/api/src/modules/accessories/accessories.routes.js",
        },
      ],
      sourceCode: [
        {
          path: "apps/api/src/app.js",
          content: `import Fastify from 'fastify'; export async function buildApp() { return Fastify(); }`,
        },
      ],
      targetFilePath: "apps/api/tests/integration/api-integration.test.js",
      moduleSystem: "esm",
      isTargetedBatch: true,
      testRunner: "vitest",
    });

    expect(prompt).toContain("VITEST RUNNER (DETECTED, MANDATORY)");
    expect(prompt).toContain("STRICT TARGETED ENDPOINT SCOPE (MANDATORY)");
    expect(prompt).toContain("FASTIFY ENTRY RULE");
  });

  test("pruneScenariosFromCode deterministically strips out-of-scope endpoint tests while keeping targeted ones", () => {
    const mixedSuite = `
      import { describe, it, expect } from 'vitest';
      describe('Integration Suite', () => {
        it('fetches accessories (selected)', async () => {
          const res = await app.inject({ method: 'GET', url: '/api/v1/accessories' });
          expect(res.statusCode).toBe(200);
        });
        it('fetches orders (unselected leak)', async () => {
          const res = await app.inject({ method: 'GET', url: '/api/v1/orders' });
          expect(res.statusCode).toBe(200);
        });
      });
    `;
    const parsedReqs = extractTestRequests(
      mixedSuite,
      "apps/api/tests/integration/api-integration.test.js",
    );
    const outOfScope = parsedReqs.filter(
      (r) => r.path !== "/api/v1/accessories",
    );
    const pruned = pruneScenariosFromCode(mixedSuite, parsedReqs, outOfScope);

    const remaining = extractTestRequests(
      pruned,
      "apps/api/tests/integration/api-integration.test.js",
    );
    expect(remaining).toHaveLength(1);
    expect(remaining[0].path).toBe("/api/v1/accessories");
    expect(pruned).not.toContain("/api/v1/orders");
  });

  test("coverageHitMetrics scopes strictly to allowedFiles during targeted generation", () => {
    const coverage = {
      "/repo/apps/api/src/modules/accessories/accessories.routes.js": {
        s: { 0: 1, 1: 1 },
        f: { 0: 1 },
        b: {},
      },
      "/repo/apps/api/src/modules/orders/orders.routes.js": {
        s: { 0: 0, 1: 0, 2: 0, 3: 0 },
        f: { 0: 0 },
        b: {},
      },
    };
    const scoped = coverageHitMetrics(coverage, "", {
      allowedFiles: ["apps/api/src/modules/accessories/accessories.routes.js"],
    });
    expect(scoped?.avgPct).toBe(100);
  });

  test("monorepo integration discovery finds apps/api/tests/integrationVitest suites and excludes tests/system Playwright specs", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "covai-p3-int-"));
    try {
      fs.mkdirSync(path.join(tmpDir, "apps/api/tests/integration"), {
        recursive: true,
      });
      fs.mkdirSync(path.join(tmpDir, "tests/system"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify({ name: "monorepo-root", private: true }),
      );
      fs.writeFileSync(
        path.join(tmpDir, "apps/api/package.json"),
        JSON.stringify({
          name: "@demo/api",
          type: "module",
          dependencies: { fastify: "^5.0.0" },
          devDependencies: { vitest: "^3.0.0", supertest: "^7.0.0" },
        }),
      );
      fs.writeFileSync(
        path.join(tmpDir, "apps/api/tests/integration/accessories.test.js"),
        `import { describe, it, expect } from 'vitest';
         describe('GET /api/v1/accessories', () => {
           it('lists accessories', async () => {
             const res = await app.inject({ method: 'GET', url: '/api/v1/accessories' });
             expect(res.statusCode).toBe(200);
           });
         });`,
      );
      fs.writeFileSync(
        path.join(tmpDir, "tests/system/storefront.spec.js"),
        `import { test, expect } from '@playwright/test';
         test('opens home page', async ({ page }) => {
           await page.goto('/');
           await expect(page).toHaveTitle(/Demo/);
         });`,
      );

      const detected = await detectIntegrationFrameworks(tmpDir);
      expect(detected.runner).toBe("vitest");
      expect(detected.supertest.detected).toBe(true);
      expect(
        detected.supertest.files.map((f) =>
          path.relative(tmpDir, f).replace(/\\/g, "/"),
        ),
      ).toEqual(["apps/api/tests/integration/accessories.test.js"]);

      const suites = await discoverProjectIntegrationTests(tmpDir);
      expect(suites.map((s) => s.filePath)).toEqual([
        "apps/api/tests/integration/accessories.test.js",
      ]);
      expect(suites[0].requests).toHaveLength(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("isTargetedEndpointSelection treats partial subset as targeted and 100% endpoint selection as full-project generation", () => {
    const singleEndpointProject = [{ method: "GET", fullPath: "/api/products" }];
    // Selecting 1/1 endpoints via "+ Generate Selected (1)" covers the entire project -> full coverage boosting enabled
    expect(
      isTargetedEndpointSelection({
        targetEndpoints: ["GET /api/products"],
        allEndpoints: singleEndpointProject,
        endpointsToGenerate: singleEndpointProject,
      }),
    ).toBe(false);

    const multiEndpointProject = [
      { method: "GET", fullPath: "/api/v1/accessories" },
      { method: "POST", fullPath: "/api/v1/accessories" },
      { method: "GET", fullPath: "/api/v1/orders" },
    ];
    // Selecting 1/3 endpoints -> strict targeted batch (must not leak unselected routes)
    expect(
      isTargetedEndpointSelection({
        targetEndpoints: ["GET /api/v1/accessories"],
        allEndpoints: multiEndpointProject,
        endpointsToGenerate: [multiEndpointProject[0]],
      }),
    ).toBe(true);

    // Selecting all 3/3 endpoints -> full-project generation
    expect(
      isTargetedEndpointSelection({
        targetEndpoints: [
          "GET /api/v1/accessories",
          "POST /api/v1/accessories",
          "GET /api/v1/orders",
        ],
        allEndpoints: multiEndpointProject,
        endpointsToGenerate: multiEndpointProject,
      }),
    ).toBe(false);
  });
});
