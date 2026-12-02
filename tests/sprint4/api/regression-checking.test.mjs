import { afterAll, beforeAll, expect, test } from "@jest/globals";
import { disconnectDb, getDb } from "../../helpers/db.mjs";
import { addSnapshot, projectFixture } from "../fixtures.mjs";
import { seedRun } from "../regression-fixtures.mjs";

const history = projectFixture("s4-regression-versions");
const runs = projectFixture("s4-regression-runs");
const filePath = "src/auth.js";
const files = (value) => ({ [filePath]: "export const enabled = " + value + ";" });
const comparison = (project) => "/coverage/project/" + project.id + "/comparison";
let a, b, c, first, second;

beforeAll(async () => {
  await history.start({ files: files("false"), filename: "alpha.zip" });
  a = history.snapshot;
  b = await addSnapshot(history, files("true"), "beta.zip");
  c = await addSnapshot(history, files("null"), "gamma.zip");
  const db = await getDb();
  for (const [index, snapshot] of [a, b, c].entries()) {
    await db.projectSnapshot.update({
      where: { id: snapshot.id }, data: { createdAt: new Date(Date.UTC(2026, 0, index + 1)) },
    });
  }
  await runs.start({ files: files("false"), user: history.user, filename: "storefront.zip" });
  first = await seedRun(runs.snapshot, { day: 1, status: "FAILED" });
  second = await seedRun(runs.snapshot, { day: 2, status: "PASSED" });
  await seedRun(runs.snapshot, { day: 3, status: "FAILED", totalTests: 0 });
}, 780_000);

afterAll(async () => {
  try {
    await history.dispose();
    await runs.dispose();
  } finally {
    await disconnectDb();
  }
}, 300_000);

test("TC_RGC_01 defaults to the two newest snapshots", async () => {
  const response = await history.client.get(comparison(history.project));
  expect(response.body.data).toMatchObject({
    baselineSnapshotId: b.id, currentSnapshotId: c.id, comparisonMode: "PROJECT_VERSION_DIFF",
  });
});

test("TC_RGC_02 selects the newest two meaningful executions", async () => {
  const response = await runs.client.get(comparison(runs.project));
  expect(response.body.data?.selectionDiagnostics).toMatchObject({
    baselineRunId: first.id, currentRunId: second.id,
  });
});

test("TC_RGC_03 explains why a test run cannot be compared with itself", async () => {
  const response = await runs.client.get(comparison(runs.project))
    .query({ baselineRunId: first.id, currentRunId: first.id });
  expect(response.body.data?.runtimeDiff?.message)
    .toBe("Cannot compare a test run with itself. Select two distinct test runs.");
});

test("TC_RGC_09 reports one insertion and one deletion for the edited source file", async () => {
  const response = await history.client.get(comparison(history.project) + "/source-file")
    .query({ baselineSnapshotId: a.id, currentSnapshotId: b.id, filePath });
  expect(response.status).toBe(200);
  expect(response.body.data.diff).toMatchObject({ additions: 1, deletions: 1 });
});

test("TC_RGC_13 exposes the saved SUPERTEST run as read-only", async () => {
  const path = "/coverage/" + runs.snapshot.id + "/integration/version/" + first.id;
  const response = await runs.client.get(path).query({ type: "RUN_TESTS" });
  expect(response.body.data?.isReadOnly).toBe(true);
});

test("TC_RGC_17 requires both snapshot selectors and the file path", async () => {
  const baseline = { baselineSnapshotId: a.id, currentSnapshotId: b.id, filePath };
  for (const field of Object.keys(baseline)) {
    const query = { ...baseline };
    delete query[field];
    const response = await history.client.get(comparison(history.project) + "/source-file").query(query);
    expect(response.status).toBe(400);
    expect(response.body.message).toBe("projectId, baselineSnapshotId, currentSnapshotId, and filePath are required.");
  }
});

test("TC_RGC_18 uses the latest completed SUPERTEST run as the current version", async () => {
  const db = await getDb();
  const where = { snapshotId: runs.snapshot.id };
  const previous = await db.testRun.findMany({ where, select: { id: true, status: true } });
  // Keep the fixture's three existing dates and IDs while changing the execution states.
  await db.testRun.update({ where: { id: first.id }, data: { status: "PASSED", passedTests: 1, failedTests: 0 } });
  await db.testRun.update({ where: { id: second.id }, data: { status: "FAILED", passedTests: 0, failedTests: 1 } });
  const newest = previous.find(({ id }) => id !== first.id && id !== second.id);
  await db.testRun.update({ where: { id: newest.id }, data: { status: "CANCELED", totalTests: 1 } });
  const response = await runs.client.get("/coverage/" + runs.snapshot.id + "/integration/version-history");
  expect(response.body.data?.currentVersions?.testRun?.testRunId).toBe(second.id);
});
