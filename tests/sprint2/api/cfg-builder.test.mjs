import { afterAll, jest, test, expect } from "@jest/globals";
import { expect as pollExpect } from "@playwright/test";
import { api } from "../../helpers/api.mjs";
import { disconnectDb, getDb } from "../../helpers/db.mjs";
import { addProjectMember, ingestSnapshot, projectApi } from "../../helpers/project.mjs";
import { withProject } from "../project-fixtures.mjs";

afterAll(disconnectDb);

const checkout = { "checkout.js": "\n\n\nfunction checkout() {\n  return true;\n}" };
const graphJson = JSON.stringify({
  nodes: [{ id: "start", type: "start", line: 4 }, { id: "return_1", type: "return", line: 5 }],
  edges: [{ from: "start", to: "return_1", label: null }],
});

async function buildAndWait(client, project, snapshot) {
  const build = await client.post(`/projects/${project.id}/cfg/build`).send({ snapshotId: snapshot.id });
  expect(build.status).toBe(201);
  const { id } = build.body.data.job;
  await pollExpect.poll(async () => {
    const response = await client.get(`/job/${id}`).query({ summary: "true" });
    return response.body.job?.status ?? response.status;
  }, { timeout: 180_000 }).toBe("SUCCESS");
}

test("TC_CFG_07 disambiguates duplicate function names by line", () => withProject("cfg07", {
  "dup.js": "function handler() { return 1; }\nfunction outer() { function handler() { return 2; } }",
}, async ({ client, project, snapshot }) => {
  await buildAndWait(client, project, snapshot);
  const result = await client.get(`/projects/${project.id}/cfg`).query({ snapshotId: snapshot.id });
  expect(result.status).toBe(200);
  const names = result.body.data.filter(({ filePath, functionName }) =>
    filePath === "dup.js" && functionName.startsWith("handler"),
  ).map(({ functionName }) => functionName);
  expect(names.sort()).toEqual(["handler", "handler@L2"]);
}), 240_000);

test("TC_CFG_13 admits a BUILD_CFG job for the requested snapshot", () => withProject("cfg13", checkout, async ({ client, project, snapshot }) => {
  const result = await client.post(`/projects/${project.id}/cfg/build`).send({ snapshotId: snapshot.id });
  expect(result.status).toBe(201);
  expect(result.body.data.job).toMatchObject({
    id: expect.stringMatching(/.+/), type: "BUILD_CFG", snapshotId: snapshot.id,
  });
}), 240_000);

test("TC_CFG_14 rejects CFG builds when no snapshot exists", () => withProject("cfg14", null, async ({ client, project }) => {
  const result = await client.post(`/projects/${project.id}/cfg/build`).send({});
  expect(result.status).toBe(404);
  expect(result.body.message).toBe("No snapshot found for this project. Please upload a project first.");
}));

test("TC_CFG_15 lets viewers read a stored CFG and its serialized graph", () => withProject("cfg15", checkout, async ({ project, snapshot }) => {
  const viewer = await addProjectMember(project, "VIEWER", "cfg15-viewer");
  const db = await getDb();
  await db.cfg.create({ data: {
    snapshotId: snapshot.id, filePath: "checkout.js", functionName: "checkout",
    startLine: 4, endLine: 6, graphJson,
  } });
  const result = await projectApi(viewer).get(`/projects/${project.id}/cfg`).query({ snapshotId: snapshot.id });
  expect(result.status).toBe(200);
  expect(result.body.data[0]).toMatchObject({
    filePath: "checkout.js", functionName: "checkout", startLine: 4, endLine: 6, graphJson,
  });
}));

test("TC_CFG_16 orders stored complexity descending on all read routes", () => withProject("cfg16", checkout, async ({ client, project, snapshot }) => {
  const db = await getDb();
  await db.cyclomatic.createMany({ data: [1, 15, 8].map((value) => ({
    snapshotId: snapshot.id, filePath: "checkout.js", functionName: `cc${value}`, value,
  })) });
  for (const [path, wrapped] of [
    [`/projects/${project.id}/cc?snapshotId=${snapshot.id}`, true],
    [`/cyclomatic?snapshotId=${snapshot.id}`, false],
    [`/cyclomatic/${snapshot.id}`, false],
  ]) {
    const result = await client.get(path);
    expect(result.status).toBe(200);
    expect((wrapped ? result.body.data : result.body).map(({ value }) => value)).toEqual([15, 8, 1]);
  }
}));

test("TC_CFG_24 requires a JWT on CFG and complexity routes", () => withProject("cfg24", checkout, async ({ project, snapshot }) => {
  const client = api();
  const base = `/projects/${project.id}`;
  for (const request of [
    () => client.post(`${base}/cfg/build`).send({}),
    () => client.get(`${base}/cfg`),
    () => client.get(`${base}/cc`),
    () => client.post("/cyclomatic/calculate").send({ snapshotId: snapshot.id }),
    () => client.get("/cyclomatic").query({ snapshotId: snapshot.id }),
    () => client.get(`/cyclomatic/${snapshot.id}`),
  ]) {
    const result = await request();
    expect(result.status).toBe(401);
    expect(result.body.message).toBe("Token not found!");
  }
}));

test("TC_CFG_25 denies CFG builds and complexity calculation to viewers", () => withProject("cfg25", checkout, async ({ project, snapshot }) => {
  const viewer = await addProjectMember(project, "VIEWER", "cfg25-viewer");
  for (const endpoint of [`/projects/${project.id}/cfg/build`, "/cyclomatic/calculate"]) {
    const result = await projectApi(viewer).post(endpoint).send({ snapshotId: snapshot.id });
    expect(result.status).toBe(403);
    expect(result.body.message).toBe("Your role does not allow this action");
  }
}));

test("TC_CFG_26 reports an unknown snapshot on both complexity routes", () => withProject("cfg26", null, async ({ client, project }) => {
  const snapshotId = "a".repeat(128);
  for (const path of [`/projects/${project.id}/cc?snapshotId=${snapshotId}`, `/cyclomatic/${snapshotId}`]) {
    const result = await client.get(path);
    expect(result.status).toBe(404);
    expect(result.body.message).toBe("Snapshot not found");
  }
}));

test("TC_CFG_27 defaults to the latest snapshot for CFG and complexity", () => withProject("cfg27", {
  "old.js": "function oldFn() {}",
}, async ({ user, client, project, snapshot: oldSnapshot }) => {
  const newSnapshot = await ingestSnapshot(user, project.id, { "new.js": "function newFn() {}" }, "new.zip");
  const db = await getDb();
  for (const [snapshot, filePath, functionName] of [
    [oldSnapshot, "old.js", "oldFn"], [newSnapshot, "new.js", "newFn"],
  ]) {
    const cfg = await db.cfg.create({ data: { snapshotId: snapshot.id, filePath, functionName, graphJson } });
    await db.cyclomatic.create({ data: { snapshotId: snapshot.id, filePath, functionName, cfgId: cfg.id, value: 1 } });
  }
  for (const endpoint of ["cfg", "cc"]) {
    const result = await client.get(`/projects/${project.id}/${endpoint}`);
    expect(result.status).toBe(200);
    expect(result.body.data.map(({ functionName }) => functionName)).toEqual(["newFn"]);
  }
}), 120_000);

test("TC_CFG_28 calculates complexity for the sole source function", () => withProject("cfg28", {
  "f.js": "function f(x) { if (x) return 1; return 0; }",
}, async ({ client, snapshot }) => {
  const result = await client.post("/cyclomatic/calculate").send({ snapshotId: snapshot.id });
  expect(result.status).toBe(200);
  expect(result.body).toEqual([expect.objectContaining({
    filePath: "f.js", functionName: "f", value: 2, decisionPoints: 1,
  })]);
}));

test("TC_CFG_29 links the stored complexity record to its CFG", () => withProject("cfg29", {
  "link.js": "function link(x) { return x ? 1 : 0; }",
}, async ({ client, project, snapshot }) => {
  await buildAndWait(client, project, snapshot);
  const endpoint = `/projects/${project.id}`;
  const [cfg, cc] = await Promise.all([
    client.get(`${endpoint}/cfg`).query({ snapshotId: snapshot.id }),
    client.get(`${endpoint}/cc`).query({ snapshotId: snapshot.id }),
  ]);
  expect(cfg.status).toBe(200);
  expect(cc.status).toBe(200);
  const link = ({ filePath, functionName }) => filePath === "link.js" && functionName === "link";
  const graph = cfg.body.data.find(link);
  expect(graph).toHaveProperty("id", expect.any(String));
  expect(cc.body.data.find(link)).toHaveProperty("cfgId", graph.id);
}), 240_000);
