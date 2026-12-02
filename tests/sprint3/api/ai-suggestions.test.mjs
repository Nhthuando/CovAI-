import { afterAll, expect, test } from "@jest/globals";
import { randomBytes, randomUUID } from "node:crypto";
import { disconnectDb, getDb } from "../../helpers/db.mjs";
import { createTestUser } from "../../helpers/fixtures.mjs";
import { withProject } from "../../helpers/project-fixtures.mjs";
import { addProjectMember, projectApi } from "../../helpers/project.mjs";

const suggestionsPath = "/ai-suggestions";
const authPath = "src/auth.js";
const files = {
  "package.json": '{"name":"qa-suggestions","version":"1.0.0"}',
  [authPath]: "export function loginUser() { return true; }",
};
// If a worker starts before cancellation, the context size check fails before provider dispatch.
const oversizedComment = "/*" + '"'.repeat(450_000) + randomBytes(37_500).toString("base64") + "*/";
const admissionFiles = {
  ...files,
  ...Object.fromEntries(Array.from({ length: 23 }, (_, i) => ["src/context-" + i + ".js", oversizedComment])),
};
afterAll(disconnectDb);

async function seedSuggestions({ project, snapshot }, rows) {
  const db = await getDb();
  const records = rows.map((row) => ({
    projectId: project.id, snapshotId: snapshot.id, filePath: authPath, functionName: "loginUser",
    message: "Add a test", priority: "MEDIUM", ...row, id: row.id + "-" + randomUUID(),
  }));
  await db.aiSuggestion.createMany({ data: records });
  return records;
}

async function cancelSuggestionJobs({ client, project, snapshot }, response) {
  const jobId = response?.body.data?.job?.id ?? response?.body.data?.jobId ?? response?.body.jobId;
  if (jobId) {
    await client.post("/job/" + jobId + "/cancel");
    return;
  }
  const db = await getDb();
  const jobs = await db.job.findMany({
    where: { projectId: project.id, snapshotId: snapshot.id, type: "AI_SUGGEST", status: { in: ["QUEUED", "RUNNING"] } },
    select: { id: true },
  });
  for (const { id } of jobs) await client.post("/job/" + id + "/cancel");
}

test("TC_AIP_01 filters suggestions by both source file and function", () => withProject("aip01", files,
  async (fixture) => {
    const reader = await addProjectMember(fixture.project, "VIEWER", "aip01-viewer");
    const [matching] = await seedSuggestions(fixture, [
      { id: "s1" }, { id: "s2", functionName: "logoutUser" }, { id: "s3", filePath: "src/admin.js" },
    ]);
    const response = await projectApi(reader).get(suggestionsPath).query({
      projectId: fixture.project.id, filePath: authPath, functionName: "loginUser",
    });
    expect(response.status).toBe(200);
    expect(response.body.data.suggestions.map(({ id }) => id)).toEqual([matching.id]);
  }), 240_000);

test("TC_AIP_02 requires a project or snapshot query parameter", async () => {
  const user = await createTestUser("aip02");
  const response = await projectApi(user).get(suggestionsPath);
  expect(response.status).toBe(400);
  expect(response.body.message).toBe("projectId or snapshotId is required");
});

test("TC_AIP_03 admits an owner's suggestion refresh", () => withProject("aip03", admissionFiles,
  async (fixture) => {
    let response;
    try {
      response = await fixture.client.post(suggestionsPath + "/refresh/" + fixture.project.id).send({});
      expect(response.status).toBe(200);
      expect(response.body.message).toBe("Suggestions refresh queued");
    } finally {
      await cancelSuggestionJobs(fixture, response);
    }
  }), 240_000);

test("TC_AIP_04 rejects project suggestions without a snapshot ID", () => withProject("aip04", null,
  async ({ client, project }) => {
    const response = await client.post("/projects/" + project.id + "/ai-suggest").send({});
    expect(response.status).toBe(400);
    expect(response.body.message).toBe("snapshotId is required and must be a string");
  }), 240_000);

test("TC_AIP_14 rejects an invalid single-file suggestion validation mode", () => withProject("aip14", files,
  async (fixture) => {
    let response;
    try {
      response = await fixture.client.post("/coverage/" + fixture.snapshot.id + "/suggest-testcase")
        .send({ filePath: authPath, validationMode: "turbo" });
      expect(response.status).toBe(400);
      expect(response.body.message).toBe("Invalid suggestion validation mode.");
    } finally {
      if (response?.status === 202) await cancelSuggestionJobs(fixture, response);
    }
  }), 240_000);

test("TC_AIP_15 rejects every invalid batch file list or validation mode", () => withProject("aip15", files,
  async (fixture) => {
    for (const body of [
      { filePaths: authPath }, { filePaths: [" "] }, { filePaths: [123] },
      { filePaths: Array(2001).fill(authPath) }, { filePaths: [], validationMode: "turbo" },
    ]) {
      let response;
      try {
        response = await fixture.client.post("/coverage/" + fixture.snapshot.id + "/suggest-testcase-all").send(body);
        expect(response.status).toBe(400);
        expect(response.body.message).toBe("Invalid suggestion file list or validation mode.");
      } finally {
        if (response?.status === 202) await cancelSuggestionJobs(fixture, response);
      }
    }
  }), 240_000);

test("TC_AIP_17 gives the same response for missing and private projects", () => withProject("aip17", files,
  async (fixture) => {
    await seedSuggestions(fixture, [{ id: "private-suggestion" }]);
    const outsider = await createTestUser("aip17-outsider");
    for (const projectId of ["project-missing-" + randomUUID(), fixture.project.id]) {
      const response = await projectApi(outsider).get(suggestionsPath).query({ projectId });
      expect(response.status).toBe(404);
      expect(response.body.message).toBe("Project not found");
    }
  }), 240_000);

test("TC_AIP_18 denies a viewer access to all three suggestion writes", () => withProject("aip18", admissionFiles,
  async (fixture) => {
    const { project, snapshot } = fixture;
    const viewer = await addProjectMember(project, "VIEWER", "aip18-viewer");
    const client = projectApi(viewer);
    for (const [path, body] of [
      [suggestionsPath + "/refresh/" + project.id, {}],
      ["/projects/" + project.id + "/ai-suggest", { snapshotId: snapshot.id }],
      ["/coverage/" + snapshot.id + "/suggest-testcase", { filePath: authPath }],
    ]) {
      let response;
      try {
        response = await client.post(path).send(body);
        expect(response.status).toBe(403);
        expect(response.body.code).toBe("CAPABILITY_DENIED");
      } finally {
        if (response && response.status < 300) await cancelSuggestionJobs(fixture, response);
      }
    }
  }), 240_000);

test("TC_AIP_19 returns the admitted project AI suggestion job type", () => withProject("aip19", admissionFiles,
  async (fixture) => {
    let response;
    try {
      response = await fixture.client.post("/projects/" + fixture.project.id + "/ai-suggest")
        .set("X-Covai-AI-Model", "gemini-2.5-flash")
        .send({ snapshotId: fixture.snapshot.id });
      expect(response.status).toBe(202);
      expect(response.body.data.job.type).toBe("AI_SUGGEST");
    } finally {
      await cancelSuggestionJobs(fixture, response);
    }
  }), 240_000);

test("TC_AIP_20 orders suggestions by newest first despite priority", () => withProject("aip20", files,
  async (fixture) => {
    const reader = await addProjectMember(fixture.project, "VIEWER", "aip20-viewer");
    const [older, newer] = await seedSuggestions(fixture, [
      { id: "s_old", priority: "HIGH", createdAt: new Date("2026-01-01T00:00:00Z") },
      { id: "s_new", priority: "LOW", createdAt: new Date("2026-01-02T00:00:00Z") },
    ]);
    const response = await projectApi(reader).get(suggestionsPath).query({ projectId: fixture.project.id });
    expect(response.body.data.suggestions.map(({ id }) => id)).toEqual([newer.id, older.id]);
  }), 240_000);
