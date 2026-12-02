import { afterAll, expect, test } from "@jest/globals";
import { randomUUID } from "node:crypto";
import { api } from "../../helpers/api.mjs";
import { disconnectDb, getDb } from "../../helpers/db.mjs";
import { withProject } from "../../helpers/project-fixtures.mjs";
import { addProjectMember, projectApi } from "../../helpers/project.mjs";

const files = {
  "package.json": '{"name":"qa-ai-tests","version":"1.0.0"}',
  "src/calc.js": "export const sum = (a, b) => a + b;",
};
const content = "test('sum', () => expect(1 + 1).toBe(2));";
const resultsPath = "/files/ai-test-results";
const testsPath = (project) => "/projects/" + project.id + "/ai/tests";
afterAll(disconnectDb);

async function seedTest({ project, snapshot }, label = "ai-test-1", extra = {}) {
  const db = await getDb();
  return db.aiTest.create({ data: {
    id: label + "-" + randomUUID(), projectId: project.id, snapshotId: snapshot.id,
    mode: "FULL", filePath: "tests/calc.test.js", content, ...extra,
  } });
}

test("TC_AIG_01 returns only the latest test on the first page", () => withProject("aig01", files,
  async (fixture) => {
    const viewer = await addProjectMember(fixture.project, "VIEWER", "aig01-viewer");
    await seedTest(fixture, "test-old", { createdAt: new Date("2026-01-01T00:00:00Z") });
    const latest = await seedTest(fixture, "test-new", { createdAt: new Date("2026-01-02T00:00:00Z") });
    const response = await projectApi(viewer).get(testsPath(fixture.project)).query({ page: 1, limit: 1 });
    expect(response.status).toBe(200);
    expect(response.body.items.map(({ id }) => id)).toEqual([latest.id]);
  }), 240_000);

test("TC_AIG_03 stores the owner's test result with output and duration", () => withProject("aig03", files,
  async (fixture) => {
    const { id } = await seedTest(fixture);
    const result = { aiTestId: id, status: "PASS", output: "2 passed, 0 failed", duration: 145 };
    const response = await fixture.client.post(resultsPath).send({ ...result, snapshotId: fixture.snapshot.id });
    expect(response.status).toBe(201);
    expect(response.body).toMatchObject(result);
  }), 240_000);

test("TC_AIG_11 requires authentication for every context and AI-test route", () => withProject("aig11", files,
  async (fixture) => {
    const { id } = await seedTest(fixture);
    const context = "/projects/" + fixture.project.id + "/ai-context";
    const tests = testsPath(fixture.project);
    for (const [method, path] of [
      ["get", context], ["put", context], ["post", context + "/preview"],
      ["get", tests], ["get", tests + "/" + id], ["post", resultsPath],
    ]) {
      const request = api()[method](path);
      const response = await (method === "get" ? request : request.send({}));
      expect(response.status).toBe(401);
      expect(response.body.message).toBe("Token not found!");
    }
  }), 240_000);

test("TC_AIG_12 rejects an invalid generation execution mode", () => withProject("aig12", files,
  async ({ client, project, snapshot }) => {
    let response;
    try {
      response = await client.post("/projects/" + project.id + "/ai-tests").send({
        snapshotId: snapshot.id, mode: "SKELETON", executionMode: "invalid",
      });
      expect(response.status).toBe(400);
      expect(response.body.message).toBe("Invalid executionMode");
    } finally {
      const jobId = response?.body.data?.job?.id ?? response?.body.jobId;
      if (jobId) await client.post("/job/" + jobId + "/cancel");
    }
  }), 240_000);

test("TC_AIG_13 reads exactly the stored generated source", () => withProject("aig13", files,
  async (fixture) => {
    const member = await addProjectMember(fixture.project, "VIEWER", "aig13-viewer");
    const { id } = await seedTest(fixture);
    const response = await projectApi(member).get(testsPath(fixture.project) + "/" + id);
    expect(response.status).toBe(200);
    expect(response.body.data.content).toBe(content);
  }), 240_000);

test("TC_AIG_14 requires both result fields", () => withProject("aig14", files,
  async (fixture) => {
    const { id } = await seedTest(fixture);
    for (const body of [{ status: "PASS" }, { aiTestId: id }]) {
      const response = await fixture.client.post(resultsPath).send({ ...body, snapshotId: fixture.snapshot.id });
      expect(response.status).toBe(400);
      expect(response.body.error).toBe("aiTestId and status are required");
    }
  }), 240_000);

test("TC_AIG_15 denies a viewer permission to write results", () => withProject("aig15", files,
  async (fixture) => {
    const viewer = await addProjectMember(fixture.project, "VIEWER", "aig15-viewer");
    const { id } = await seedTest(fixture);
    const response = await projectApi(viewer).post(resultsPath).send({
      aiTestId: id, status: "PASS", snapshotId: fixture.snapshot.id,
    });
    expect(response.status).toBe(403);
    expect(response.body.error).toBe("Your role does not allow this action");
  }), 240_000);

test("TC_AIG_16 updates an existing result in place for an editor", () => withProject("aig16", files,
  async (fixture) => {
    const editor = await addProjectMember(fixture.project, "EDITOR", "aig16-editor");
    const { id } = await seedTest(fixture);
    const db = await getDb();
    const resultId = "result-1-" + randomUUID();
    await db.aiTestResult.create({ data: { id: resultId, aiTestId: id, status: "FAIL" } });
    const response = await projectApi(editor).post(resultsPath).send({
      aiTestId: id, status: "PASS", duration: 90, snapshotId: fixture.snapshot.id,
    });
    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({ id: resultId, status: "PASS" });
  }), 240_000);
