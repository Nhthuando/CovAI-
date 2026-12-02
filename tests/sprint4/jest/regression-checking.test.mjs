import { afterAll, expect, jest, test } from "@jest/globals";
import { disconnectDb, getDb } from "../../helpers/db.mjs";
import { mockGemini } from "../../helpers/sprint3-jest.mjs";
import { projectFixture, seedJob } from "../fixtures.mjs";

mockGemini();
const queueAdd = jest.fn().mockResolvedValue(undefined);
jest.unstable_mockModule("bullmq", () => ({
  Queue: class { add = queueAdd; },
  Worker: class { on() { return this; } },
  FlowProducer: class {},
}));
jest.unstable_mockModule("ioredis", () => ({
  default: class { status = "ready"; on() { return this; } },
}));

const {
  calculateOperationCounters, compareEndpointInventories, compareTestRuns,
} = await import("../../../server/src/services/integrationVersionHistory.service.js");
const { buildCausalTrendSeries } = await import("../../../server/src/services/unifiedQualityDashboard.service.js");
const { compareEndpointCoverageDetailed, computeLineDiff } = await import("../../../server/src/services/comparison.service.js");

const run = (id, status, tests) => ({
  id, status, scenarios: Object.entries(tests).map(([testName, status]) => ({ testName, status })),
});

afterAll(() => disconnectDb());

test("TC_RGC_04 categorizes all execution transitions", () => {
  const baseline = run("run-a", "FAILED", { a: "PASSED", b: "FAILED", c: "PASSED", d: "FAILED", f: "PASSED" });
  const current = run("run-b", "FAILED", { a: "FAILED", b: "PASSED", c: "PASSED", d: "FAILED", e: "PASSED", f: "SKIPPED" });
  const { transitions } = compareTestRuns(baseline, current);
  expect(Object.fromEntries(transitions.map(({ testName, transitionType }) => [testName, transitionType])))
    .toEqual({
      a: "REGRESSION", b: "FIX", c: "STABLE_PASS", d: "STABLE_FAIL", e: "NEW_EXECUTION", f: "UNEXECUTED",
    });
});

test("TC_RGC_05 only reports a genuine removal for a complete replacement run", () => {
  const baseline = run("run-a", "PASSED", { keep: "PASSED", retired: "PASSED" });
  const replacement = { keep: "PASSED", replacement: "PASSED" };
  const cases = [
    run("run-b", "CANCELED", replacement),
    run("run-c", "PASSED", { keep: "PASSED" }),
    run("run-d", "PASSED", replacement),
  ];
  const types = cases.map((current) => compareTestRuns(baseline, current, { isGenuineRemoval: true })
    .transitions.find(({ testName }) => testName === "retired")?.transitionType);
  expect(types).toEqual(["UNEXECUTED", "UNEXECUTED", "REMOVED_EXECUTION"]);
});

test("TC_RGC_06 classifies a skipped-to-failed test as unchanged", () => {
  const baseline = run("run-a", "PASSED", { flaky_skip: "SKIPPED" });
  const current = run("run-b", "FAILED", { flaky_skip: "FAILED" });
  current.scenarios[0].error = "Boom";
  expect(compareTestRuns(baseline, current).transitions.find(({ testName }) => testName === "flaky_skip"))
    .toHaveProperty("transitionType", "UNCHANGED");
});

test("TC_RGC_07 normalizes parameter syntax when detecting newly covered endpoints", () => {
  const endpoints = [{ method: "GET", path: "/api/users/:id" }];
  const { endpointComparisons } = compareEndpointCoverageDetailed(endpoints, endpoints, [], [
    { method: "GET", path: "/api/users/{id}", testName: "get user" },
  ]);
  expect(endpointComparisons.find(({ identity }) => identity === "GET /api/users/:id"))
    .toHaveProperty("coverageStatus", "NEWLY_COVERED");
});

test("TC_RGC_08 truncates only when either input exceeds 2000 lines", () => {
  const lines = (length, value) => Array(length).fill(value).join("\n");
  const cases = [[2000, 2000], [2001, 2000], [2000, 2001]];
  expect(cases.map(([a, b]) => computeLineDiff(lines(a, "old"), lines(b, "new")).truncated === true))
    .toEqual([false, true, true]);
});

test("TC_RGC_11 deduplicates repeated analysis jobs in operation counters", () => {
  const job = { id: "analysis-1", type: "ANALYSIS", status: "SUCCESS" };
  expect(calculateOperationCounters([job, { ...job }], []).analyze.total).toBe(1);
});

test("TC_RGC_12 counts removed endpoints only for successful inventory runs", () => {
  const baseline = [{ method: "DELETE", path: "/api/users/:id" }];
  expect([true, false].map((isCurrentSuccess) =>
    compareEndpointInventories(baseline, [], { isCurrentSuccess }).summary.removedCount)).toEqual([1, 0]);
});

test("TC_RGC_14 includes only meaningful unit runs in chronological coverage", () => {
  const combinedHistoricalRuns = [
    [4, "PASSED", 1, 85], [3, "FAILED", 0, null], [2, "CANCELED", 1, 99], [1, "PASSED", 1, 60],
  ].map(([day, status, passedTests, coverageLinesPct]) => ({
    id: "run-" + day, snapshotId: "snap-A", type: "JEST", status, coverageLinesPct,
    totalTests: passedTests, passedTests, failedTests: 0, createdAt: new Date(Date.UTC(2026, 0, day)),
  }));
  expect(buildCausalTrendSeries({ combinedHistoricalRuns, snapshotId: "snap-A" })
    .map(({ unitCoverage }) => unitCoverage)).toEqual([60, 85]);
});

test("TC_RGC_19 forwards attempts and backoff to BullMQ", async () => {
  const { addJobToQueue } = await import("../../../server/src/services/queue.service.js");
  const options = { attempts: 3, backoff: { type: "exponential", delay: 1000 } };
  await addJobToQueue("RUN_TESTS", "job-1", {}, options);
  expect(queueAdd).toHaveBeenCalledWith("RUN_TESTS", { type: "RUN_TESTS", jobId: "job-1" },
    expect.objectContaining(options));
}, 240_000);

test("TC_RGC_20 cascades job deletion to its log", async () => {
  const fixture = projectFixture("s4-regression-cascade");
  try {
    await fixture.start();
    const db = await getDb();
    const job = await seedJob(fixture, { type: "ANALYSIS", status: "SUCCESS" });
    await db.jobLog.create({ data: { jobId: job.id, level: "INFO", message: "Started" } });
    await db.job.delete({ where: { id: job.id } });
    expect(await db.jobLog.count({ where: { jobId: job.id } })).toBe(0);
  } finally {
    await fixture.dispose();
  }
}, 240_000);
