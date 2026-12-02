import { randomInt } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "@jest/globals";
import { expect as pollExpect } from "@playwright/test";
import { zipFiles } from "../../helpers/archive.mjs";
import { createTestUser } from "../../helpers/fixtures.mjs";
import { disconnectDb } from "../../helpers/db.mjs";
import { addProjectMember, projectApi, uploadArchive } from "../../helpers/project.mjs";
import { cleanupProject } from "../../helpers/project-fixtures.mjs";

const files = {
  "package.json": '{"name":"dvt-smoke","version":"1.0.0","scripts":{"test":"jest"},"devDependencies":{"jest":"^29.7.0"}}',
  "src/sum.js": "module.exports=(a,b)=>a+b",
  "src/sum.test.js": "test('adds',()=>expect(require('./sum')(2,3)).toBe(5))",
};
const pollOptions = { intervals: [2000], timeout: 180_000 };
const terminalStatuses = ["SUCCESS", "FAILED", "CANCELED"];
let user;
let client;
let created;
let project;
let upload;
let path;

beforeAll(async () => {
  user = await createTestUser("s7-dvt");
  client = projectApi(user);
  created = await client.post("/projects").send({ name: `dvt_smoke_s7_${randomInt(100000, 999999999)}` });
  project = created.body.data;
  if (project?.id) {
    path = `/projects/${project.id}`;
    upload = await uploadArchive(user, project.id, zipFiles(files), "dvt_smoke_sample.zip");
  }
}, 240_000);

afterAll(async () => {
  try {
    if (project?.id) await cleanupProject(user, project.id);
  } finally {
    await disconnectDb();
  }
}, 240_000);

async function job(jobId) {
  const response = await client.get(`/job/${jobId}`).query({ summary: 1 });
  expect(response.status).toBe(200);
  return response.body.job;
}

test("TC_DVT_13 creates a smoke project", () => {
  expect(created.status).toBe(201);
  expect(project?.id).toEqual(expect.stringMatching(/\S/));
});

test("TC_DVT_14 completes archive ingestion", async () => {
  expect(upload?.status).toBe(201);
  expect(upload.body.snapshot.id).toEqual(expect.stringMatching(/\S/));
  expect(upload.body.job.id).toEqual(expect.stringMatching(/\S/));
  await pollExpect.poll(async () => (await job(upload.body.job.id)).status, pollOptions).toBe("SUCCESS");
}, 240_000);

function containsSumFile(nodes) {
  return nodes.some((node) => (node.id === "src/sum.js" && node.type === "file")
    || containsSumFile(node.children ?? []));
}

test("TC_DVT_15 returns the archived source file in the tree", async () => {
  const response = await client.get(`${path}/tree`).query({ snapshotId: upload.body.snapshot.id });
  expect(response.status).toBe(200);
  expect(containsSumFile(response.body.data)).toBe(true);
});

test("TC_DVT_18 reads the project suggestions without generating them", async () => {
  const response = await client.get("/ai-suggestions").query({ projectId: project.id });
  expect(response.status).toBe(200);
  expect(response.body.success).toBe(true);
  expect(Array.isArray(response.body.data?.suggestions)).toBe(true);
});

test("TC_DVT_19 rejects all four invalid event cursors and limits", async () => {
  for (const query of [{ limit: 0 }, { limit: 101 }, { limit: 99999 }, { after: -1 }]) {
    const response = await client.get(`${path}/events`).query(query);
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      code: "INVALID_EVENT_CURSOR", message: "Invalid event cursor or limit",
    });
  }
});

test("TC_DVT_21 denies project deletion by a viewer", async () => {
  const viewer = await addProjectMember(project, "VIEWER", "s7-dvt-viewer");
  const response = await projectApi(viewer).delete(path);
  expect(response.status).toBe(403);
  expect(response.body).toMatchObject({
    code: "CAPABILITY_DENIED", message: "Your role does not allow this action",
  });
});

test("TC_DVT_23 records when the worker starts static architecture analysis", async () => {
  const response = await client.post(`/pipeline/${project.id}/run-analysis`)
    .send({ snapshotId: upload.body.snapshot.id });
  expect(response.status).toBe(202);
  const { jobId } = response.body;
  expect(jobId).toEqual(expect.stringMatching(/\S/));
  let result;
  await pollExpect.poll(async () => {
    result = await job(jobId);
    return terminalStatuses.includes(result.status);
  }, pollOptions).toBe(true);
  expect(result.startedAt).toEqual(expect.stringMatching(/\S/));
}, 240_000);

test("TC_DVT_16 returns 404 for the deleted project", async () => {
  expect((await client.delete(path)).status).toBe(200);
  const response = await client.get(path);
  expect(response.status).toBe(404);
  expect(response.body).toMatchObject({ code: "PROJECT_NOT_FOUND", message: "Project not found" });
});
