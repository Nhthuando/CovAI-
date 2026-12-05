import test from "node:test";
import assert from "node:assert/strict";
import {
  hasDetectedRunnableIntegrationTests,
  shouldShowIntegrationRunCoverageButton,
} from "./integrationRunButton.js";

test("TC_AW_12: Run Coverage is shown on Integration Test when api/health.test.js is detected even before scanning endpoints", () => {
  const detectionInfo = {
    detected: true,
    hasTestFiles: true,
    hasDependencies: true,
    supertestFiles: ["api/health.test.js"],
    testFiles: ["api/health.test.js"],
  };

  assert.equal(hasDetectedRunnableIntegrationTests(detectionInfo), true);
  assert.equal(
    shouldShowIntegrationRunCoverageButton({
      hasScanned: false,
      detectionInfo,
    }),
    true,
  );
});

test("Run Coverage remains hidden on unscanned zero-test projects and visible once scanned", () => {
  assert.equal(
    shouldShowIntegrationRunCoverageButton({
      hasScanned: false,
      detectionInfo: { hasTestFiles: false, supertestFiles: [], testFiles: [] },
    }),
    false,
  );
  assert.equal(
    shouldShowIntegrationRunCoverageButton({
      hasScanned: true,
      detectionInfo: null,
    }),
    true,
  );
});
