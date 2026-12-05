import { afterAll, beforeAll, expect, jest, test } from "@jest/globals";
import { expect as pollExpect } from "@playwright/test";
import { join } from "node:path";
import request from "supertest";
import { api, authHeader } from "../../helpers/api.mjs";
import { zipFiles } from "../../helpers/archive.mjs";
import { disconnectDb, getDb, readServerEnv } from "../../helpers/db.mjs";
import { createTestProject, createTestUser } from "../../helpers/fixtures.mjs";
import { addProjectMember, projectApi, uploadArchive } from "../../helpers/project.mjs";
import { cleanupProject } from "../../helpers/project-fixtures.mjs";
import { withWorkspace } from "../../helpers/sprint3-jest.mjs";

const files = {
  "package.json": '{"name":"qa-architecture","version":"1.0.0","type":"module"}',
  "src/a.js": "import { b } from './b.js'; export function a() { return b; }",
  "src/b.js": "export const b = 1;",
  "src/answer.js": "function answer() { return 42; }",
};

let owner, viewerUser, viewer, project, snapshot, client, path, hygienePath, db, isolatedApi;

beforeAll(async () => {
  owner = await createTestUser("s6-architecture-api");
  project = await createTestProject(owner, "s6-architecture-api");
  client = projectApi(owner);
  const upload = await uploadArchive(owner, project.id, zipFiles(files));
  expect(upload.status).toBe(201);
  snapshot = upload.body.snapshot;
  await waitForJob(upload.body.job.id);
  viewerUser = await addProjectMember(project, "VIEWER", "s6-architecture-viewer");
  viewer = projectApi(viewerUser);
  path = `/projects/${project.id}`;
  hygienePath = `/code-hygiene/snapshot/${snapshot.id}`;
  db = await getDb();
}, 240_000);

afterAll(async () => {
  try {
    if (project) await cleanupProject(owner, project.id);
  } finally {
    await disconnectDb();
  }
}, 240_000);

function expectId(id) {
  expect(id).toEqual(expect.any(String));
  expect(id).not.toBe("");
}

function waitForJob(id) {
  return pollExpect.poll(async () => {
    const response = await client.get(`/job/${id}`).query({ summary: "true" });
    return response.body.job?.status;
  }, { timeout: 180_000 }).toBe("SUCCESS");
}

function createSnapshot(projectId, suffix, rootDir) {
  return db.projectSnapshot.create({ data: {
    projectId, source: "ZIP", storagePath: `qa-auto/${projectId}/${suffix}`, rootDir,
  } });
}

async function aiSafeApi() {
  if (isolatedApi) return isolatedApi;
  // Use the production router with inert Gemini and queue boundaries.
  jest.unstable_mockModule("@google/generative-ai", () => ({
    GoogleGenerativeAI: jest.fn(() => { throw new Error("Unexpected Gemini request"); }),
  }));
  jest.unstable_mockModule("../../../server/src/services/queue.service.js", () => ({
    addJobToQueue: jest.fn().mockResolvedValue(undefined),
    getQueueRuntimeTelemetry: jest.fn(),
  }));
  process.env.JWT_SECRET ||= readServerEnv().JWT_SECRET;
  const [{ default: express }, { default: projectRouter }] = await Promise.all([
    import("express"),
    import("../../../server/src/routes/project.route.js"),
  ]);
  const app = express();
  app.use(express.json());
  app.use("/api/projects", projectRouter);
  isolatedApi = request(app);
  return isolatedApi;
}

function canDispatchAi(endpoint) {
  return /\/(?:architecture\/ai-summary|quality-analysis)$/.test(endpoint);
}

function hygieneJob(projectId, snapshotId, day, status = "SUCCESS", issuesTruncated = false) {
  return {
    projectId, snapshotId, type: "CODE_HYGIENE", status,
    createdAt: new Date(Date.UTC(2026, 0, day)),
    resultJson: JSON.stringify({ summary: { totalIssues: 0 }, issues: [], issuesTruncated }),
  };
}

test("TC_ARC_15 returns the stored dependency edge to a viewer", async () => {
  const stored = await createSnapshot(project.id, "stored-architecture");
  try {
    await db.projectStructureAnalysis.create({ data: {
      snapshotId: stored.id, schemaVersion: 1,
      resultJson: JSON.stringify({
        summary: {},
        graph: {
          nodes: ["src/a.js", "src/b.js"].map((relativePath) => ({ id: relativePath, relativePath })),
          edges: [{ from: "src/a.js", to: "src/b.js" }],
        },
      }),
    } });
    const response = await viewer.get(`${path}/structure-analysis`).query({ snapshotId: stored.id });
    expect(response.status).toBe(200);
    const { graph } = response.body.data;
    const paths = new Map(graph.nodes.map((node) => [node.id, node.relativePath]));
    expect(graph.edges.map(({ from, to }) => [paths.get(from), paths.get(to)]))
      .toContainEqual(["src/a.js", "src/b.js"]);
  } finally {
    await db.projectSnapshot.delete({ where: { id: stored.id } });
  }
});

test("TC_ARC_16 admits a fresh architecture analysis job", async () => {
  await db.projectStructureAnalysis.deleteMany({ where: { snapshotId: snapshot.id } });
  const response = await client.post(`${path}/structure-analysis`).send({ snapshotId: snapshot.id });
  expect(response.status).toBe(201);
  expectId(response.body.job.id);
  expect(response.body.job.snapshotId).toBe(snapshot.id);
  await waitForJob(response.body.job.id);
}, 240_000);

test("TC_ARC_17 requires a token on each analysis route", async () => {
  const routes = [
    ["get", `${path}/structure-analysis`], ["post", `${path}/structure-analysis`],
    ["post", `${path}/architecture/ai-summary`], ["post", `${path}/quality-analysis`],
    ["get", `${path}/quality-report`], ["post", `${path}/cfg/build`],
    ["get", `${path}/cfg`], ["get", `${path}/cc`],
    ["post", `${hygienePath}/run`], ["get", hygienePath],
    ["get", `/code-hygiene/project/${project.id}`],
  ];
  const anonymous = api();
  const isolated = await aiSafeApi();
  const results = await Promise.all(routes.map(async ([method, endpoint]) => {
    const response = await (canDispatchAi(endpoint) ? isolated[method](`/api${endpoint}`) : anonymous[method](endpoint));
    return [method, endpoint, response.status, response.body.message];
  }));
  expect(results).toEqual(routes.map((route) => [...route, 401, "Token not found!"]));
});

test("TC_ARC_18 denies viewers permission to run scoped analyses", async () => {
  const requests = [
    [`${path}/structure-analysis`, { snapshotId: snapshot.id }],
    [`${path}/architecture/ai-summary`, { snapshotId: snapshot.id, filePath: "src/a.js" }],
    [`${path}/quality-analysis`, { snapshotId: snapshot.id }],
    [`${path}/cfg/build`, { snapshotId: snapshot.id }],
    [`${hygienePath}/run`, {}],
  ];
  const isolated = await aiSafeApi();
  const results = await Promise.all(requests.map(async ([endpoint, body]) => {
    const post = canDispatchAi(endpoint)
      ? isolated.post(`/api${endpoint}`).set(authHeader(viewerUser.accessToken))
      : viewer.post(endpoint);
    const response = await post.send(body);
    return [endpoint, response.status, response.body.code, response.body.message];
  }));
  expect(results).toEqual(requests.map(([endpoint]) =>
    [endpoint, 403, "CAPABILITY_DENIED", "Your role does not allow this action"]));
});

test("TC_ARC_19 requires both AI summary parameters", async () => {
  const isolated = await aiSafeApi();
  const results = await Promise.all([{ snapshotId: snapshot.id }, { filePath: "src/a.js" }].map(async (body) => {
    const response = await isolated.post(`/api${path}/architecture/ai-summary`)
      .set(authHeader(owner.accessToken)).send(body);
    return [response.status, response.body.message];
  }));
  expect(results).toEqual([[400, "Missing required parameters"], [400, "Missing required parameters"]]);
});

test("TC_ARC_20 rejects an absolute AI summary path in a sibling directory", async () => {
  await withWorkspace({ "snapshot/a.js": "export const a = 1;", "other/outside.js": "export const outside = true;" }, async (root) => {
    const scoped = await createSnapshot(project.id, "ai-path-scope", join(root, "snapshot"));
    try {
      const isolated = await aiSafeApi();
      const response = await isolated.post(`/api${path}/architecture/ai-summary`)
        .set(authHeader(owner.accessToken))
        .send({ snapshotId: scoped.id, filePath: join(root, "other", "outside.js") });
      expect(response.status).toBe(400);
      expect(response.body.message).toBe("Invalid file path");
    } finally {
      await db.projectSnapshot.delete({ where: { id: scoped.id } });
    }
  });
});

test("TC_ARC_21 admits a quality job with architecture data alone", async () => {
  const qualitySnapshot = await createSnapshot(project.id, "quality-architecture-only");
  await db.projectStructureAnalysis.create({ data: {
    snapshotId: qualitySnapshot.id, schemaVersion: 1,
    resultJson: JSON.stringify({ summary: {}, graph: { nodes: [{ id: "src/a.js", relativePath: "src/a.js" }], edges: [] } }),
  } });
  const isolated = await aiSafeApi();
  const response = await isolated.post(`/api${path}/quality-analysis`)
    .set(authHeader(owner.accessToken)).send({ snapshotId: qualitySnapshot.id });
  try {
    expect(response.status).toBe(201);
    expectId(response.body.job.id);
  } finally {
    if (response.body.job?.id) {
      const cancellation = await client.post(`/job/${response.body.job.id}/cancel`);
      expect(cancellation.status).toBe(200);
    }
  }
}, 240_000);

test("TC_ARC_22 returns the newest project quality report", async () => {
  const later = await createSnapshot(project.id, "newer-quality-report");
  await db.qualityReport.createMany({ data: [snapshot.id, later.id].map((snapshotId, index) => ({
    projectId: project.id, snapshotId, createdAt: new Date(Date.UTC(2026, 0, index + 1)),
    performanceScore: 80, securityScore: 80, coverageScore: 80, maintainabilityScore: 80, overallScore: 80,
    performanceDetails: "{}", securityDetails: "{}", debugReport: "{}", recommendations: "[]", aiAvailable: false,
  })) });
  const response = await viewer.get(`${path}/quality-report`);
  expect(response.status).toBe(200);
  expect(response.body.data.snapshotId).toBe(later.id);
});

test("TC_ARC_24 returns the latest successful snapshot hygiene result", async () => {
  await db.job.createMany({ data: [
    hygieneJob(project.id, snapshot.id, 1),
    hygieneJob(project.id, snapshot.id, 2, "SUCCESS", true),
    hygieneJob(project.id, snapshot.id, 3, "FAILED"),
  ] });
  const response = await viewer.get(hygienePath);
  expect(response.status).toBe(200);
  expect(response.body.issuesTruncated).toBe(true);
});

test("TC_ARC_25 returns the ten newest project hygiene summaries in order", async () => {
  const historyProject = await createTestProject(owner, "s6-hygiene-history");
  try {
    const historyViewer = projectApi(await addProjectMember(historyProject, "VIEWER", "s6-hygiene-viewer"));
    const snapshots = await Promise.all(Array.from({ length: 11 }, (_, index) =>
      createSnapshot(historyProject.id, `hygiene-${index + 1}`)));
    await db.job.createMany({ data: snapshots.map(({ id }, index) => hygieneJob(historyProject.id, id, index + 1)) });
    const response = await historyViewer.get(`/code-hygiene/project/${historyProject.id}`);
    expect(response.status).toBe(200);
    expect(response.body.map(({ snapshotId }) => snapshotId))
      .toEqual(snapshots.slice(1).reverse().map(({ id }) => id));
  } finally {
    await cleanupProject(owner, historyProject.id);
  }
}, 240_000);

test("TC_ARC_23 accepts a code hygiene run for the requested snapshot", async () => {
  const response = await client.post(`${hygienePath}/run`);
  expect(response.status).toBe(202);
  expectId(response.body.jobId);
  expect(response.body.snapshotId).toBe(snapshot.id);
}, 240_000);

test("TC_ARC_26 admits a BUILD_CFG job for the requested snapshot", async () => {
  const response = await client.post(`${path}/cfg/build`).send({ snapshotId: snapshot.id });
  expect(response.status).toBe(201);
  expect(response.body.data.job).toMatchObject({ type: "BUILD_CFG", snapshotId: snapshot.id });
}, 240_000);
