import { enforceProjectEndpointPolicy } from '../middlewares/projectEndpointPolicy.js';
import express from "express";
import { authMiddleware } from "../middlewares/auth.middleware.js";
import { getSystemTestPlansController } from "../controllers/systemGeneration.controller.js";
import {
    getCoverageSummary,
    runCoverage,
    runSupertestCoverage,
    getCoverageFiles,
    getCoverageFunctions,
    getTestExecution,
    getCoverageFrameworks,
    runCoverageByType,
    getIntegrationWorkspace,
    approveIntegrationTests,
    getFileCoverage,
    suggestUnitTestcase,
    suggestUnitTestcaseAll,
    applySuggestion,
    getUnitTestVersionsController,
    switchUnitTestVersionController,
    saveUnitTestVersionsController,
    getCoverageTestSuites,
    getIntegrationHistory,
    getIntegrationVersionHistory,
    compareIntegrationVersions,
    getHistoricalWorkspaceVersion,
    getBeforeAfterComparison,
    getSourceFileDiff,
    getSystemTestSummary,
    getSystemTestScenarios,
    getSystemTestEvidence,
    runSystemTestCoverage,
    saveAiSystemTest,
    generateColdStartSystemTestsController,
    getSystemGenerationStatusController,
    cancelSystemGenerationController,
    getSystemTestFileContent,
    updateSystemTestFileContent,
    runSingleSystemTest,
    optimizeSystemTestController,
    getIntegrationDetectionController,
    generateIntegrationTestsController,
    regenerateIntegrationScenarioController,
    updateIntegrationScenarioController,
    applyIntegrationTestsController,
    installIntegrationDependenciesController,
    installMissingDependencyController,
    getUnifiedQualityDashboardController,
    getUnifiedTestRunInspectionController,
    getSimulationSources,
    getSimulationTrace,
    getSuitesReadinessController,
    confirmBatchSystemScenariosController,
    getUnitTestCaseController,
    addUnitTestCaseController,
    updateUnitTestCaseController,
    deleteUnitTestCaseController,
    bulkDeleteUnitTestCasesController,
    aiFixUnitTestCaseController,
    getSystemTestCaseController,
    addSystemTestCaseController,
    updateSystemTestCaseController,
    deleteSystemTestCaseController,
    bulkDeleteSystemTestCasesController,
    aiFixSystemTestCaseController,
    getIntegrationSimulationTraceController,
    bulkDeleteIntegrationScenarios,
    triggerUnitScan,
    triggerIntegrationScan,
} from "../controllers/coverage.controller.js";

const router = express.Router();
router.use(authMiddleware, enforceProjectEndpointPolicy('coverage'));

// Unified Quality Overview Dashboard (Single-Project Multi-Layer Aggregation)
router.get("/:snapshotId/unified-dashboard", authMiddleware, getUnifiedQualityDashboardController);
router.get("/:snapshotId/unified-dashboard/runs/:runId", authMiddleware, getUnifiedTestRunInspectionController);
router.get("/:snapshotId/suites-readiness", authMiddleware, getSuitesReadinessController);
router.post("/:snapshotId/system/scenarios/confirm-batch", authMiddleware, confirmBatchSystemScenariosController);

// GET /api/coverage/:snapshotId/summary — fetch coverage summary result
router.get("/:snapshotId/summary", authMiddleware, getCoverageSummary);
router.get("/:snapshotId/system/summary", authMiddleware, getSystemTestSummary);
router.get("/:snapshotId/system/scenarios", authMiddleware, getSystemTestScenarios);
router.get("/:snapshotId/system/scenarios/:scenarioId/evidence", authMiddleware, getSystemTestEvidence);
router.post("/:snapshotId/system/run", authMiddleware, runSystemTestCoverage);
router.post("/:snapshotId/system/save-ai-test", authMiddleware, saveAiSystemTest);
router.get("/:snapshotId/system/generate-tests/status", authMiddleware, getSystemGenerationStatusController);
router.get("/:snapshotId/system/test-plans", authMiddleware, getSystemTestPlansController);
router.post("/:snapshotId/system/generate-tests", authMiddleware, generateColdStartSystemTestsController);
router.delete("/:snapshotId/system/generate-tests", authMiddleware, cancelSystemGenerationController);
router.get("/:snapshotId/frameworks", authMiddleware, getCoverageFrameworks);

// Phase 5: Test Editor & AI Coverage Booster
router.get("/:snapshotId/system/tests/content", authMiddleware, getSystemTestFileContent);
router.put("/:snapshotId/system/tests/content", authMiddleware, updateSystemTestFileContent);
router.post("/:snapshotId/system/tests/run-single", authMiddleware, runSingleSystemTest);
router.post("/:snapshotId/system/optimize-test", authMiddleware, optimizeSystemTestController);

// System test case CRUD & AI Fix routes (Integration-aligned Cockpit operations)
router.get("/:snapshotId/system/test-case", authMiddleware, getSystemTestCaseController);
router.post("/:snapshotId/system/test-case", authMiddleware, addSystemTestCaseController);
router.put("/:snapshotId/system/test-case", authMiddleware, updateSystemTestCaseController);
router.delete("/:snapshotId/system/test-case", authMiddleware, deleteSystemTestCaseController);
router.post("/:snapshotId/system/test-cases/bulk-delete", authMiddleware, bulkDeleteSystemTestCasesController);
router.post("/:snapshotId/system/test-case/ai-fix", authMiddleware, aiFixSystemTestCaseController);

// GET /api/coverage/:snapshotId/files — fetch CoverageFile list
// Query: ?sortBy=filePath|linesPct|branchesPct|funcsPct|stmtsPct&order=asc|desc&page=1&limit=50
router.get("/:snapshotId/files", authMiddleware, getCoverageFiles);

// GET /api/coverage/:snapshotId/file-coverage — fetch line-by-line coverage & assertion failures
router.get("/:snapshotId/file-coverage", authMiddleware, getFileCoverage);

// POST /api/coverage/:snapshotId/suggest-testcase — suggest AI unit testcases for source file
router.post("/:snapshotId/suggest-testcase", authMiddleware, suggestUnitTestcase);

// POST /api/coverage/:snapshotId/suggest-testcase-all — suggest AI unit testcases for all candidate business logic files
router.post("/:snapshotId/suggest-testcase-all", authMiddleware, suggestUnitTestcaseAll);

// POST /api/coverage/:snapshotId/apply-suggestion — write testcase to disk, rerun test, collect new coverage
router.post("/:snapshotId/apply-suggestion", authMiddleware, applySuggestion);
router.post("/:snapshotId/apply-test-suggestion", authMiddleware, applySuggestion);
router.post("/:snapshotId/apply-all-test-suggestions", authMiddleware, applySuggestion);

// Unit test environment variable detection & workspace persistence routes (Non-blocking stubs under R1 zero-.env architecture)
router.get("/:snapshotId/unit/env-check", authMiddleware, (req, res) => res.status(200).json({ success: true, data: { requiresPrompt: false, missingRequired: [], detectedVariables: [], existingVariables: {} } }));
router.post("/:snapshotId/unit/env", authMiddleware, (req, res) => res.status(200).json({ success: true, message: "Hermetic in-memory mocks active." }));

// Unit test versioning & rollback routes
router.get("/:snapshotId/unit-test-versions", authMiddleware, getUnitTestVersionsController);
router.post("/:snapshotId/unit-test-versions/switch", authMiddleware, switchUnitTestVersionController);
router.post("/:snapshotId/unit-test-versions/save", authMiddleware, saveUnitTestVersionsController);

// Unit test execution simulation routes
router.get("/:snapshotId/simulation/sources", authMiddleware, getSimulationSources);
router.post("/:snapshotId/simulation/trace", authMiddleware, getSimulationTrace);

// Unit test case CRUD & AI Fix routes (Integration-aligned Cockpit operations)
router.get("/:snapshotId/unit/test-case", authMiddleware, getUnitTestCaseController);
router.post("/:snapshotId/unit/test-case", authMiddleware, addUnitTestCaseController);
router.put("/:snapshotId/unit/test-case", authMiddleware, updateUnitTestCaseController);
router.delete("/:snapshotId/unit/test-case", authMiddleware, deleteUnitTestCaseController);
router.post("/:snapshotId/unit/test-cases/bulk-delete", authMiddleware, bulkDeleteUnitTestCasesController);
router.post("/:snapshotId/unit/test-case/ai-fix", authMiddleware, aiFixUnitTestCaseController);

// POST /api/coverage/:snapshotId/run — trigger pipeline INSTALL_DEPS → RUN_TESTS
router.post("/:snapshotId/run", authMiddleware, runCoverage);

router.post("/:snapshotId/integration/run", authMiddleware, runSupertestCoverage);
router.post("/:snapshotId/integration/scan", authMiddleware, triggerIntegrationScan);
router.post("/:snapshotId/unit/scan", authMiddleware, triggerUnitScan);
router.post("/:snapshotId/supertest/run", authMiddleware, runSupertestCoverage);
router.post("/:snapshotId/:coverageType/run", authMiddleware, runCoverageByType);

// POST /api/coverage/:snapshotId/install-dependency — install missing external npm package & rerun tests
router.post("/:snapshotId/install-dependency", authMiddleware, installMissingDependencyController);

// GET /api/coverage/:snapshotId/functions — fetch CoverageFunction list
// Query: ?filePath=<filter>&sortBy=functionName|filePath|hit|startLine&order=asc|desc&page=1&limit=50
router.get("/:snapshotId/functions", authMiddleware, getCoverageFunctions);

router.get("/:snapshotId/test-execution", authMiddleware, getTestExecution);

// Integration Workspace (Phase 1)
router.get("/:snapshotId/integration/detection", authMiddleware, getIntegrationDetectionController);
router.get("/:snapshotId/integration/frameworks", authMiddleware, getIntegrationDetectionController);
router.post("/:snapshotId/integration/run", authMiddleware, runSupertestCoverage);
router.post("/:snapshotId/integration/generate-tests", authMiddleware, generateIntegrationTestsController);
router.post("/:snapshotId/integration/regenerate-scenario", authMiddleware, regenerateIntegrationScenarioController);
router.post("/:snapshotId/integration/scenarios/bulk-delete", authMiddleware, bulkDeleteIntegrationScenarios);
router.put("/:snapshotId/integration/scenarios/:scenarioId", authMiddleware, updateIntegrationScenarioController);
router.post("/:snapshotId/integration/apply-tests", authMiddleware, applyIntegrationTestsController);
router.post("/:snapshotId/integration/install-dependencies", authMiddleware, installIntegrationDependenciesController);
router.post("/:snapshotId/integration/simulation/trace", authMiddleware, getIntegrationSimulationTraceController);
router.get("/:snapshotId/integration/workspace", authMiddleware, getIntegrationWorkspace);
router.post("/:snapshotId/integration/approve", authMiddleware, approveIntegrationTests);
router.get("/:snapshotId/test-suites", authMiddleware, getCoverageTestSuites);

// Integration Workspace (Phase 2 & 3: History & Provenance)
router.get("/:snapshotId/integration/history", authMiddleware, getIntegrationHistory);
router.get("/:snapshotId/integration/version-history", authMiddleware, getIntegrationVersionHistory);
router.get("/:snapshotId/integration/version-compare", authMiddleware, compareIntegrationVersions);
router.get("/:snapshotId/integration/version/:versionId", authMiddleware, getHistoricalWorkspaceVersion);

// Before/After Comparison & Quality Analysis (Phase 4)
router.get("/project/:projectId/comparison", authMiddleware, getBeforeAfterComparison);
router.get("/project/:projectId/comparison/source-file", authMiddleware, getSourceFileDiff);

// Integration Workspace (Phase 3)
import {
    updateScenario,
    addScenario,
    deleteScenario,
    toggleScenario,
    regenerateScenario,
    getScenario
} from "../controllers/coverage.controller.js";

router.get("/:snapshotId/integration/ai-test/:aiTestId/scenario/:scenarioId", authMiddleware, getScenario);
router.put("/:snapshotId/integration/ai-test/:aiTestId/scenario/:scenarioId", authMiddleware, updateScenario);
router.post("/:snapshotId/integration/ai-test/:aiTestId/scenario", authMiddleware, addScenario);
router.delete("/:snapshotId/integration/ai-test/:aiTestId/scenario/:scenarioId", authMiddleware, deleteScenario);
router.patch("/:snapshotId/integration/ai-test/:aiTestId/scenario/:scenarioId/toggle", authMiddleware, toggleScenario);
router.post("/:snapshotId/integration/ai-test/:aiTestId/scenario/:scenarioId/regenerate", authMiddleware, regenerateScenario);

export default router;
