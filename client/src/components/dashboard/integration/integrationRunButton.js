/**
 * Pure visibility and readiness helpers for the Integration Test Run Coverage action.
 */

/**
 * Returns true when framework detection found at least one runnable integration test file.
 * @param {Record<string, any> | null | undefined} detectionInfo
 * @returns {boolean}
 */
export function hasDetectedRunnableIntegrationTests(detectionInfo) {
  if (!detectionInfo || typeof detectionInfo !== "object") return false;
  return Boolean(
    detectionInfo.hasTestFiles ||
      (detectionInfo.supertestFiles || []).length > 0 ||
      (detectionInfo.playwrightApiFiles || []).length > 0 ||
      (detectionInfo.testFiles || []).length > 0,
  );
}

/**
 * Determines whether the top-level Run Coverage button should be rendered in Integration Test.
 * Exposes Run Coverage immediately when runnable integration tests are already detected
 * (even before an initial endpoint AST scan).
 * @param {{ hasScanned?: boolean, detectionInfo?: Record<string, any> | null }} [options]
 * @returns {boolean}
 */
export function shouldShowIntegrationRunCoverageButton({
  hasScanned = false,
  detectionInfo = null,
} = {}) {
  return Boolean(
    hasScanned || hasDetectedRunnableIntegrationTests(detectionInfo),
  );
}
