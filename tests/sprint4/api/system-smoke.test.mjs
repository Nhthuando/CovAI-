import { afterAll, beforeAll, expect, test } from "@jest/globals";
import { expect as pollExpect } from "@playwright/test";
import { api } from "../../helpers/api.mjs";
import { disconnectDb, getDb } from "../../helpers/db.mjs";
import { createTestUser } from "../../helpers/fixtures.mjs";
import { projectApi, uploadArchive } from "../../helpers/project.mjs";
import { jestFiles, projectFixture, sourcePath } from "../fixtures.mjs";

const alpha = projectFixture("s4-smoke-alpha");
const beta = projectFixture("s4-smoke-beta");
const empty = projectFixture("s4-smoke-empty");
const betaPath = "src/mathUtil.js";
let outsider;

beforeAll(async () => {
  await alpha.start({ files: jestFiles, name: "sitqa_alpha", filename: "sitqa_alpha.zip" });
  await beta.start({ user: alpha.user, files: { [betaPath]: "module.exports = (n) => n * 2;" }, name: "Beta" });
  await empty.start({ user: alpha.user });
  outsider = await createTestUser("s4-smoke-outsider");
}, 510_000);

afterAll(async () => {
  try {
    await empty.dispose();
    await beta.dispose();
    await alpha.dispose();
  } finally {
    await disconnectDb();
  }
}, 400_000);

const projectPath = (suffix) => "/projects/" + alpha.project.id + suffix;
const coveragePath = (snapshot, suffix) => "/coverage/" + snapshot.id + suffix;

async function waitForTerminal(jobId) {
  if (!jobId) return;
  await pollExpect.poll(async () => {
    const { body } = await alpha.client.get("/job/" + jobId).query({ summary: "true" });
    return body.job?.status;
  }, { timeout: 180_000 }).toMatch(/^(SUCCESS|FAILED|CANCELED)$/);
}

test("TC_SIT_01 API health reports a reachable database", async () => {
  const response = await api().get("/health");
  expect([response.status, response.body]).toEqual([200, { success: true }]);
});

test("TC_SIT_05 exposes the imported calculator source in the project tree", async () => {
  const response = await alpha.client.get(projectPath("/tree"));
  function paths(nodes, prefix = "") {
    return nodes.flatMap((node) => {
      const path = node.path ?? prefix + node.name;
      return [path, ...paths(node.children ?? [], path + "/")];
    });
  }
  expect(paths(response.body.data)).toContain(sourcePath);
}, 240_000);

test("TC_SIT_06 admits analysis for the selected snapshot", async () => {
  const response = await alpha.client.post(projectPath("/run-analysis"))
    .send({ snapshotId: alpha.snapshot.id, mode: "FULL" });
  try {
    expect(response.status).toBe(201);
    expect(response.body.data?.job?.snapshotId).toBe(alpha.snapshot.id);
  } finally {
    await waitForTerminal(response.body.data?.job?.id);
  }
}, 240_000);

test("TC_SIT_07 parses the submitted line coverage for the calculator", async () => {
  const response = await alpha.client.post(projectPath("/coverage/parse")).send({
    snapshotId: alpha.snapshot.id, coverageReport: { files: [{ filePath: sourcePath, lines: { pct: 50 } }] },
  });
  expect(response.body.data?.files.find(({ filePath }) => filePath === sourcePath)).toHaveProperty("linesPct", 50);
});

test("TC_SIT_08 admits a BUILD_CFG job for the ingested snapshot", async () => {
  const response = await alpha.client.post(projectPath("/cfg/build")).send({ snapshotId: alpha.snapshot.id });
  try {
    expect(response.status).toBe(201);
    expect(response.body.data?.job?.type).toBe("BUILD_CFG");
  } finally {
    await waitForTerminal(response.body.data?.job?.id);
  }
}, 240_000);

test("TC_SIT_09 requires a filePath query parameter for file coverage", async () => {
  const response = await alpha.client.get(coveragePath(alpha.snapshot, "/file-coverage"));
  expect([response.status, response.body.message]).toEqual([400, "filePath query parameter is required."]);
});

test("TC_SIT_11 scopes coverage file results to the requested snapshot", async () => {
  const db = await getDb();
  for (const [snapshotId, filePath] of [[alpha.snapshot.id, sourcePath], [beta.snapshot.id, betaPath]]) {
    const where = { snapshotId, filePath };
    const percentages = { linesPct: 50, branchesPct: 50, funcsPct: 50, stmtsPct: 50 };
    await db.coverageFile.deleteMany({ where: { snapshotId } });
    await db.coverageFile.create({ data: { ...where, ...percentages } });
  }
  await alpha.client.get(coveragePath(alpha.snapshot, "/files"));
  const response = await beta.client.get(coveragePath(beta.snapshot, "/files"));
  expect(response.body.data?.files.map(({ filePath }) => filePath)).toEqual([betaPath]);
});

test("TC_SIT_12 protected smoke endpoints reject unauthenticated requests", async () => {
  const requests = [
    api().post("/projects"), api().post(projectPath("/upload-zip")),
    api().get(coveragePath(alpha.snapshot, "/summary")), api().get("/webhook/config/" + alpha.project.id),
    api().get("/git/github/pulls").query({ projectId: alpha.project.id }),
  ];
  const responses = await Promise.all(requests);
  expect(responses.map(({ status, body }) => [status, body.message]))
    .toEqual(requests.map(() => [401, "Token not found!"]));
});

test("TC_SIT_13 hides the Alpha file tree from a nonmember", async () => {
  const response = await projectApi(outsider).get(projectPath("/tree"));
  expect([response.status, response.body.message]).toEqual([404, "Project not found"]);
});

test("TC_SIT_14 rejects a corrupt ZIP upload", async () => {
  const response = await uploadArchive(empty.user, empty.project.id, Buffer.from("not a zip"), "corrupt.zip");
  expect(response.status).toBe(400);
}, 240_000);

test("TC_SIT_15 returns 404 for coverage of a nonexistent snapshot", async () => {
  const snapshot = { id: "00000000-0000-4000-8000-000000000999" };
  const response = await alpha.client.get(coveragePath(snapshot, "/summary"));
  expect([response.status, response.body.message]).toEqual([404, "Snapshot not found"]);
});

test("TC_SIT_17 coverage execution returns a job ID", async () => {
  const response = await alpha.client.post(coveragePath(alpha.snapshot, "/run")).send({});
  try {
    expect(response.status).toBe(200);
    expect(response.body.jobId).toEqual(expect.any(String));
    expect(response.body.jobId).not.toBe("");
  } finally {
    await waitForTerminal(response.body.jobId);
  }
}, 240_000);
