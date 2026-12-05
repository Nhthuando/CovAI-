import { open } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, jest, test, expect } from "@jest/globals";
import { expect as pollExpect } from "@playwright/test";
import { bufferResponse, smallTarGz, zipFiles } from "../../helpers/archive.mjs";
import { disconnectDb, getDb } from "../../helpers/db.mjs";
import { createTestUser } from "../../helpers/fixtures.mjs";
import { addProjectMember, projectApi, uploadArchive, validateArchive } from "../../helpers/project.mjs";
import { withFiles } from "../jest/temp-fixtures.mjs";
import { withProject } from "../project-fixtures.mjs";

afterAll(disconnectDb);

const files = {
  "package.json": '{"name":"s2-parse","version":"1.0.0"}',
  "src/parse.js": "function parse(x) { return x; }",
};

test("TC_CD_12 recognizes a JavaScript ZIP archive", async () => {
  const user = await createTestUser("cd12");
  const response = await validateArchive(user, zipFiles(files), "sample.zip");
  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({ isSupported: true, primaryLanguage: "JavaScript" });
});

test("TC_CD_13 rejects malformed or unsupported archive uploads", async () => {
  const user = await createTestUser("cd13");
  const validate = () => projectApi(user).post("/projects/validate-archive");
  const zip = zipFiles(files);
  const cases = [
    [() => validate().field("fixture", "missing"), "No file uploaded"],
    [() => validate().attach("archive", zip, "sample.zip")],
    [() => validate().attach("file", zip, "sample.zip").attach("file", zip, "second.zip")],
    [() => validateArchive(user, smallTarGz(), "sample.tar.gz"), "Only .zip and .rar files are accepted!"],
    [() => validateArchive(user, zipFiles({ "README.md": "Sample" }), "sample.zip"),
      "Unsupported project. No valid JavaScript/TypeScript source code or package.json found."],
  ];
  const results = [];
  for (const [request, message] of cases) {
    const result = await request();
    results.push(message ? [result.status, result.body.message] : [result.status]);
  }
  await withFiles({}, async (root) => {
    const filename = join(root, "sample.zip");
    const file = await open(filename, "w");
    try {
      await file.truncate(209_715_201);
    } finally {
      await file.close();
    }
    const result = await validate().attach("file", filename);
    results.push([result.status]);
  });
  expect(results).toEqual([...cases.map(([, message]) => message ? [400, message] : [400]), [400]]);
}, 300_000);

test("TC_CD_14 streams a completed ingestion job as SSE", () => withProject("cd14", null, async ({ user, project, client }) => {
  const upload = await uploadArchive(user, project.id, zipFiles(files), "sample.zip");
  expect(upload.status).toBe(201);
  const jobId = upload.body.job.id;
  await pollExpect.poll(async () => {
    const result = await client.get(`/job/${jobId}`).query({ summary: "true" });
    return result.body.job?.status;
  }, { timeout: 180_000 }).toBe("SUCCESS");
  const viewer = await addProjectMember(project, "VIEWER", "cd14-viewer");
  const response = await bufferResponse(projectApi(viewer).get(`/job/${jobId}/stream`)).timeout({ deadline: 15_000 });
  expect(response.status).toBe(200);
  expect(response.headers["content-type"]).toMatch(/^text\/event-stream(?:;|$)/);
  const events = response.body.toString("utf8").split(/\r?\n/)
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)));
  expect(events).toContainEqual(expect.objectContaining({ status: "SUCCESS", progress: 100 }));
}), 300_000);

test("TC_CD_15 pauses, resumes, and cancels jobs in the stated states", () => withProject("cd15", files, async ({ user, project, snapshot, client }) => {
  const db = await getDb();
  const jobs = [];
  try {
    for (const [status, action, expected] of [
      ["QUEUED", "pause", "PAUSED"], ["PAUSED", "resume", "QUEUED"], ["QUEUED", "cancel", "CANCELED"],
    ]) {
      const job = await db.job.create({ data: {
        projectId: project.id, snapshotId: snapshot.id, userId: user.userId, type: "BUILD_CFG", status,
      } });
      jobs.push(job.id);
      const response = await client.post(`/job/${job.id}/${action}`);
      expect(response.status).toBe(200);
      expect(response.body.job.status).toBe(expected);
    }
  } finally {
    await Promise.allSettled(jobs.map((id) => client.post(`/job/${id}/cancel`)));
  }
}), 300_000);

test("TC_CD_16 returns dashboard pillars for an analyzed snapshot", () => withProject("cd16", files, async ({ project, snapshot, client }) => {
  const run = await client.post(`/pipeline/${project.id}/run-analysis`).send({ snapshotId: snapshot.id });
  expect(run.status).toBe(202);
  await pollExpect.poll(async () => {
    const result = await client.get(`/job/${run.body.jobId}`).query({ summary: "true" });
    return result.body.job?.status;
  }, { timeout: 180_000 }).toBe("SUCCESS");
  const viewer = await addProjectMember(project, "VIEWER", "cd16-viewer");
  const response = await projectApi(viewer).get(`/coverage/${snapshot.id}/unified-dashboard`);
  expect(response.status).toBe(200);
  expect(response.body.data.pillars).toEqual(expect.any(Object));
}), 300_000);

test("TC_CD_18 persists Vitest as the selected testing framework", () => withProject("cd18", files, async ({ project, snapshot, client }) => {
  const endpoint = `/projects/${project.id}/test-framework`;
  const selection = await client.put(`${endpoint}-selection`).send({ snapshotId: snapshot.id, framework: "vitest" });
  expect(selection.status).toBe(200);
  const response = await client.get(`${endpoint}-recommendation`).query({ snapshotId: snapshot.id });
  expect(response.status).toBe(200);
  expect(response.body.data.selectedTestingFramework).toBe("vitest");
}));

test("TC_CD_19 prevents a viewer from selecting a framework", () => withProject("cd19", files, async ({ project, snapshot }) => {
  const viewer = await addProjectMember(project, "VIEWER", "cd19-viewer");
  const response = await projectApi(viewer).put(`/projects/${project.id}/test-framework-selection`).send({
    snapshotId: snapshot.id, framework: "jest",
  });
  expect(response.status).toBe(403);
  expect(response.body.message).toBe("Your role does not allow this action");
}));
