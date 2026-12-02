import { afterAll, jest, test, expect } from "@jest/globals";
import { expect as pollExpect } from "@playwright/test";
import { zipFiles } from "../../helpers/archive.mjs";
import { disconnectDb, getDb } from "../../helpers/db.mjs";
import { createTestUser } from "../../helpers/fixtures.mjs";
import { addProjectMember, projectApi, uploadArchive } from "../../helpers/project.mjs";
import { withProject } from "../project-fixtures.mjs";

afterAll(disconnectDb);

const archiveName = "health-supertest.zip";
const app = [
  'const app = require("express")();',
  'app.get("/api/health", (_req, res) => res.sendStatus(200));',
  "module.exports = app;",
].join("\n");
const healthTest = [
  'const request = require("supertest");',
  'const app = require("../../app");',
  'test("health", () => request(app).get("/api/health").expect(200));',
].join("\n");

function healthFiles({ withTest = false, devDependencies, withLock = false } = {}) {
  const manifest = {
    name: "health-supertest", version: "1.0.0",
    dependencies: { express: "4.21.2" }, devDependencies,
  };
  const files = { "app.js": app, "package.json": JSON.stringify(manifest) };
  if (withTest) files["tests/integration/health.api.test.js"] = healthTest;
  if (withLock) {
    files["package-lock.json"] = JSON.stringify({
      name: manifest.name, version: manifest.version, lockfileVersion: 3,
      requires: true, packages: { "": manifest },
    });
  }
  return files;
}

const archive = () => zipFiles(healthFiles({
  withTest: true, devDependencies: { jest: "29.7.0", supertest: "7.0.0" }, withLock: true,
}));

async function waitForJob(client, jobId) {
  let job;
  await pollExpect.poll(async () => {
    const response = await client.get(`/job/${jobId}`).query({ summary: "true" });
    job = response.body.job;
    return response.status === 200 && ["SUCCESS", "FAILED", "CANCELED"].includes(job?.status);
  }, { timeout: 180_000 }).toBe(true);
  return job;
}

async function uploadReady(user, client, project, bytes) {
  const result = await uploadArchive(user, project.id, bytes, archiveName);
  expect(result.status).toBe(201);
  expect((await waitForJob(client, result.body.job.id)).status).toBe("SUCCESS");
  return result.body.snapshot;
}

async function runAnalysis(client, project, snapshot) {
  const result = await client.post(`/pipeline/${project.id}/run-analysis`).send({ snapshotId: snapshot.id });
  expect(result.status).toBe(202);
  const job = await waitForJob(client, result.body.jobId);
  const detail = await client.get(`/job/${result.body.jobId}`);
  expect(detail.status).toBe(200);
  return { ...job, result: detail.body.job.result };
}

const detect = (client, snapshot) => client.get(`/coverage/${snapshot.id}/integration/detection`);

test("TC_INT_PIPE_01 reports the uploaded snapshot in the analysis result", () => withProject("pipe01", healthFiles(), async ({ client, project, snapshot }) => {
  const job = await runAnalysis(client, project, snapshot);
  expect(job.result).toHaveProperty("snapshotId", snapshot.id);
}), 300_000);

test("TC_INT_PIPE_02 detects a project without integration tests or dependencies", () => withProject("pipe02", healthFiles(), async ({ client, snapshot }) => {
  const result = await detect(client, snapshot);
  expect(result.status).toBe(200);
  expect(result.body.data.permutation).toBe("ZERO_TESTS_NO_DEPS");
}));

test("TC_INT_PIPE_03 recommends installing Supertest and Jest", () => withProject("pipe03", healthFiles({ withTest: true }), async ({ client, snapshot }) => {
  const result = await detect(client, snapshot);
  expect(result.status).toBe(200);
  expect(result.body.data.permutationDetails.installCommand).toBe("npm install --save-dev supertest jest");
}));

test("TC_INT_PIPE_04 reports full Express line coverage after the integration pipeline", () => withProject(
  "pipe04", null, async ({ user, client, project }) => {
    const snapshot = await uploadReady(user, client, project, archive());
    await runAnalysis(client, project, snapshot);
    expect((await detect(client, snapshot)).status).toBe(200);
    const run = await client.post(`/coverage/${snapshot.id}/integration/run`).send({});
    expect(run.status).toBe(202);
    await waitForJob(client, run.body.jobId);
    const summary = await client.get(`/coverage/${snapshot.id}/summary`).query({ type: "integration" });
    expect(summary.status).toBe(200);
    expect(summary.body.data.coverage.lines).toBe(100);
  }, "Sprint 2 Health",
), 300_000);

test("TC_INT_PIPE_08 rejects the same ZIP bytes as a duplicate snapshot", () => withProject("pipe08", null, async ({ user, client, project }) => {
  const bytes = archive();
  await uploadReady(user, client, project, bytes);
  const duplicate = await uploadArchive(user, project.id, bytes, archiveName);
  expect(duplicate.status).toBe(409);
  expect(duplicate.body.message).toBe("Duplicate snapshot already exists");
}), 300_000);

test("TC_INT_PIPE_09 denies viewer upload, analysis, and integration execution", () => withProject("pipe09", null, async ({ user, client, project }) => {
  const bytes = archive();
  const snapshot = await uploadReady(user, client, project, bytes);
  const viewer = await addProjectMember(project, "VIEWER", "pipe09-viewer");
  const viewerClient = projectApi(viewer);
  for (const request of [
    () => uploadArchive(viewer, project.id, bytes, archiveName),
    () => viewerClient.post(`/pipeline/${project.id}/run-analysis`).send({ snapshotId: snapshot.id }),
    () => viewerClient.post(`/coverage/${snapshot.id}/integration/run`).send({}),
  ]) {
    const result = await request();
    expect(result.status).toBe(403);
    expect(result.body.code).toBe("CAPABILITY_DENIED");
  }
}), 300_000);

test("TC_INT_PIPE_10 returns the missing job message", async () => {
  const user = await createTestUser("pipe10");
  const result = await projectApi(user).get("/job/job-missing-001");
  expect(result.status).toBe(404);
  expect(result.body.message).toBe("Job does not exist!");
});

test("TC_INT_PIPE_11 returns the missing snapshot message", async () => {
  const user = await createTestUser("pipe11");
  const result = await projectApi(user).get("/coverage/snapshot-missing-001/summary").query({ type: "integration" });
  expect(result.status).toBe(404);
  expect(result.body.message).toBe("Snapshot not found");
});

test("TC_INT_PIPE_12 refuses integration runs before extraction", () => withProject("pipe12", null, async ({ client, project }) => {
  const db = await getDb();
  const snapshot = await db.projectSnapshot.create({ data: {
    projectId: project.id, rootDir: null, source: "ZIP", storagePath: `projects/${project.id}/fixture.zip`,
  } });
  const result = await client.post(`/coverage/${snapshot.id}/integration/run`).send({});
  expect(result.status).toBe(409);
  expect(result.body.message).toBe("Snapshot is not ready to run tests.");
}));

test("TC_INT_PIPE_13 reports a failed latest Supertest coverage run", () => withProject("pipe13", healthFiles(), async ({ user, client, project, snapshot }) => {
  const db = await getDb();
  await db.job.create({ data: {
    projectId: project.id, snapshotId: snapshot.id, userId: user.userId,
    type: "SUPERTEST_COVERAGE", status: "FAILED", errorMessage: "Test suite failed to run", finishedAt: new Date(),
  } });
  const result = await client.get(`/coverage/${snapshot.id}/summary`).query({ type: "integration" });
  expect(result.status).toBe(200);
  expect(result.body.data.latestRunStatus).toBe("failed");
}));

test("TC_INT_PIPE_14 detects declared integration dependencies without tests", () => withProject("pipe14", healthFiles({
  devDependencies: { supertest: "7.0.0" },
}), async ({ client, snapshot }) => {
  const result = await detect(client, snapshot);
  expect(result.status).toBe(200);
  expect(result.body.data.permutation).toBe("HAS_DEPS_NO_TESTS");
}));
