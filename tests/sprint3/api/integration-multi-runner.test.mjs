import { afterAll, expect, test } from "@jest/globals";
import { expect as pollExpect } from "@playwright/test";
import { disconnectDb, getDb } from "../../helpers/db.mjs";
import { withProject } from "../../helpers/project-fixtures.mjs";
import { integrationArtifact, unitDraft, unitFiles } from "../integration-fixtures.mjs";
import { cancelRunnerJobs, supertestFiles, supertestSpec } from "../runner-fixtures.mjs";

afterAll(disconnectDb);
const coverage = (snapshot, suffix) => "/coverage/" + snapshot.id + "/" + suffix;
const healthPath = "tests/health.supertest.spec.js";
const healthCode = supertestFiles[supertestSpec].replace("../../app", "../app");
const expressFiles = Object.fromEntries(Object.entries(supertestFiles).filter(([path]) => path !== supertestSpec));
const healthFiles = { ...expressFiles, [healthPath]: healthCode };
const loginPath = "tests/login.supertest.spec.js";
const loginEndpoint = "POST /api/v1/auth/login";
const loginCode = [
  'const request = require("supertest"); const app = require("../app");',
  'test("POST /api/v1/auth/login returns 200", () => request(app).post("/api/v1/auth/login")',
  '  .send({ email: "tester@example.test", password: "FixturePass123!" }).expect(200));',
].join("\n");
const loginFiles = {
  ...expressFiles,
  "app.js": [
    'const express = require("express"); const app = express(); app.use(express.json());',
    'app.post("/api/v1/auth/login", (req, res) => {',
    '  if (req.body.email === "tester@example.test" && req.body.password === "FixturePass123!")',
    '    return res.json({ accessToken: "fixture-token" });',
    '  return res.sendStatus(401);',
    '}); module.exports = app;',
  ].join("\n"),
  [loginPath]: loginCode,
};

async function finishedCoverage({ client, snapshot }, targetEndpoint, inspect) {
  let response;
  let job;
  const terminal = ["SUCCESS", "FAILED", "CANCELED", "PARTIAL"];
  try {
    response = await client.post(coverage(snapshot, "integration/run")).send({ targetEndpoint });
    expect(response.status).toBe(202);
    await pollExpect.poll(async () => {
      const detail = await client.get("/job/" + response.body.jobId);
      job = detail.body.job;
      return terminal.includes(job?.status);
    }, { timeout: 180_000 }).toBe(true);
    await inspect(job);
  } finally {
    if (!terminal.includes(job?.status)) await cancelRunnerJobs(client, response?.body);
  }
}

test("TC_INT_RUN_01 persists a passed run for an applied login test", () => withProject("int-run01", loginFiles,
  async (fixture) => {
    const db = await getDb();
    await db.aiTest.create({ data: integrationArtifact(fixture, {
      filePath: loginPath, content: loginCode, scenarioId: "login-fixture", endpoint: loginEndpoint, status: "APPLIED",
    }) });
    await finishedCoverage(fixture, loginEndpoint, async () => {
      const run = await db.testRun.findFirst({ where: { snapshotId: fixture.snapshot.id, type: "SUPERTEST" },
        orderBy: { createdAt: "desc" } });
      expect(run?.status).toBe("PASSED");
    });
  }), 240_000);

test("TC_INT_RUN_09 reports numeric line coverage for the Supertest job", () => withProject("int-run09", healthFiles,
  (fixture) => finishedCoverage(fixture, "GET /health", (job) => {
    expect(job.status).toBe("SUCCESS");
    expect(typeof job.result?.coverage?.lines).toBe("number");
    expect(job.result.coverage.lines).toBeGreaterThanOrEqual(0);
    expect(job.result.coverage.lines).toBeLessThanOrEqual(100);
  })), 240_000);

test("TC_INT_RUN_11 applies the saved Supertest artifact", () => withProject("int-run11", expressFiles,
  async (fixture) => {
    const db = await getDb();
    const artifact = await db.aiTest.create({ data: integrationArtifact(fixture, {
      filePath: healthPath, content: healthCode, scenarioId: "health-fixture", endpoint: "GET /health",
    }) });
    const response = await fixture.client.post(coverage(fixture.snapshot, "integration/apply-tests"))
      .send({ testIds: [artifact.id] });
    expect(response.status).toBe(200);
    expect(response.body.data.message).toBe("Successfully applied 1 test file(s) into project source code.");
  }), 240_000);

test("TC_INT_RUN_12 rejects applying when the snapshot has no generated artifacts", () =>
  withProject("int-run12", expressFiles, async ({ client, snapshot }) => {
    const response = await client.post(coverage(snapshot, "integration/apply-tests")).send({ testIds: [] });
    expect(response.status).toBe(404);
    expect(response.body.message).toBe("No integration tests found to apply to source code");
  }), 240_000);

test("TC_INT_RUN_16 starts the unit coverage pipeline", () => withProject("int-run16", {
  ...unitFiles, "src/add.test.js": unitDraft("add").fullUpdatedContent,
}, async ({ client, snapshot }) => {
  let response;
  try {
    response = await client.post(coverage(snapshot, "run")).send({});
    expect(response.status).toBe(200);
    expect(response.body.message).toBe("Coverage pipeline started.");
  } finally {
    await cancelRunnerJobs(client, response?.body);
  }
}), 240_000);
