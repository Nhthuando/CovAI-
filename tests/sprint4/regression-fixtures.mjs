import { getDb } from "../helpers/db.mjs";

export async function seedRun(snapshot, { id, day, status, totalTests = 1 } = {}) {
  const db = await getDb();
  const date = new Date(Date.UTC(2026, 0, day));
  const failedTests = status === "FAILED" ? totalTests : 0;
  const passedTests = status === "PASSED" ? totalTests : 0;
  return db.testRun.create({ data: {
    id, snapshotId: snapshot.id, type: "SUPERTEST", status, totalTests, failedTests, passedTests,
    skippedTests: 0, durationMs: 1, startedAt: date, finishedAt: date, createdAt: date,
    scenarios: totalTests === 1 ? { create: { title: "get user", status, testFile: "tests/users.test.js" } } : undefined,
  } });
}
