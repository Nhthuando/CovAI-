import { afterAll, expect, jest, test } from "@jest/globals";
import { join } from "node:path";
import { disconnectDb, getDb } from "../../helpers/db.mjs";
import { withProject } from "../../helpers/project-fixtures.mjs";
import { mockGemini, withWorkspace } from "../../helpers/sprint3-jest.mjs";
import { supertestFiles } from "../runner-fixtures.mjs";

const generateText = jest.fn();
const run = jest.fn();
mockGemini(generateText);
jest.unstable_mockModule("@google/generative-ai", () => ({
  GoogleGenerativeAI: class { constructor() { throw new Error("Use the Gemini fixture"); } },
}));
jest.unstable_mockModule("../../../server/src/services/dockerRunner.service.js", () => ({
  dockerRunner: { run }, isPsAvailable: () => false,
}));
const { runIntegrationGenerationPipeline } = await import("../../../server/src/services/integrationApiService.service.js");
const { adaptPlaywrightApiCodeForJest } = await import("../../../server/src/services/supertestCoverageJob.service.js");
const { runSupertest } = await import("../../../server/src/services/supertestRunner.service.js");
const { diagnoseApiFailureLayer } = await import("../../../server/src/services/apiCoverageTracer.service.js");
const { validateGeneratedTestCode } = await import("../../../server/src/validators/aiTestCode.validator.js");
afterAll(disconnectDb);

const spec = "tests/orders.supertest.spec.js";
const files = { "package.json": "{}", [spec]: "test('orders', () => expect(true).toBe(true));" };

test("TC_INT_RUN_02 stores Playwright API generation as Supertest", () => withProject("int-run02", {
  "package.json": supertestFiles["package.json"],
  "app.js": 'const express = require("express"); const app = express(); app.get("/api/v1/products/:id", (req, res) => res.json({ id: req.params.id })); module.exports = app;',
}, async ({ project, snapshot, user }) => {
  const db = await getDb();
  const job = await db.job.create({ data: {
    projectId: project.id, snapshotId: snapshot.id, userId: user.userId, type: "AI_TESTS",
  } });
  const code = [
    'const request = require("supertest");',
    'const app = require("../app");',
    'test("GET /api/v1/products/123 returns 200", async () => { await request(app).get("/api/v1/products/123").expect(200); });',
  ].join("\n");
  generateText.mockResolvedValue(JSON.stringify({ tests: [{ content: code }] }));
  run.mockResolvedValue({ success: true, exitCode: 0, stdout: "", stderr: "" });
  try {
    const result = await runIntegrationGenerationPipeline({
      jobId: job.id, snapshotId: snapshot.id, projectId: project.id,
      framework: "playwright-api", targetEndpoints: ["GET /api/v1/products/:id"],
    });
    const saved = await db.aiTest.findUniqueOrThrow({ where: { id: result.aiTestId } });
    expect(JSON.parse(saved.metaJson).framework).toBe("SUPERTEST");
  } finally {
    await db.job.updateMany({ where: { id: job.id, status: { in: ["QUEUED", "RUNNING"] } },
      data: { status: "CANCELED", finishedAt: new Date() } });
  }
}), 240_000);

test("TC_INT_RUN_03 rewrites the Playwright API import to the generated shim", () =>
  withWorkspace({ "app.js": "module.exports = {};", "tests/order.pw-api.spec.js": "" }, (root) => {
    const result = adaptPlaywrightApiCodeForJest("import { test, expect } from '@playwright/test';",
      root, join(root, "tests", "order.pw-api.spec.js"));
    expect(result).toContain("from '../.covai-temp/playwright-api-shim.mjs'");
  }));

test("TC_INT_RUN_04 passes the specified database URL to the runner", () =>
  withWorkspace(files, async (root) => {
    const databaseUrl = "postgresql://tester:fixture@localhost:5432/orders_test";
    run.mockClear().mockResolvedValue({ success: true, exitCode: 0 });
    await runSupertest("job-orders", root, null, [join(root, spec)], { databaseUrl });
    expect(run.mock.lastCall[0].env.DATABASE_URL).toBe(databaseUrl);
  }));

test("TC_INT_RUN_07 identifies the Prisma connection failure", () => {
  expect(diagnoseApiFailureLayer({
    scenario: { actualStatus: 500, serverErrorMessage: "PrismaClientInitializationError: database connection refused" },
  }).failureLayer).toBe("DATABASE_FAILURE");
});

test("TC_INT_RUN_08 rejects an unexpectedly terminated process", () =>
  withWorkspace(files, async (root) => {
    run.mockResolvedValueOnce({ success: false, exitCode: null, stderr: "terminated" });
    await expect(runSupertest("job-terminated", root, null, [join(root, spec)], { useLiveDatabase: false }))
      .rejects.toMatchObject({ statusCode: 422, message: "[SUPERTEST] Integration tests failed (process terminated unexpectedly)." });
  }));

test("TC_INT_RUN_18 rejects blank, malformed, and forbidden generated code", () => {
  for (const [source, message] of [
    ["   ", "Generated test code is empty"],
    ["const x = ;", expect.stringMatching(/^Generated test code has invalid JS\/TS syntax:/)],
    ["import cp from 'child_process';", "Generated test code contains forbidden module import: child_process"],
  ]) {
    expect(() => validateGeneratedTestCode(source)).toThrow(expect.objectContaining({ statusCode: 422, message }));
  }
});
