import { afterAll, expect, jest, test } from "@jest/globals";
import express from "express";
import supertest from "supertest";
import { authHeader } from "../../helpers/api.mjs";
import { disconnectDb, getDb } from "../../helpers/db.mjs";
import { withProject } from "../../helpers/project-fixtures.mjs";
import { addProjectMember } from "../../helpers/project.mjs";
import { mockGemini } from "../../helpers/sprint3-jest.mjs";
import { integrationArtifact, unitDraft, unitFiles } from "../integration-fixtures.mjs";
import { playwrightFiles, supertestFiles } from "../runner-fixtures.mjs";

const generateText = jest.fn(async () => { throw new Error("Unexpected Gemini request"); });
mockGemini(generateText);
jest.unstable_mockModule("@google/generative-ai", () => ({
  GoogleGenerativeAI: class { constructor() { throw new Error("Use the deterministic Gemini fixture"); } },
}));
jest.unstable_mockModule("../../../server/src/services/queue.service.js", () => ({
  addJobToQueue: jest.fn().mockResolvedValue(undefined),
  addSupertestCoveragePipeline: jest.fn(),
  executeJobDirectly: jest.fn(),
  flowProducer: {},
  getQueueRuntimeTelemetry: () => ({}),
  getSystemEvidenceRedis: () => null,
  isJobActivelyExecuting: () => false,
  jobQueue: {},
  QUEUE_NAME: "qa-s3-in-process",
}));
const proposalPath = "../../../server/src/services/systemGenerationProposal.service.js";
const proposal = await import(proposalPath);
jest.unstable_mockModule(proposalPath, () => ({
  ...proposal,
  createSystemGenerationDraft: ({ signal }) => new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }),
}));
const { default: coverageRoutes } = await import("../../../server/src/routes/coverage.route.js");
const { scenarioArtifactVersion } = await import("../../../server/src/services/scenarioManager.service.js");
const { captureProjectProposalBase } = await import("../../../server/src/services/projectProposalBase.service.js");

const app = express();
app.use(express.json());
app.use("/api/coverage", coverageRoutes);
function post({ snapshot, user }, suffix) {
  const request = supertest(app).post("/api/coverage/" + snapshot.id + "/" + suffix);
  return user ? request.set(authHeader(user.accessToken)) : request;
}
afterAll(disconnectDb);

function useUnitFixture() {
  generateText.mockImplementation(async (prompt) => {
    const draft = unitDraft(/\bfunction subtract\b/.test(prompt) ? "subtract" : "add");
    return JSON.stringify({ ...draft, suggestedTestCode: draft.fullUpdatedContent, explanation: "Fixture arithmetic test." });
  });
}

test("TC_INT_RUN_05 requires a file path to suggest a test", () => withProject("int-run05", unitFiles,
  async (fixture) => {
    const response = await post(fixture, "suggest-testcase").send({ framework: "jest", validationMode: "fast" });
    expect(response.status).toBe(400);
    expect(response.body.message).toBe("filePath is required in body.");
  }), 240_000);

test("TC_INT_RUN_06 denies anonymous users and viewers integration generation", () =>
  withProject("int-run06", supertestFiles, async ({ project, snapshot }) => {
    const viewer = await addProjectMember(project, "VIEWER", "int-run06-viewer");
    const body = { framework: "supertest", targetEndpoints: ["GET /health"] };
    const endpoint = "integration/generate-tests";
    const anonymous = await post({ snapshot }, endpoint).send(body);
    const readOnly = await post({ snapshot, user: viewer }, endpoint).send(body);
    expect(anonymous.status).toBe(401);
    expect(anonymous.body.message).toBe("Token not found!");
    expect(readOnly.status).toBe(403);
    expect(readOnly.body.message).toBe("Your role does not allow this action");
  }), 240_000);

test("TC_INT_RUN_10 admits regeneration for the saved create-order scenario", () =>
  withProject("int-run10", supertestFiles, async (fixture) => {
    const db = await getDb();
    const artifact = await db.aiTest.create({ data: integrationArtifact(fixture, {
      filePath: "tests/orders.supertest.spec.js",
      content: 'test("creates an order", () => expect(201).toBe(201));',
      scenarioId: "create-order", endpoint: "POST /orders",
    }) });
    let response;
    try {
      response = await post(fixture, "integration/regenerate-scenario").send({
        scenarioId: "create-order", framework: "supertest",
        failureContext: { expectedStatus: 200, actualStatus: 201 },
        expectedVersion: scenarioArtifactVersion(artifact),
      });
      expect(response.status).toBe(202);
      expect(response.body.data.message).toBe("Scenario regeneration job queued successfully.");
    } finally {
      const jobId = response?.body.data?.job?.id;
      if (jobId) await fixture.client.post("/job/" + jobId + "/cancel");
    }
  }), 240_000);

test("TC_INT_RUN_13 returns generated Jest code for one uncovered source file", () =>
  withProject("int-run13", unitFiles, async (fixture) => {
    useUnitFixture();
    const response = await post(fixture, "suggest-testcase").send({
      filePath: "src/add.js", framework: "jest", validationMode: "fast",
    });
    expect(response.status).toBe(200);
    expect(response.body.data.testCode).toEqual(expect.stringMatching(/\S/));
  }), 240_000);

test("TC_INT_RUN_14 returns two suggestions for the uncovered batch", () =>
  withProject("int-run14", unitFiles, async (fixture) => {
    useUnitFixture();
    const response = await post(fixture, "suggest-testcase-all").send({
      filePaths: ["src/add.js", "src/subtract.js"], framework: "jest", validationMode: "fast",
    });
    expect(response.status).toBe(200);
    expect(response.body.data.count).toBe(2);
  }), 240_000);

test("TC_INT_RUN_15 updates the snapshot with the generated Jest suggestion", () =>
  withProject("int-run15", unitFiles, async (fixture) => {
    const draft = unitDraft("add");
    const proposalBase = await captureProjectProposalBase({
      projectId: fixture.project.id, snapshotId: fixture.snapshot.id, userId: fixture.user.userId,
      path: draft.testFile,
    });
    const response = await post(fixture, "apply-test-suggestion").send({
      suggestion: { ...draft, proposalBase }, requestId: "apply_add_01", dryRun: false, skipBackgroundJob: true,
    });
    expect(response.status).toBe(200);
    expect(response.body.data.fileUpdated).toBe(true);
  }), 240_000);

test("TC_INT_RUN_17 admits twenty routes including one at the length limit", () =>
  withProject("int-run17", playwrightFiles, async (fixture) => {
    const path = "system/generate-tests";
    const routes = Array.from({ length: 19 }, (_, i) => "/r" + String(i + 1).padStart(2, "0"));
    routes.push("/" + "a".repeat(499));
    let response;
    try {
      response = await post(fixture, path).send({ framework: "playwright", executionMode: "full", routes });
      expect(response.status).toBe(202);
      expect(response.body.data.state).toBe("RUNNING");
    } finally {
      if (response?.body.data?.id) await supertest(app).delete("/api/coverage/" + fixture.snapshot.id + "/" + path)
        .set(authHeader(fixture.user.accessToken));
    }
  }), 240_000);
