/**
 * Pure presentation and polling helpers for the System Test workspace Run button.
 */

export const SYSTEM_TEST_RUN_BUTTON_TITLE =
  "Run System Test Analysis (Playwright / Cypress)";

export function formatSystemTestRunButtonLabel({
  runningTests = false,
  progress = null,
} = {}) {
  if (!runningTests) {
    return "Run System Test";
  }

  const numericProgress =
    progress === null || progress === undefined || progress === ""
      ? NaN
      : Number(progress);
  const clamped = Number.isFinite(numericProgress)
    ? Math.max(5, Math.min(100, Math.round(numericProgress)))
    : 5;

  return `Running (${clamped}%)...`;
}

export function extractPolledJobPayload(response, fallbackJobId = null) {
  const raw =
    response?.job ||
    response?.data?.job ||
    (response?.data?.status ? response.data : null) ||
    (response?.status ? response : null);

  if (!raw || typeof raw !== "object") {
    return null;
  }

  return {
    ...raw,
    jobId: raw.id || raw.jobId || fallbackJobId,
  };
}
