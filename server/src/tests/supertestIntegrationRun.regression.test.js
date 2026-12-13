import { jest } from "@jest/globals";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import cookieParser from "cookie-parser";
import jwt from "jsonwebtoken";
import request from "supertest";
import { createAuthTestDatabase } from "./helpers/authTestDatabase.js";

jest.setTimeout(90000);
const testDb = await createAuthTestDatabase();

jest.unstable_mockModule("../config/prisma.js", () => ({
  default: testDb.db,
}));

const queuedJobs = [];
let queueExecutionPromises = [];

jest.unstable_mockModule("../services/queue.service.js", () => ({
  addJobToQueue: jest.fn(async (type, jobId, customData = {}) => {
    queuedJobs.push({ type, jobId, customData });
    if (type === "SUPERTEST_COVERAGE") {
      const [{ runJobInOperationWorkspace }, { processSupertestCoverageJob }] =
        await Promise.all([
          import("../services/projectOperationWorkspace.service.js"),
          import("../services/supertestCoverageJob.service.js"),
        ]);
      const p = runJobInOperationWorkspace(jobId, () =>
        processSupertestCoverageJob(jobId),
      );
      queueExecutionPromises.push(p);
    }
  }),
  addSupertestCoveragePipeline: jest.fn(),
  addCoveragePipeline: jest.fn(),
  checkQueueHealth: jest.fn(async () => ({ ready: true })),
  ensureQueuedJobDelivery: jest.fn(async () => true),
  getQueueRuntimeTelemetry: jest.fn(() => ({ ready: true })),
  isJobActivelyExecuting: jest.fn(() => false),
  getSystemEvidenceRedis: jest.fn(() => null),
  executeJobDirectly: jest.fn(),
  jobQueue: { getJob: jest.fn(async () => null) },
  flowProducer: { add: jest.fn() },
  QUEUE_NAME: "covai-jobs",
  DEFAULT_JOB_OPTIONS: {},
}));

let coverageRoute;
let jobRoute;
let AUTH_PROVIDERS;

try {
  ({ default: coverageRoute } = await import("../routes/coverage.route.js"));
  ({ default: jobRoute } = await import("../routes/job.route.js"));
  ({ AUTH_PROVIDERS } = await import("../../../shared/versionControlMode.js"));
} catch (error) {
  await testDb.close().catch(() => {});
  throw error;
}

const serverNodeModules = path.resolve(process.cwd(), "node_modules");

function makeJwt(user) {
  return jwt.sign(
    {
      userId: user.id,
      userEmail: user.email,
      userName: user.name,
      authProvider: AUTH_PROVIDERS.EMAIL,
    },
    process.env.JWT_SECRET,
    { expiresIn: "15m" },
  );
}

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use("/api/coverage", coverageRoute);
  app.use("/api/job", jobRoute);
  return app;
}

async function pollJobUntilTerminal(app, token, jobId) {
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    const res = await request(app)
      .get(`/api/job/${jobId}`)
      .set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(200);
    const job = res.body?.job;
    if (job && ["SUCCESS", "FAILED", "CANCELED"].includes(job.status)) {
      return job;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
}

describe("Supertest Integration & System Run HTTP Regressions (TC_INT_RUN_01, TC_INT_RUN_09, TC_AW_12, TC_RUN_25)", () => {
  let app;
  let owner;
  let project;
  let tempRoot;

  beforeAll(() => {
    process.env.JWT_SECRET =
      process.env.JWT_SECRET || "supertest-int-run-regression-secret-32ch";
    app = buildApp();
  });

  beforeEach(async () => {
    queuedJobs.length = 0;
    queueExecutionPromises = [];
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "covai-int-http-"));

    await testDb.db.project.updateMany({
      data: { activeSnapshotId: null, activeVcsBranchId: null },
    });
    await testDb.db.jobLog.deleteMany({});
    await testDb.db.jobOutput.deleteMany({});
    await testDb.db.projectOperationRequest.deleteMany({});
    await testDb.db.projectOperation.deleteMany({});
    await testDb.db.job.deleteMany({});
    await testDb.db.coverageFunction.deleteMany({});
    await testDb.db.coverageFile.deleteMany({});
    await testDb.db.coverageSummary.deleteMany({});
    await testDb.db.testScenario.deleteMany({});
    await testDb.db.testRun.deleteMany({});
    await testDb.db.aiTest.deleteMany({});
    await testDb.db.projectMember.deleteMany({});
    await testDb.db.projectSnapshot.updateMany({
      data: { parentSnapshotId: null, restoredFromSnapshotId: null, vcsBranchId: null },
    });
    await testDb.db.projectSnapshot.deleteMany({});
    await testDb.db.project.deleteMany({});
    await testDb.resetAuthTables();

    owner = await testDb.db.user.create({
      data: {
        name: "Integration Owner",
        email: "owner.int@covai.test",
        passwordHash: "hash",
      },
    });
    project = await testDb.db.project.create({
      data: {
        ownerId: owner.id,
        name: "express-integration-fixture",
        defaultBranch: "main",
        members: {
          create: [{ userId: owner.id, role: "OWNER" }],
        },
      },
    });
  });

  afterEach(async () => {
    await Promise.allSettled(queueExecutionPromises);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  afterAll(async () => {
    await testDb.close();
  });

  it("TC_INT_RUN_01: applied Supertest suite for POST /api/v1/auth/login persists a PASSED SUPERTEST TestRun", async () => {
    const repoDir = path.join(tempRoot, "auth-fixture");
    fs.mkdirSync(path.join(repoDir, "tests", "integration"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, "package.json"),
      JSON.stringify({
        name: "auth-fixture",
        version: "1.0.0",
        dependencies: { express: "^5.0.0" },
        devDependencies: { jest: "^29.7.0", supertest: "^7.0.0" },
        jest: { collectCoverage: true },
      }),
    );
    fs.writeFileSync(
      path.join(repoDir, "app.js"),
      [
        "const express = require('express');",
        "const app = express();",
        "app.use(express.json());",
        "app.post('/api/v1/auth/login', (req, res) => {",
        "  if (req.body && req.body.email === 'tester@example.test' && req.body.password === 'FixturePass123!') {",
        "    return res.status(200).json({ accessToken: 'fixture-token' });",
        "  }",
        "  return res.status(401).json({ error: 'Invalid credentials' });",
        "});",
        "module.exports = app;",
      ].join("\n"),
    );
    const appliedTestCode = [
      "const request = require('supertest');",
      "const app = require('../../app');",
      "describe('POST /api/v1/auth/login', () => {",
      "  it('logs in fixture user and returns 200', async () => {",
      "    const res = await request(app).post('/api/v1/auth/login').send({ email: 'tester@example.test', password: 'FixturePass123!' });",
      "    expect(res.status).toBe(200);",
      "    expect(res.body.accessToken).toBe('fixture-token');",
      "  });",
      "});",
    ].join("\n");
    fs.writeFileSync(
      path.join(repoDir, "tests", "integration", "auth-login.test.js"),
      appliedTestCode,
    );
    fs.symlinkSync(serverNodeModules, path.join(repoDir, "node_modules"), "junction");

    const snapshot = await testDb.db.projectSnapshot.create({
      data: {
        id: "snap-int-run-01",
        projectId: project.id,
        source: "ZIP",
        rootDir: repoDir,
        storagePath: repoDir,
      },
    });
    await testDb.db.aiTest.create({
      data: {
        id: "ai-auth-login-1",
        projectId: project.id,
        snapshotId: snapshot.id,
        mode: "FULL",
        filePath: "tests/integration/auth-login.test.js",
        content: appliedTestCode,
        metaJson: JSON.stringify({
          framework: "SUPERTEST",
          status: "APPLIED",
          appliedScenarios: ["sc-login-200"],
          requests: [
            {
              scenarioId: "sc-login-200",
              testName: "logs in fixture user and returns 200",
              method: "POST",
              path: "/api/v1/auth/login",
              enabled: true,
            },
          ],
        }),
      },
    });

    const token = makeJwt(owner);
    const triggerRes = await request(app)
      .post(`/api/coverage/${snapshot.id}/integration/run`)
      .set("Authorization", `Bearer ${token}`)
      .send({ targetEndpoint: "POST /api/v1/auth/login" });

    expect(triggerRes.status).toBe(202);
    expect(triggerRes.body.jobId).toBeTruthy();

    await Promise.all(queueExecutionPromises);
    const job = await pollJobUntilTerminal(app, token, triggerRes.body.jobId);
    expect(job.status).toBe("SUCCESS");

    const runs = await testDb.db.testRun.findMany({
      where: { snapshotId: snapshot.id, type: "SUPERTEST" },
      orderBy: { createdAt: "desc" },
    });
    expect(runs.length).toBeGreaterThanOrEqual(1);
    expect(runs[0].status).toBe("PASSED");
    expect(runs[0].passedTests).toBe(1);
    expect(runs[0].failedTests).toBe(0);
  });

  it("TC_INT_RUN_09: GET /health integration run completes SUCCESS and reports job.result.coverage.lines in [0, 100]", async () => {
    const repoDir = path.join(tempRoot, "health-fixture");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, "package.json"),
      JSON.stringify({
        name: "health-fixture",
        version: "1.0.0",
        dependencies: { express: "^5.0.0" },
        devDependencies: { jest: "^29.7.0", supertest: "^7.0.0" },
        jest: { collectCoverage: true },
      }),
    );
    fs.writeFileSync(
      path.join(repoDir, "app.js"),
      [
        "const express = require('express');",
        "const app = express();",
        "app.get('/health', (_req, res) => res.status(200).json({ status: 'ok' }));",
        "module.exports = app;",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(repoDir, "health.supertest.spec.js"),
      [
        "const request = require('supertest');",
        "const app = require('./app');",
        "describe('Health endpoint', () => {",
        "  it('responds 200', async () => {",
        "    const res = await request(app).get('/health');",
        "    expect(res.status).toBe(200);",
        "  });",
        "});",
      ].join("\n"),
    );
    fs.symlinkSync(serverNodeModules, path.join(repoDir, "node_modules"), "junction");

    const snapshot = await testDb.db.projectSnapshot.create({
      data: {
        id: "snap-int-run-09",
        projectId: project.id,
        source: "ZIP",
        rootDir: repoDir,
        storagePath: repoDir,
      },
    });

    const token = makeJwt(owner);
    const triggerRes = await request(app)
      .post(`/api/coverage/${snapshot.id}/integration/run`)
      .set("Authorization", `Bearer ${token}`)
      .send({ targetEndpoint: "GET /health" });

    expect(triggerRes.status).toBe(202);
    expect(triggerRes.body.jobId).toBeTruthy();

    await Promise.all(queueExecutionPromises);
    const job = await pollJobUntilTerminal(app, token, triggerRes.body.jobId);
    expect(job.status).toBe("SUCCESS");
    expect(typeof job.result?.coverage?.lines).toBe("number");
    expect(job.result.coverage.lines).toBeGreaterThanOrEqual(0);
    expect(job.result.coverage.lines).toBeLessThanOrEqual(100);
  });

  it("TC_AW_12 server contract: POST /api/coverage/:snapshotId/integration/run queues api/health.test.js", async () => {
    const repoDir = path.join(tempRoot, "aw12-fixture");
    fs.mkdirSync(path.join(repoDir, "api"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, "package.json"),
      JSON.stringify({
        name: "aw12-fixture",
        version: "1.0.0",
        dependencies: { express: "^5.0.0" },
        devDependencies: { jest: "^29.7.0", supertest: "^7.0.0" },
      }),
    );
    fs.writeFileSync(
      path.join(repoDir, "app.js"),
      "const express = require('express'); const app = express(); app.get('/health', (_req, res) => res.sendStatus(200)); module.exports = app;",
    );
    fs.writeFileSync(
      path.join(repoDir, "api", "health.test.js"),
      "const request = require('supertest'); const app = require('../app'); test('health', async () => { const res = await request(app).get('/health'); expect(res.status).toBe(200); });",
    );
    fs.symlinkSync(serverNodeModules, path.join(repoDir, "node_modules"), "junction");

    const snapshot = await testDb.db.projectSnapshot.create({
      data: {
        id: "snap-aw-12",
        projectId: project.id,
        source: "ZIP",
        rootDir: repoDir,
        storagePath: repoDir,
      },
    });

    const token = makeJwt(owner);
    const triggerRes = await request(app)
      .post(`/api/coverage/${snapshot.id}/integration/run`)
      .set("Authorization", `Bearer ${token}`)
      .send();

    expect(triggerRes.status).toBe(202);
    expect(triggerRes.body.success).toBe(true);
    expect(triggerRes.body.jobId).toBeTruthy();
    await Promise.all(queueExecutionPromises);
  });

  it("TC_RUN_25 HTTP contract: POST /api/coverage/snap_e2e/system/run returns HTTP 202 with data.job.type === 'SYSTEM_TEST_ANALYSIS'", async () => {
    const repoDir = path.join(tempRoot, "e2e-fixture");
    fs.mkdirSync(path.join(repoDir, "tests"), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, "package.json"),
      JSON.stringify({
        name: "e2e-fixture",
        version: "1.0.0",
        devDependencies: { "@playwright/test": "^1.50.0" },
      }),
    );
    fs.writeFileSync(
      path.join(repoDir, "playwright.config.js"),
      "module.exports = { testDir: './tests' };",
    );

    await testDb.db.projectSnapshot.create({
      data: {
        id: "snap_e2e",
        projectId: project.id,
        source: "ZIP",
        rootDir: repoDir,
        storagePath: repoDir,
      },
    });

    const res = await request(app)
      .post("/api/coverage/snap_e2e/system/run")
      .set("Authorization", `Bearer ${makeJwt(owner)}`)
      .send({ framework: "playwright" });

    expect(res.status).toBe(202);
    expect(res.body.success).toBe(true);
    expect(res.body.data.jobId).toBeTruthy();
    expect(res.body.data.job.type).toBe("SYSTEM_TEST_ANALYSIS");
    expect(queuedJobs).toHaveLength(1);
    expect(queuedJobs[0].type).toBe("SYSTEM_TEST_ANALYSIS");
  });
});
