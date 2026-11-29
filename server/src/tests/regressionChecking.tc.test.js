import { jest } from "@jest/globals";
import fs from "fs";
import os from "os";
import path from "path";

// Mock Prisma, Queue (including getQueueRuntimeTelemetry), Socket, and ProjectAccess
const mockPrisma = {
    project: { findUnique: jest.fn() },
    projectSnapshot: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn() },
    job: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn() },
    testRun: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn() },
    aiTest: { findMany: jest.fn() },
    projectStructureAnalysis: { findUnique: jest.fn() },
    coverageSummary: { findUnique: jest.fn() },
    systemSuiteVersion: { findFirst: jest.fn(), findUnique: jest.fn(), findMany: jest.fn() },
    systemTestBlob: { findUnique: jest.fn() },
};

const mockResolveProjectAccess = jest.fn();
const mockResolveSnapshotAccess = jest.fn();
const mockBuildPortfolioOverview = jest.fn();

jest.unstable_mockModule("../config/prisma.js", () => ({ default: mockPrisma }));
jest.unstable_mockModule("../services/projectAccess.service.js", () => ({
    resolveProjectAccess: mockResolveProjectAccess,
    resolveSnapshotAccess: mockResolveSnapshotAccess,
    membershipWhere: jest.fn((userId) => ({ ownerId: userId })),
    withProjectGuard: jest.fn((_ctx, fn) => fn(mockPrisma, { project: {} })),
}));
jest.unstable_mockModule("../services/queue.service.js", () => ({
    addJobToQueue: jest.fn(),
    removeJobFromQueue: jest.fn(),
    getQueueRuntimeTelemetry: jest.fn().mockResolvedValue({}),
}));
jest.unstable_mockModule("../services/socket.service.js", () => ({
    emitJobProgress: jest.fn(),
    emitJobCompleted: jest.fn(),
    emitJobFailed: jest.fn(),
    emitJobCancelled: jest.fn(),
}));
jest.unstable_mockModule("../services/portfolioDashboard.service.js", () => ({
    buildPortfolioOverview: mockBuildPortfolioOverview,
    invalidatePortfolioCache: jest.fn(),
}));

const {
    computeLineDiff,
    isPathExcluded,
    scanSourceDirectory,
    compareSourceCodeService,
    getSourceFileDiffService,
    categorizeScenario,
    detectTestAnomalies,
    compareEndpointCoverageDetailed,
    generateComparisonConclusions,
    generateActionableFindings,
    getBeforeAfterComparisonService,
} = await import("../services/comparison.service.js");

const {
    compareEndpointInventories,
    compareTestSuites,
    compareTestRuns,
    calculateOperationCounters,
    archiveVersionArtifact,
    getArchivedVersionArtifact,
    getIntegrationVersionHistoryService,
    compareVersionsService,
    getHistoricalWorkspaceVersionService,
} = await import("../services/integrationVersionHistory.service.js");

const { evaluateSystemImprovement } = await import("../services/systemImprovementPolicy.service.js");
const { compareSystemSuiteVersions } = await import("../services/systemSuiteVersion.service.js");
const { buildCausalTrendSeries } = await import("../services/unifiedQualityDashboard.service.js");
const { compareProjectsController } = await import("../controllers/portfolio.controller.js");

const makeRes = () => {
    const res = { statusCode: 200, body: null };
    res.status = jest.fn((code) => { res.statusCode = code; return res; });
    res.json = jest.fn((payload) => { res.body = payload; return res; });
    return res;
};

describe("TC_REG_01..TC_REG_19 — Regression Checking & APIs Deep Verification", () => {
    let tmpBase;
    let snapADir;
    let snapBDir;
    let victimDir;

    beforeAll(() => {
        tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "covai-tc-reg-"));
        snapADir = path.join(tmpBase, "snapA");
        snapBDir = path.join(tmpBase, "snapB");
        victimDir = path.join(tmpBase, "victimSnap");

        // Snapshot A files
        fs.mkdirSync(path.join(snapADir, "src"), { recursive: true });
        fs.mkdirSync(path.join(snapADir, "node_modules", "pkg"), { recursive: true });
        fs.mkdirSync(path.join(snapADir, ".covai-temp", "versions"), { recursive: true });
        fs.writeFileSync(path.join(snapADir, "src", "auth.js"), "export function login() {\n  return true;\n}\n");
        fs.writeFileSync(path.join(snapADir, "src", "legacy.js"), "export const old = 1;\n");
        fs.writeFileSync(path.join(snapADir, "node_modules", "pkg", "index.js"), "module.exports = 1;");
        fs.writeFileSync(path.join(snapADir, ".covai-temp", "temp.log"), "noise");
        fs.writeFileSync(path.join(snapADir, "package.json"), JSON.stringify({ name: "secret-pkg", data: { leaked: true } }));

        // Snapshot B files (auth.js modified, legacy.js deleted, orders.js added, package.json unchanged)
        fs.mkdirSync(path.join(snapBDir, "src"), { recursive: true });
        fs.mkdirSync(path.join(snapBDir, "dist"), { recursive: true });
        fs.writeFileSync(path.join(snapBDir, "src", "auth.js"), "export function login(user) {\n  if (!user) return false;\n  return true;\n}\n");
        fs.writeFileSync(path.join(snapBDir, "src", "orders.js"), "export function createOrder() { return { id: 1 }; }\n");
        fs.writeFileSync(path.join(snapBDir, "package.json"), JSON.stringify({ name: "secret-pkg", data: { leaked: true } }));
        fs.writeFileSync(path.join(snapBDir, "dist", "bundle.js"), "// built");

        // Victim project snapshot (separate project!)
        fs.mkdirSync(path.join(victimDir, "src"), { recursive: true });
        fs.writeFileSync(path.join(victimDir, "src", "secret.js"), "export const TOP_SECRET = 'PROJECT_B_CONFIDENTIAL';\n");
    });

    afterAll(() => {
        fs.rmSync(tmpBase, { recursive: true, force: true });
    });

    beforeEach(() => {
        jest.clearAllMocks();
        mockPrisma.coverageSummary.findUnique.mockResolvedValue(null);
        mockPrisma.aiTest.findMany.mockResolvedValue([]);
        mockPrisma.projectStructureAnalysis.findUnique.mockResolvedValue(null);
        mockPrisma.job.findFirst.mockResolvedValue(null);
    });

    test("TC_REG_01: Auto-compare 2 distinct snapshots across 3 dimensions (Code, Test Suite, Execution Outcomes)", async () => {
        mockPrisma.project.findUnique.mockResolvedValue({ id: "proj-1", ownerId: "user-1" });
        mockPrisma.projectSnapshot.findMany.mockResolvedValue([
            { id: "snap-B", projectId: "proj-1", rootDir: snapBDir, commitSha: "bbb2222", createdAt: new Date("2026-11-29T10:00:00Z") },
            { id: "snap-A", projectId: "proj-1", rootDir: snapADir, commitSha: "aaa1111", createdAt: new Date("2026-11-28T10:00:00Z") },
        ]);
        mockPrisma.projectSnapshot.findUnique.mockImplementation(({ where }) => {
            if (where.id === "snap-A") return Promise.resolve({ id: "snap-A", projectId: "proj-1", rootDir: snapADir, commitSha: "aaa1111", source: "ZIP" });
            if (where.id === "snap-B") return Promise.resolve({ id: "snap-B", projectId: "proj-1", rootDir: snapBDir, commitSha: "bbb2222", source: "ZIP" });
            return Promise.resolve(null);
        });
        mockPrisma.projectStructureAnalysis.findUnique.mockImplementation(({ where }) => {
            if (where.snapshotId === "snap-A") {
                return Promise.resolve({ resultJson: JSON.stringify({ endpoints: [{ method: "POST", path: "/api/login" }] }) });
            }
            return Promise.resolve({ resultJson: JSON.stringify({ endpoints: [{ method: "POST", path: "/api/login" }, { method: "POST", path: "/api/orders" }] }) });
        });
        mockPrisma.testRun.findFirst.mockImplementation(({ where }) => {
            if (where.snapshotId === "snap-A") {
                return Promise.resolve({
                    id: "run-A", snapshotId: "snap-A", status: "PASSED", totalTests: 2, passedTests: 2, failedTests: 0,
                    durationMs: 1200, coverageLinesPct: 80.0,
                    scenarios: [
                        { testName: "login succeeds", suiteName: "Auth", testFile: "tests/auth.test.js", status: "PASSED", durationMs: 400 },
                        { testName: "logout clears session", suiteName: "Auth", testFile: "tests/auth.test.js", status: "PASSED", durationMs: 300 },
                    ],
                });
            }
            return Promise.resolve({
                id: "run-B", snapshotId: "snap-B", status: "FAILED", totalTests: 2, passedTests: 1, failedTests: 1,
                durationMs: 1500, coverageLinesPct: 75.5,
                scenarios: [
                    { testName: "login succeeds", suiteName: "Auth", testFile: "tests/auth.test.js", status: "FAILED", durationMs: 500, error: "Expected 200 got 401" },
                    { testName: "logout clears session", suiteName: "Auth", testFile: "tests/auth.test.js", status: "PASSED", durationMs: 320 },
                ],
            });
        });

        const res = await getBeforeAfterComparisonService({ projectId: "proj-1", userId: "user-1" });

        expect(res.comparisonMode).toBe("PROJECT_VERSION_DIFF");
        expect(res.isSameSnapshot).toBe(false);
        expect(res.projectCodeComparison.status).toBe("SOURCE_CHANGED");
        expect(res.projectCodeComparison.newCount).toBe(1);
        expect(res.projectCodeComparison.modifiedCount).toBe(1);
        expect(res.projectCodeComparison.deletedCount).toBe(1);
        expect(res.executionOutcomesComparison.comparisonAvailable).toBe(true);
        expect(res.executionOutcomesComparison.scenarioTransitions.regressions).toHaveLength(1);
        expect(res.executionOutcomesComparison.scenarioTransitions.stablePass).toHaveLength(1);
        expect(res.executionOutcomesComparison.coverageArtifactDiff.deltaLinesPct).toBe(-4.5);
        expect(res.conclusions.runtimeStatus).toBe("RUNTIME_REGRESSION_DETECTED");
        expect(res.conclusions.hasRegressions).toBe(true);
        expect(res.actionableFindings.some((f) => f.id === "runtime-regressions" && f.severity === "CRITICAL")).toBe(true);
    });

    test("TC_REG_02: Same-snapshot run diff when project has 1 snapshot and 2+ runs", async () => {
        mockPrisma.project.findUnique.mockResolvedValue({ id: "proj-1", ownerId: "user-1" });
        mockPrisma.projectSnapshot.findMany.mockResolvedValue([
            { id: "snap-A", projectId: "proj-1", rootDir: snapADir, commitSha: "aaa1111" },
        ]);
        mockPrisma.projectSnapshot.findUnique.mockResolvedValue({ id: "snap-A", projectId: "proj-1", rootDir: snapADir, commitSha: "aaa1111", source: "ZIP" });
        mockPrisma.testRun.findMany.mockResolvedValue([
            {
                id: "run-2", snapshotId: "snap-A", status: "PASSED", totalTests: 1, passedTests: 1, failedTests: 0, durationMs: 500,
                scenarios: [{ testName: "health check", status: "PASSED", durationMs: 100 }],
            },
            {
                id: "run-1", snapshotId: "snap-A", status: "FAILED", totalTests: 1, passedTests: 0, failedTests: 1, durationMs: 600,
                scenarios: [{ testName: "health check", status: "FAILED", durationMs: 150 }],
            },
        ]);

        const res = await getBeforeAfterComparisonService({ projectId: "proj-1", userId: "user-1" });
        expect(res.comparisonMode).toBe("SAME_SNAPSHOT_RUN_DIFF");
        expect(res.isSameSnapshot).toBe(true);
        expect(res.selectionDiagnostics.isAmbiguousBaseline).toBe(true);
        expect(res.sourceDiff.status).toBe("NO_SOURCE_CODE_CHANGES");
        expect(res.conclusions.runtimeStatus).toBe("RUNTIME_IMPROVEMENT_OBSERVED");
        expect(res.executionOutcomesComparison.scenarioTransitions.fixes).toHaveLength(1);
    });

    test("TC_REG_03: Reject comparing identical TestRun against itself (baselineRunId === currentRunId)", async () => {
        mockPrisma.project.findUnique.mockResolvedValue({ id: "proj-1", ownerId: "user-1" });
        mockPrisma.projectSnapshot.findUnique.mockResolvedValue({ id: "snap-A", projectId: "proj-1", rootDir: snapADir, commitSha: "aaa1111", source: "ZIP" });
        mockPrisma.testRun.findUnique.mockResolvedValue({ id: "run-same", snapshotId: "snap-A", status: "PASSED", scenarios: [] });

        const res = await getBeforeAfterComparisonService({
            projectId: "proj-1",
            baselineSnapshotId: "snap-A",
            currentSnapshotId: "snap-A",
            baselineRunId: "run-same",
            currentRunId: "run-same",
            userId: "user-1",
        });

        expect(res.runtimeDiff.comparisonAvailable).toBe(false);
        expect(res.runtimeDiff.isSameRun).toBe(true);
        expect(res.runtimeDiff.message).toMatch(/Cannot compare a test run with itself/i);
        expect(res.conclusions.runtimeStatus).toBe("INSUFFICIENT_EVIDENCE");
    });

    test("TC_REG_04: Full scenario transition matrix (REGRESSION, FIX, STABLE_PASS, STABLE_FAIL, NEW, UNEXECUTED)", () => {
        const prev = {
            id: "r1", status: "FAILED", durationMs: 1000, coverageLinesPct: 70.0,
            scenarios: [
                { testName: "t_reg", testFile: "a.test.js", status: "PASSED", durationMs: 100 },
                { testName: "t_fix", testFile: "a.test.js", status: "FAILED", durationMs: 200 },
                { testName: "t_pass", testFile: "a.test.js", status: "PASSED", durationMs: 50 },
                { testName: "t_fail", testFile: "a.test.js", status: "FAILED", durationMs: 80 },
            ],
        };
        const curr = {
            id: "r2", status: "FAILED", durationMs: 1250, coverageLinesPct: 74.25,
            scenarios: [
                { testName: "t_reg", testFile: "a.test.js", status: "FAILED", durationMs: 180, error: "500 Internal Error" },
                { testName: "t_fix", testFile: "a.test.js", status: "PASSED", durationMs: 120 },
                { testName: "t_pass", testFile: "a.test.js", status: "PASSED", durationMs: 55 },
                { testName: "t_fail", testFile: "a.test.js", status: "FAILED", durationMs: 90 },
                { testName: "t_new", testFile: "a.test.js", status: "PASSED", durationMs: 40 },
                { testName: "t_skip", testFile: "a.test.js", status: "SKIPPED", durationMs: 0 },
            ],
        };

        const diff = compareTestRuns(prev, curr);
        expect(diff.comparisonAvailable).toBe(true);
        expect(diff.summary.regressionsCount).toBe(1);
        expect(diff.summary.fixesCount).toBe(1);
        expect(diff.summary.passToPassCount).toBe(1);
        expect(diff.summary.failToFailCount).toBe(1);
        expect(diff.summary.newTestsCount).toBe(1);
        expect(diff.summary.unexecutedTestsCount).toBe(1);
        expect(diff.coverageDelta).toBe(4.25);
        expect(diff.durationDiffMs).toBe(250);
    });

    test("TC_REG_05: Edge Case — Aborted run guards against false removal, AND genuine scenario deletion is tracked as REMOVED_EXECUTION", () => {
        const prev = {
            id: "r1", status: "PASSED",
            scenarios: [
                { testName: "keep", testFile: "a.test.js", status: "PASSED" },
                { testName: "deleted_case", testFile: "a.test.js", status: "PASSED" },
            ],
        };

        // 5a: Aborted run must classify omitted scenario as UNEXECUTED, NOT removed
        const aborted = {
            id: "r2-abort", status: "CANCELED",
            scenarios: [{ testName: "keep", testFile: "a.test.js", status: "PASSED" }],
        };
        const abortedDiff = compareTestRuns(prev, aborted);
        expect(abortedDiff.summary.removedTestsCount).toBe(0);
        expect(abortedDiff.summary.unexecutedTestsCount).toBe(1);

        // 5b: Clean PASSED run where 'deleted_case' was genuinely deleted (isGenuineRemoval: true)
        const afterDeletion = {
            id: "r2-del", status: "PASSED",
            scenarios: [{ testName: "keep", testFile: "a.test.js", status: "PASSED" }],
        };
        const deletionDiff = compareTestRuns(prev, afterDeletion, {
            isGenuineRemoval: true,
            activeScenarios: new Set(["a.test.js :: keep"]),
        });
        // Expect genuine deletion to appear in removedTestsCount (1) and NOT unexecutedTestsCount (0)
        expect(deletionDiff.summary.removedTestsCount).toBe(1);
        expect(deletionDiff.summary.unexecutedTestsCount).toBe(0);
    });

    test("TC_REG_06: Edge Case — Previously SKIPPED scenario that now FAILS must not be mislabeled UNCHANGED or dropped from totalExecuted", () => {
        const prev = {
            id: "r1", status: "PASSED",
            scenarios: [{ testName: "flaky_skip", testFile: "a.test.js", status: "SKIPPED" }],
        };
        const curr = {
            id: "r2", status: "FAILED",
            scenarios: [{ testName: "flaky_skip", testFile: "a.test.js", status: "FAILED", error: "Boom" }],
        };
        const diff = compareTestRuns(prev, curr);
        const tr = diff.transitions.find((t) => t.testName.includes("flaky_skip"));
        expect(tr).toBeDefined();
        expect(tr.transitionType).not.toBe("UNCHANGED");
        expect(diff.summary.totalExecuted).toBeGreaterThan(0);
    });

    test("TC_REG_07: Test Suite Diff, Endpoint Coverage Delta, and Test Anomaly Detection", () => {
        const endpointsA = [{ method: "GET", path: "/api/users/:id" }, { method: "POST", path: "/api/users" }];
        const endpointsB = [...endpointsA, { method: "DELETE", path: "/api/users/:id" }];
        const testsA = [
            { id: "t1", filePath: "tests/users.test.js", name: "get user", method: "GET", path: "/api/users/{id}", expectedStatus: 200, code: "expect(res.status).toBe(200); expect(res.body.id).toBe(123);" },
        ];
        const testsB = [
            ...testsA,
            { id: "t2", filePath: "tests/users.test.js", name: "get user", method: "GET", path: "/api/users/:id", expectedStatus: 200, code: "expect(res.status).toBe(200);" },
            { id: "t3", filePath: "tests/users.test.js", name: "create user", method: "POST", path: "/api/users", expectedStatus: 201, code: "expect(res.status).toBe(201); expect(res.body.name).toBe('ok');" },
            { id: "t4", filePath: "tests/ghost.test.js", name: "ghost route", method: "GET", path: "/api/nonexistent", expectedStatus: 200, code: "expect(res.status).toBe(200);" },
        ];

        const covDiff = compareEndpointCoverageDetailed(endpointsA, endpointsB, testsA, testsB);
        expect(covDiff.comparisonAvailable).toBe(true);
        expect(covDiff.metrics.endpointCoverage.baseline.covered).toBe(1);
        expect(covDiff.metrics.endpointCoverage.current.covered).toBe(2);
        expect(covDiff.endpointComparisons.find((e) => e.identity === "POST /api/users").coverageStatus).toBe("NEWLY_COVERED");
        expect(covDiff.endpointComparisons.find((e) => e.identity === "DELETE /api/users/:id").coverageStatus).toBe("UNCOVERED");

        const anomalies = detectTestAnomalies(testsB, endpointsB);
        expect(anomalies.duplicateTests).toHaveLength(1);
        expect(anomalies.weakAssertions.length).toBeGreaterThanOrEqual(1);
        expect(anomalies.unmappedTests).toHaveLength(1);
        expect(anomalies.unmappedTests[0].identity).toBe("GET /api/nonexistent");
        expect(categorizeScenario({ expectedStatus: 401 })).toBe("AUTHORIZATION");
        expect(categorizeScenario({ expectedStatus: 422 })).toBe("VALIDATION");
    });

    test("TC_REG_08: Source Diff Exclusions (node_modules, .covai-temp, dist) & >2000-line LCS Guard", () => {
        expect(isPathExcluded("node_modules/pkg/index.js")).toBe(true);
        expect(isPathExcluded(".covai-temp/versions/job.json")).toBe(true);
        expect(isPathExcluded("dist/bundle.js")).toBe(true);
        expect(isPathExcluded("src/auth.js")).toBe(false);

        const scanA = scanSourceDirectory(snapADir);
        expect([...scanA.filesMap.keys()].some((k) => k.includes("node_modules") || k.includes(".covai-temp"))).toBe(false);
        expect(scanA.filesMap.has("src/auth.js")).toBe(true);

        const bigA = Array.from({ length: 2100 }, (_, i) => `line-${i}`).join("\n");
        const bigB = Array.from({ length: 2100 }, (_, i) => `line-${i}-mod`).join("\n");
        const lcsGuard = computeLineDiff(bigA, bigB);
        expect(lcsGuard.truncated).toBe(true);
        expect(lcsGuard.deletions).toBe(2100);
        expect(lcsGuard.additions).toBe(2100);
    });

    test("TC_REG_09: Source File Line Diff returns old/new content & LCS chunks, and rejects missing params with 400", async () => {
        await expect(getSourceFileDiffService({ projectId: "proj-1" })).rejects.toMatchObject({ statusCode: 400 });

        mockPrisma.project.findUnique.mockResolvedValue({ id: "proj-1", ownerId: "user-1" });
        mockPrisma.projectSnapshot.findUnique.mockImplementation(({ where }) => {
            if (where.id === "snap-A") return Promise.resolve({ id: "snap-A", projectId: "proj-1", rootDir: snapADir, commitSha: "aaa1111", source: "ZIP" });
            if (where.id === "snap-B") return Promise.resolve({ id: "snap-B", projectId: "proj-1", rootDir: snapBDir, commitSha: "bbb2222", source: "ZIP" });
            return Promise.resolve(null);
        });

        const diff = await getSourceFileDiffService({
            projectId: "proj-1",
            baselineSnapshotId: "snap-A",
            currentSnapshotId: "snap-B",
            filePath: "src/auth.js",
            userId: "user-1",
        });

        expect(diff.existsInBaseline).toBe(true);
        expect(diff.existsInCurrent).toBe(true);
        expect(diff.diff.additions).toBeGreaterThan(0);
        expect(diff.diff.deletions).toBeGreaterThan(0);
    });

    test("TC_REG_10: Security — Path traversal in getSourceFileDiffService must return 400 Invalid file path (not swallow error as 404)", async () => {
        mockPrisma.project.findUnique.mockResolvedValue({ id: "proj-1", ownerId: "user-1" });
        mockPrisma.projectSnapshot.findUnique.mockResolvedValue({ id: "snap-A", projectId: "proj-1", rootDir: snapADir, commitSha: "aaa1111", source: "ZIP" });

        let caught;
        try {
            await getSourceFileDiffService({
                projectId: "proj-1",
                baselineSnapshotId: "snap-A",
                currentSnapshotId: "snap-A",
                filePath: "../../etc/passwd",
                userId: "user-1",
            });
        } catch (err) {
            caught = err;
        }
        expect(caught).toBeDefined();
        expect(caught.statusCode).toBe(400);
    });

    test("TC_REG_11: Security (IDOR) — getSourceFileDiffService must reject snapshots belonging to another project", async () => {
        mockPrisma.project.findUnique.mockResolvedValue({ id: "proj-A", ownerId: "attacker-1" });
        mockPrisma.projectSnapshot.findUnique.mockImplementation(({ where }) => {
            if (where.id === "snap-victim") {
                return Promise.resolve({ id: "snap-victim", projectId: "proj-VICTIM", rootDir: victimDir, commitSha: "vvv9999", source: "ZIP" });
            }
            return Promise.resolve({ id: "snap-A", projectId: "proj-A", rootDir: snapADir, commitSha: "aaa1111", source: "ZIP" });
        });

        await expect(
            getSourceFileDiffService({
                projectId: "proj-A",
                baselineSnapshotId: "snap-victim",
                currentSnapshotId: "snap-A",
                filePath: "src/secret.js",
                userId: "attacker-1",
            })
        ).rejects.toMatchObject({ statusCode: expect.any(Number) });
    });

    test("TC_REG_12: Security (IDOR) — getBeforeAfterComparisonService must reject baselineRunId belonging to another project", async () => {
        mockPrisma.project.findUnique.mockResolvedValue({ id: "proj-A", ownerId: "attacker-1" });
        mockPrisma.projectSnapshot.findUnique.mockResolvedValue({ id: "snap-A", projectId: "proj-A", rootDir: snapADir, commitSha: "aaa1111", source: "ZIP" });
        mockPrisma.testRun.findUnique.mockImplementation(({ where }) => {
            if (where.id === "run-victim") {
                return Promise.resolve({
                    id: "run-victim",
                    snapshotId: "snap-VICTIM",
                    status: "FAILED",
                    scenarios: [{ testName: "SECRET_ADMIN_FLOW", status: "FAILED", error: "Leaked secret stacktrace" }],
                });
            }
            return Promise.resolve({
                id: "run-A",
                snapshotId: "snap-A",
                status: "PASSED",
                scenarios: [{ testName: "public flow", status: "PASSED" }],
            });
        });

        const res = await getBeforeAfterComparisonService({
            projectId: "proj-A",
            baselineSnapshotId: "snap-A",
            currentSnapshotId: "snap-A",
            baselineRunId: "run-victim",
            currentRunId: "run-A",
            userId: "attacker-1",
        });

        // Must NOT leak victim run data into runtimeDiff
        expect(res.runtimeDiff?.runA?.snapshotId).not.toBe("snap-VICTIM");
        expect(JSON.stringify(res.runtimeDiff)).not.toContain("SECRET_ADMIN_FLOW");
    });

    test("TC_REG_13: Integration Version History counters deduplicate IDs and populate currentVersions pointers", async () => {
        const jobs = [
            { id: "j-ana-1", type: "ANALYSIS", status: "SUCCESS", createdAt: new Date("2026-11-28T01:00:00Z") },
            { id: "j-ana-1", type: "ANALYSIS", status: "SUCCESS", createdAt: new Date("2026-11-28T01:00:00Z") }, // duplicate ID
            { id: "j-gen-1", type: "AI_TESTS", status: "SUCCESS", createdAt: new Date("2026-11-28T02:00:00Z") },
            { id: "j-run-1", type: "SUPERTEST_COVERAGE", status: "SUCCESS", createdAt: new Date("2026-11-28T03:00:00Z") },
            { id: "j-run-2", type: "SUPERTEST_COVERAGE", status: "CANCELED", createdAt: new Date("2026-11-28T04:00:00Z") },
        ];
        const testRuns = [
            { id: "tr-1", type: "SUPERTEST", status: "PASSED", totalTests: 5, passedTests: 5, failedTests: 0, createdAt: new Date("2026-11-28T03:00:05Z"), scenarios: [] },
        ];
        const counters = calculateOperationCounters(jobs, testRuns);
        expect(counters.analyze.total).toBe(1);
        expect(counters.generate.total).toBe(1);
        expect(counters.runTests.total).toBe(3);
        expect(counters.runTests.canceled).toBe(1);

        const uniqueJobs = jobs.filter((j, idx) => idx !== 1);
        mockPrisma.projectSnapshot.findUnique.mockResolvedValue({ id: "snap-A", projectId: "proj-1", rootDir: snapADir, commitSha: "aaa1111", createdAt: new Date() });
        mockPrisma.job.findMany.mockResolvedValue(uniqueJobs);
        mockPrisma.testRun.findMany.mockResolvedValue(testRuns);

        const hist = await getIntegrationVersionHistoryService("snap-A");
        expect(hist.currentVersions.analyze.jobId).toBe("j-ana-1");
        expect(hist.currentVersions.generate.jobId).toBe("j-gen-1");
        expect(hist.currentVersions.testRun.testRunId).toBe("tr-1");
        expect(hist.timeline.length).toBe(5);
    });

    test("TC_REG_14: Endpoint Inventory Diff detects NEW/CHANGED/UNCHANGED/REMOVED and guards against failed/aborted analysis", () => {
        const prev = [
            { method: "GET", path: "/api/users/:id", handler: "getUser", file: "users.js", middlewares: ["auth"] },
            { method: "DELETE", path: "/api/users/:id", handler: "deleteUser", file: "users.js", middlewares: ["auth"] },
        ];
        const curr = [
            { method: "GET", path: "/api/users/:id", handler: "getUser", file: "users.js", middlewares: ["auth", "rateLimit"] },
            { method: "POST", path: "/api/orders", handler: "createOrder", file: "orders.js", middlewares: [] },
        ];

        const okDiff = compareEndpointInventories(prev, curr, { isCurrentSuccess: true });
        expect(okDiff.summary.newCount).toBe(1);
        expect(okDiff.summary.changedCount).toBe(1);
        expect(okDiff.summary.removedCount).toBe(1);
        expect(okDiff.summary.comparisonValid).toBe(true);

        // Failed / aborted analysis must NEVER falsely report REMOVED endpoints
        const failedDiff = compareEndpointInventories(prev, [], { isCurrentSuccess: false });
        expect(failedDiff.summary.removedCount).toBe(0);
        expect(failedDiff.summary.comparisonValid).toBe(false);
        expect(failedDiff.endpoints.filter((e) => e.diffStatus === "REMOVED")).toHaveLength(0);
    });

    test("TC_REG_15: Security — getHistoricalWorkspaceVersionService rejects path-traversal versionId and cross-snapshot records", async () => {
        // 15a: Valid archived artifact works read-only
        archiveVersionArtifact(snapADir, "job-valid-1", "ANALYZE", { endpoints: [{ method: "GET", path: "/health" }] });
        mockPrisma.projectSnapshot.findUnique.mockResolvedValue({ id: "snap-A", projectId: "proj-1", rootDir: snapADir });
        mockPrisma.job.findUnique.mockResolvedValue(null);
        mockPrisma.testRun.findUnique.mockResolvedValue(null);

        const valid = await getHistoricalWorkspaceVersionService("snap-A", "job-valid-1", "ANALYZE");
        expect(valid.isReadOnly).toBe(true);
        expect(valid.source).toBe("ARCHIVED_DISK_ARTIFACT");

        // 15b: Path traversal versionId ('../../package') must NOT read snapA/package.json!
        await expect(
            getHistoricalWorkspaceVersionService("snap-A", "../../package", "ANALYZE")
        ).rejects.toMatchObject({ statusCode: expect.any(Number) });

        // 15c: Cross-snapshot TestRun ID must NOT be returned for snap-A!
        mockPrisma.testRun.findUnique.mockResolvedValue({
            id: "tr-other-snap",
            snapshotId: "snap-OTHER-PROJECT",
            status: "PASSED",
            scenarios: [{ testName: "PRIVATE_TEST" }],
        });
        await expect(
            getHistoricalWorkspaceVersionService("snap-A", "tr-other-snap", "RUN_TESTS")
        ).rejects.toMatchObject({ statusCode: expect.any(Number) });
    });

    test("TC_REG_16: System Test Improvement Regression Gate (evaluateSystemImprovement)", () => {
        const makeReport = ({ status = "passed", linesCov = 50, total = 100, extraScenario = null, runsCount = 2 } = {}) => {
            const scenarios = [{ testFile: "e2e/auth.spec.ts", title: "logs in", status }];
            if (extraScenario) scenarios.push(extraScenario);
            const run = {
                testRun: {
                    status: scenarios.every((s) => s.status === "passed") ? "PASSED" : "FAILED",
                    skippedTests: 0,
                    flakyTests: 0,
                    scenarios,
                },
            };
            const runs = Array.from({ length: runsCount }, () => run);
            return {
                sourceHash: "src-1",
                testHash: "test-1",
                scopeHash: "scope-1",
                configHash: "cfg-1",
                runtimeHash: "rt-1",
                stability: { runs: runsCount, passedRuns: runs.filter((r) => r.testRun.status === "PASSED").length },
                runs,
                coverage: {
                    tiers: {
                        frontend: {
                            status: "MEASURED",
                            counters: {
                                lines: { covered: linesCov, total, pct: (linesCov / total) * 100 },
                                branches: { covered: 20, total: 50, pct: 40 },
                                functions: { covered: 10, total: 20, pct: 50 },
                                statements: { covered: linesCov, total, pct: (linesCov / total) * 100 },
                            },
                        },
                        backend: { status: "NOT_MEASURED" },
                    },
                },
                requirements: { criteria: [] },
            };
        };

        const baseline = makeReport({ linesCov: 50 });
        const improved = makeReport({ linesCov: 65, extraScenario: { testFile: "e2e/cart.spec.ts", title: "adds item", status: "passed" } });
        const regressed = makeReport({ status: "failed", linesCov: 70 });
        const covDropped = makeReport({ linesCov: 40 });
        const noGain = makeReport({ linesCov: 50 });
        const unstable = makeReport({ linesCov: 65, runsCount: 1 });

        expect(evaluateSystemImprovement({ baseline, candidate: improved })).toMatchObject({ accepted: true, state: "VERIFIED_IMPROVEMENT" });
        expect(evaluateSystemImprovement({ baseline, candidate: regressed })).toMatchObject({ accepted: false, reasonCode: "CANDIDATE_NOT_STABLE" });
        expect(evaluateSystemImprovement({ baseline, candidate: covDropped })).toMatchObject({ accepted: false, reasonCode: "COVERAGE_REGRESSION", coverageRegression: true });
        expect(evaluateSystemImprovement({ baseline, candidate: noGain })).toMatchObject({ accepted: false, reasonCode: "NO_COVERAGE_GAIN", state: "NO_MEASURED_IMPROVEMENT" });
        expect(evaluateSystemImprovement({ baseline, candidate: unstable })).toMatchObject({ accepted: false, reasonCode: "CANDIDATE_NOT_STABLE" });

        // Missing original passing scenario while candidate itself passes -> SCENARIO_REGRESSION
        const droppedOrig = makeReport({ linesCov: 65 });
        droppedOrig.runs.forEach((r) => { r.testRun.scenarios = [{ testFile: "e2e/other.spec.ts", title: "other", status: "passed" }]; });
        expect(evaluateSystemImprovement({ baseline, candidate: droppedOrig })).toMatchObject({ accepted: false, reasonCode: "SCENARIO_REGRESSION", regression: true });
    });

    test("TC_REG_17: System Suite Version Compare computes file/scenario diffs and measurement comparability", async () => {
        mockResolveSnapshotAccess.mockResolvedValue({ snapshot: { id: "snap-1" }, project: { id: "proj-1" } });
        mockPrisma.systemSuiteVersion.findFirst.mockImplementation(({ where }) => {
            if (where.id === "v1") {
                return Promise.resolve({
                    id: "v1", snapshotId: "snap-1", sourceHash: "src-h1", configHash: "cfg-h1",
                    manifestJson: [{ path: "e2e/login.spec.ts", sha256: "sha-1" }],
                    scenarioSnapshotJson: [{ filePath: "e2e/login.spec.ts", title: "logs in", flowJson: {}, inputJson: {}, expectedJson: {}, criterionIds: [], reviewState: "APPROVED" }],
                });
            }
            if (where.id === "v2") {
                return Promise.resolve({
                    id: "v2", snapshotId: "snap-1", sourceHash: "src-h1", configHash: "cfg-h1",
                    manifestJson: [{ path: "e2e/login.spec.ts", sha256: "sha-2" }, { path: "e2e/cart.spec.ts", sha256: "sha-3" }],
                    scenarioSnapshotJson: [
                        { filePath: "e2e/login.spec.ts", title: "logs in", flowJson: { updated: true }, inputJson: {}, expectedJson: {}, criterionIds: [], reviewState: "APPROVED" },
                        { filePath: "e2e/cart.spec.ts", title: "checkout", flowJson: {}, inputJson: {}, expectedJson: {}, criterionIds: [], reviewState: "APPROVED" },
                    ],
                });
            }
            return Promise.resolve(null);
        });
        mockPrisma.systemTestBlob.findUnique.mockImplementation(({ where }) => Promise.resolve({ sha256: where.sha256, content: `// blob ${where.sha256}` }));

        const cmp = await compareSystemSuiteVersions({ snapshotId: "snap-1", from: "v1", to: "v2", userId: "u1", db: mockPrisma });
        expect(cmp.canCompareMeasurements).toBe(true);
        expect(cmp.files).toHaveLength(2);
        expect(cmp.files.find((f) => f.path === "e2e/login.spec.ts").status).toBe("MODIFIED");
        expect(cmp.files.find((f) => f.path === "e2e/cart.spec.ts").status).toBe("ADDED");
        expect(cmp.scenarios).toHaveLength(2);

        await expect(compareSystemSuiteVersions({ snapshotId: "snap-1", from: "v1", to: "missing", userId: "u1", db: mockPrisma })).rejects.toMatchObject({ statusCode: 404 });
    });

    test("TC_REG_18: Causal Trend Series excludes canceled & empty runs without look-ahead leakage", () => {
        const series = buildCausalTrendSeries({
            snapshotId: "snap-1",
            // combinedHistoricalRuns is ordered newest -> oldest (service reverses it)
            combinedHistoricalRuns: [
                { id: "r4", type: "JEST", status: "PASSED", totalTests: 10, passedTests: 10, failedTests: 0, coverageLinesPct: 85, createdAt: "2026-11-28T04:00:00Z", snapshotId: "snap-1" },
                { id: "r3-empty", type: "JEST", status: "FAILED", totalTests: 0, passedTests: 0, failedTests: 0, coverageLinesPct: null, createdAt: "2026-11-28T03:00:00Z", snapshotId: "snap-1" },
                { id: "r2-cancel", type: "JEST", status: "CANCELED", totalTests: 0, passedTests: 0, failedTests: 0, coverageLinesPct: 0, createdAt: "2026-11-28T02:00:00Z", snapshotId: "snap-1" },
                { id: "r1", type: "JEST", status: "PASSED", totalTests: 10, passedTests: 8, failedTests: 2, coverageLinesPct: 60, createdAt: "2026-11-28T01:00:00Z", snapshotId: "snap-1" },
            ],
            unitLinesPct: 85,
            epCovPct: 0,
            sysFlowCoveragePct: 0,
            latestUnitRunId: "r4",
            latestIntRunId: null,
            latestSysRunId: null,
        });

        expect(series).toHaveLength(2);
        expect(series[0].unitCoverage).toBe(60);
        expect(series[1].unitCoverage).toBe(85);
    });

    test("TC_REG_19: Multi-Project Portfolio Compare API enforces auth, required projectIds, 3-project cap, and isolation", async () => {
        // 19a: Unauth -> 401
        const res401 = makeRes();
        await compareProjectsController({ user: null, query: { projectIds: "p1,p2" } }, res401);
        expect(res401.statusCode).toBe(401);

        // 19b: Missing projectIds -> 400
        const res400 = makeRes();
        await compareProjectsController({ user: { id: "u1" }, query: {} }, res400);
        expect(res400.statusCode).toBe(400);

        // 19c: Valid 4 IDs -> capped to max 3 & returns 5-axis radar
        mockBuildPortfolioOverview.mockResolvedValue({
            projects: ["p1", "p2", "p3", "p4"].map((id, i) => ({
                id,
                name: `Proj ${i + 1}`,
                passRatePct: 90 - i * 5,
                timeRoi: { efficiencyScore: 80 },
                pillars: {
                    unit: { coveragePct: 80 + i },
                    integration: { coveragePct: 70 + i },
                    system: { coveragePct: 60 + i },
                },
            })),
        });
        const res200 = makeRes();
        await compareProjectsController({ user: { id: "u1" }, query: { projectIds: "p1,p2,p3,p4" } }, res200);
        expect(res200.statusCode).toBe(200);
        expect(res200.body.data.projects).toHaveLength(3);
        expect(res200.body.data.radar.axes).toHaveLength(5);
        expect(res200.body.data.radar.series).toHaveLength(3);

        // 19d: Non-existent / unauthorized project IDs -> 404
        const res404 = makeRes();
        await compareProjectsController({ user: { id: "u1" }, query: { projectIds: "secret-other-user-proj" } }, res404);
        expect(res404.statusCode).toBe(404);
    });
});
