import test from "node:test";
import assert from "node:assert/strict";
import {
  SYSTEM_TEST_RUN_BUTTON_TITLE,
  formatSystemTestRunButtonLabel,
  extractPolledJobPayload,
} from "./systemTestRunButton.js";

test("TC_CD_09: exposes exact run button title", () => {
  assert.equal(
    SYSTEM_TEST_RUN_BUTTON_TITLE,
    "Run System Test Analysis (Playwright / Cypress)",
  );
});

test("TC_CD_09: renders Running (42%)... while job is RUNNING with progress 42 and Run System Test when idle", () => {
  assert.equal(
    formatSystemTestRunButtonLabel({ runningTests: false, progress: 42 }),
    "Run System Test",
  );
  assert.equal(
    formatSystemTestRunButtonLabel({ runningTests: true, progress: 42 }),
    "Running (42%)...",
  );
});

test("TC_CD_09: clamps and rounds active run percentage cleanly", () => {
  assert.equal(
    formatSystemTestRunButtonLabel({ runningTests: true, progress: null }),
    "Running (5%)...",
  );
  assert.equal(
    formatSystemTestRunButtonLabel({ runningTests: true, progress: undefined }),
    "Running (5%)...",
  );
  assert.equal(
    formatSystemTestRunButtonLabel({ runningTests: true, progress: 0 }),
    "Running (5%)...",
  );
  assert.equal(
    formatSystemTestRunButtonLabel({ runningTests: true, progress: 2 }),
    "Running (5%)...",
  );
  assert.equal(
    formatSystemTestRunButtonLabel({ runningTests: true, progress: 42.4 }),
    "Running (42%)...",
  );
  assert.equal(
    formatSystemTestRunButtonLabel({ runningTests: true, progress: 100 }),
    "Running (100%)...",
  );
  assert.equal(
    formatSystemTestRunButtonLabel({ runningTests: true, progress: 135 }),
    "Running (100%)...",
  );
});

test("extractPolledJobPayload unwraps { job }, { data: { job } }, and top-level payloads with fallbackJobId", () => {
  const job = { id: "job-1", status: "RUNNING", progress: 42 };
  assert.deepEqual(extractPolledJobPayload({ job }), {
    ...job,
    jobId: "job-1",
  });
  assert.deepEqual(extractPolledJobPayload({ data: { job } }), {
    ...job,
    jobId: "job-1",
  });
  assert.deepEqual(
    extractPolledJobPayload(
      { job: { status: "RUNNING", progress: 42 } },
      "job-fallback",
    ),
    { status: "RUNNING", progress: 42, jobId: "job-fallback" },
  );
  assert.deepEqual(
    extractPolledJobPayload(
      { status: "RUNNING", progress: 42 },
      "job-top",
    ),
    { status: "RUNNING", progress: 42, jobId: "job-top" },
  );
  assert.equal(extractPolledJobPayload(null), null);
  assert.equal(extractPolledJobPayload({}), null);
});
