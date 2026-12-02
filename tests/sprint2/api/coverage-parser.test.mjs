import { afterAll, jest, test, expect } from "@jest/globals";
import { expect as pollExpect } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { api } from "../../helpers/api.mjs";
import { disconnectDb, getDb } from "../../helpers/db.mjs";
import { createTestProject, createTestUser, deleteTestProject } from "../../helpers/fixtures.mjs";
import { addProjectMember, ingestSnapshot, projectApi } from "../../helpers/project.mjs";
import { withProject } from "../project-fixtures.mjs";

afterAll(disconnectDb);

const calcPath = "src/calc.js";
const calcFiles = { [calcPath]: "const first = 1;\nconst second = 2;" };
const coverageMetrics = { linesPct: 70, branchesPct: 50, funcsPct: 80, stmtsPct: 65 };

function parseCoverage(client, project, snapshot, coverageReport) {
  return client.post(`/projects/${project.id}/coverage/parse`).send({
    snapshotId: snapshot.id, coverageReport,
  });
}

test("TC_COV_03 counts a partially hit Istanbul branch as covered", () => withProject("cov03", calcFiles, async ({ client, project, snapshot }) => {
  const result = await parseCoverage(client, project, snapshot, { [calcPath]: { s: { 0: 1 }, b: { 0: [0, 1] } } });
  expect(result.status).toBe(200);
  expect(result.body.data.files[0].branchesPct).toBe(100);
}));

test("TC_COV_07 deduplicates equivalent paths using the highest line percentage", () => withProject("cov07", calcFiles, async ({ client, project, snapshot }) => {
  const result = await parseCoverage(client, project, snapshot, {
    "D:\\workspace\\repo\\src\\calc.js": { lines: { pct: 40 } },
    "/app/storage/projects/p1/repo/src/calc.js": { lines: { pct: 85 } },
    "./src/calc.js": { lines: { pct: 60 } },
  });
  expect(result.status).toBe(200);
  expect(result.body.data.files).toEqual([expect.objectContaining({ filePath: calcPath, linesPct: 85 })]);
}));

test("TC_COV_08 paginates 605 stored coverage files", () => withProject("cov08", calcFiles, async ({ client, snapshot }) => {
  const db = await getDb();
  await db.coverageFile.createMany({
    data: Array.from({ length: 605 }, (_, index) => ({
      ...coverageMetrics, snapshotId: snapshot.id, linesPct: 50,
      filePath: `src/f${String(index + 1).padStart(3, "0")}.js`,
    })),
  });
  for (const [page, count] of [[1, 500], [2, 105]]) {
    const result = await client.get(`/coverage/${snapshot.id}/files`).query({ page, limit: 500 });
    expect(result.status).toBe(200);
    expect(result.body.data.pagination.total).toBe(605);
    expect(result.body.data.files).toHaveLength(count);
  }
}));

test("TC_COV_10 stores the supplied out-of-range line percentage", () => withProject("cov10", calcFiles, async ({ client, project, snapshot }) => {
  await parseCoverage(client, project, snapshot, { [calcPath]: { lines: { total: 10, covered: 15, pct: 150 } } });
  const db = await getDb();
  const row = await db.coverageFile.findUnique({
    where: { snapshotId_filePath: { snapshotId: snapshot.id, filePath: calcPath } },
  });
  expect(row).toHaveProperty("linesPct", 150);
}));

test("TC_COV_12 returns stored snapshot line coverage to a viewer", () => withProject("cov12", calcFiles, async ({ project, snapshot }) => {
  const viewer = await addProjectMember(project, "VIEWER", "cov12-viewer");
  const db = await getDb();
  await db.coverageSummary.create({ data: { snapshotId: snapshot.id, ...coverageMetrics } });
  const result = await projectApi(viewer).get(`/coverage/${snapshot.id}/summary`);
  expect(result.status).toBe(200);
  expect(result.body.data.coverage.lines).toBe(70);
}));

test("TC_COV_13 removes stale coverage file rows on reparse", () => withProject("cov13", {
  ...calcFiles, "src/obsolete.js": "const obsolete = true;",
}, async ({ client, project, snapshot }) => {
  const db = await getDb();
  await db.coverageFile.createMany({
    data: [calcPath, "src/obsolete.js"].map((filePath) => ({
      ...coverageMetrics, snapshotId: snapshot.id, filePath,
    })),
  });
  await parseCoverage(client, project, snapshot, { [calcPath]: { lines: { pct: 90 } } });
  const rows = await db.coverageFile.findMany({
    where: { snapshotId: snapshot.id }, select: { filePath: true },
  });
  expect(rows.map(({ filePath }) => filePath)).toEqual([calcPath]);
}));

test("TC_COV_14 requires a JWT for all scoped coverage and dependency routes", () => withProject("cov14", calcFiles, async ({ project, snapshot }) => {
  const coverage = `/coverage/${snapshot.id}`;
  const projects = `/projects/${project.id}`;
  const requests = [
    ...["summary", "files", "functions", "file-coverage", "unit/env-check"].map((path) => ["get", `${coverage}/${path}`]),
    ...["run", "install-dependency", "unit/env"].map((path) => ["post", `${coverage}/${path}`]),
    ["get", `${projects}/detect-frameworks`],
    ...["detect-jest", "detect-vitest", "detect-playwright", "detect-cypress", "coverage/parse"]
      .map((path) => ["post", `${projects}/${path}`]),
  ];
  for (const [method, path] of requests) {
    const result = await api()[method](path);
    expect(result.status).toBe(401);
    expect(result.body.message).toBe("Token not found!");
  }
}));

test("TC_COV_15 conceals snapshot coverage routes from nonmembers", () => withProject("cov15", calcFiles, async ({ snapshot }) => {
  const outsider = projectApi(await createTestUser("cov15-outsider"));
  const endpoint = `/coverage/${snapshot.id}`;
  const requests = [
    ["get", "summary"], ["get", "files"], ["get", "functions"],
    ["get", "file-coverage?filePath=src%2Fcalc.js"], ["post", "run"],
  ];
  for (const [method, path] of requests) {
    const result = await outsider[method](`${endpoint}/${path}`);
    expect(result.status).toBe(404);
    expect(result.body).toMatchObject({ code: "PROJECT_NOT_FOUND", message: "Project not found" });
  }
}));

test("TC_COV_16 refuses coverage runs for unextracted snapshots", () => withProject("cov16", null, async ({ client, project }) => {
  const db = await getDb();
  const snapshot = await db.projectSnapshot.create({
    data: { projectId: project.id, source: "ZIP", storagePath: `projects/${project.id}/fixture.zip`, rootDir: null },
  });
  const result = await client.post(`/coverage/${snapshot.id}/run`).send({});
  expect(result.status).toBe(409);
  expect(result.body.message).toBe("Snapshot is not extracted yet (INGEST job pending). Please wait for INGEST to complete.");
}));

function packageFiles(devDependencies) {
  return {
    ...calcFiles, "package.json": JSON.stringify({ name: "coverage-demo", version: "1.0.0", devDependencies }),
  };
}

async function setProjectRoot(project, snapshot) {
  const db = await getDb();
  const { rootDir } = await db.projectSnapshot.findUniqueOrThrow({ where: { id: snapshot.id } });
  if (!rootDir) throw new Error("QA snapshot has no extracted root");
  await db.project.update({ where: { id: project.id }, data: { rootDir } });
}

test("TC_COV_17 detects a declared Jest dependency", () => withProject("cov17", packageFiles({ jest: "29.7.0" }), async ({ client, project, snapshot }) => {
  await setProjectRoot(project, snapshot);
  const result = await client.post(`/projects/${project.id}/detect-jest`);
  expect(result.status).toBe(200);
  expect(result.body.data.hasJest).toBe(true);
}));

test("TC_COV_18 detects a declared Vitest dependency", () => withProject("cov18", packageFiles({ vitest: "2.1.0" }), async ({ client, project, snapshot }) => {
  await setProjectRoot(project, snapshot);
  const result = await client.post(`/projects/${project.id}/detect-vitest`);
  expect(result.status).toBe(200);
  expect(result.body.data.hasVitest).toBe(true);
}));

test("TC_COV_19 returns a Playwright framework entry", () => withProject("cov19", packageFiles({ "@playwright/test": "1.48.0" }), async ({ client, project }) => {
  const result = await client.post(`/projects/${project.id}/detect-playwright`);
  expect(result.status).toBe(200);
  expect(result.body.data).toContainEqual(expect.objectContaining({ framework: "playwright" }));
}));

test("TC_COV_20 detects the root Cypress config file", () => withProject("cov20", {
  ...calcFiles, "package.json": "{}", "cypress.config.js": "module.exports = {};",
}, async ({ client, project }) => {
  const result = await client.post(`/projects/${project.id}/detect-cypress`);
  expect(result.status).toBe(200);
  expect(result.body.data.configPath).toBe("cypress.config.js");
}));

test("TC_COV_21 recommends Jest when Jest and Vitest are declared", () => withProject(
  "cov21", packageFiles({ jest: "29.7.0", vitest: "2.1.0" }), async ({ project }) => {
    const viewer = await addProjectMember(project, "VIEWER", "cov21-viewer");
    const result = await projectApi(viewer).get(`/projects/${project.id}/detect-frameworks`);
    expect(result.status).toBe(200);
    expect(result.body.data.recommendedFramework).toBe("jest");
  },
));

test("TC_COV_22 admits coverage runs as trackable RUN_TESTS jobs", () => withProject(
  "cov22", { "package.json": '{"name":"coverage-demo","version":"1.0.0"}' }, async ({ project, snapshot }) => {
    const editor = projectApi(await addProjectMember(project, "EDITOR", "cov22-editor"));
    const result = await editor.post(`/coverage/${snapshot.id}/run`).send({});
    expect(result.status).toBe(200);
    const { jobId } = result.body;
    expect(jobId).toEqual(expect.any(String));
    expect(jobId.length).toBeGreaterThan(0);
    await pollExpect.poll(async () => {
      const job = await editor.get(`/job/${jobId}`);
      return [job.status, job.body.job?.type];
    }, { timeout: 180_000 }).toEqual([200, "RUN_TESTS"]);
  },
), 240_000);

test("TC_COV_23 denies coverage runs to viewers", () => withProject("cov23", calcFiles, async ({ project, snapshot }) => {
  const viewer = await addProjectMember(project, "VIEWER", "cov23-viewer");
  const result = await projectApi(viewer).post(`/coverage/${snapshot.id}/run`).send({});
  expect(result.status).toBe(403);
  expect(result.body).toMatchObject({ code: "CAPABILITY_DENIED", message: "Your role does not allow this action" });
}));

test("TC_COV_24 requires a string snapshotId when parsing coverage", () => withProject("cov24", null, async ({ client, project }) => {
  for (const body of [{ coverageReport: {} }, { snapshotId: 17, coverageReport: {} }]) {
    const result = await client.post(`/projects/${project.id}/coverage/parse`).send(body);
    expect(result.status).toBe(400);
    expect(result.body.message).toBe("snapshotId is required and must be a string");
  }
}));

test("TC_COV_25 rejects a snapshot belonging to another project", () => withProject("cov25", null, async ({ user, client, project }) => {
  const otherProject = await createTestProject(user, "cov25-other");
  try {
    const otherSnapshot = await ingestSnapshot(user, otherProject.id, calcFiles);
    const result = await parseCoverage(client, project, otherSnapshot, {});
    expect(result.status).toBe(404);
    expect(result.body.message).toBe("Snapshot not found for this project");
  } finally {
    await deleteTestProject(user, otherProject.id);
  }
}));

function statementAt(line) {
  return { start: { line, column: 0 }, end: { line, column: 16 } };
}

test("TC_COV_26 returns covered and uncovered source lines", () => withProject("cov26", calcFiles, async ({ project, snapshot }) => {
  const db = await getDb();
  const { rootDir } = await db.projectSnapshot.findUniqueOrThrow({ where: { id: snapshot.id } });
  if (!rootDir) throw new Error("QA snapshot has no extracted root");
  const reportDirectory = join(rootDir, "coverage", "unit");
  await mkdir(reportDirectory, { recursive: true });
  await writeFile(join(reportDirectory, "coverage-final.json"), JSON.stringify({
    [calcPath]: {
      path: calcPath, statementMap: { 0: statementAt(1), 1: statementAt(2) }, s: { 0: 1, 1: 0 },
      branchMap: {}, b: {}, fnMap: {}, f: {},
    },
  }));
  const viewer = await addProjectMember(project, "VIEWER", "cov26-viewer");
  const result = await projectApi(viewer).get(`/coverage/${snapshot.id}/file-coverage`).query({ filePath: calcPath });
  expect(result.status).toBe(200);
  expect(result.body.data.coveredLines).toEqual([1]);
  expect(result.body.data.uncoveredLines).toEqual([2]);
}));

test("TC_COV_27 requires filePath for file coverage", () => withProject("cov27", calcFiles, async ({ project, snapshot }) => {
  const viewer = await addProjectMember(project, "VIEWER", "cov27-viewer");
  const result = await projectApi(viewer).get(`/coverage/${snapshot.id}/file-coverage`);
  expect(result.status).toBe(400);
  expect(result.body.message).toBe("filePath query parameter is required.");
}));
