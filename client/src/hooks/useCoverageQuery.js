import { useQuery } from "@tanstack/react-query";
import {
  getCoverageFiles,
  getCoverageFrameworks,
  getCoverageFunctions,
  getCoverageSummary,
  getCoverageTestSuites,
  getTestExecution,
  getFileCoverage,
  getIntegrationWorkspace,
} from "../services/coverage.service.js";
import {
  getProjectCfgApi,
  getProjectsApi,
  getProjectTreeApi,
} from "../services/project.service.js";
import { queryClient } from "../lib/queryClient.js";
import { useAuth } from "./useAuth.js";

const backgroundCoverageLoads = new Map();

async function loadAllCoveragePages(loadPage, { concurrency = 4 } = {}) {
  const firstResponse = await loadPage(1);
  const firstData = firstResponse?.data || firstResponse || {};
  const isFunctionPage = Array.isArray(firstData.functions);
  const rows = isFunctionPage
    ? [...firstData.functions]
    : Array.isArray(firstData.files)
      ? [...firstData.files]
      : [];
  const rowKey = (row) =>
    isFunctionPage
      ? String(
          row?.id ||
            `${row?.filePath || ""}::${row?.functionName || ""}::${row?.startLine || ""}`,
        )
      : String(row?.filePath || row?.id || "");
  const seenRows = new Set(rows.map(rowKey).filter(Boolean));
  const totalPages = Math.max(1, Number(firstData.pagination?.totalPages || 1));
  if (totalPages <= 1)
    return {
      ...firstResponse,
      data: {
        ...firstData,
        [Array.isArray(firstData.functions) ? "functions" : "files"]: rows,
      },
    };

  for (let start = 2; start <= totalPages; start += concurrency) {
    const pages = Array.from(
      { length: Math.min(concurrency, totalPages - start + 1) },
      (_, index) => start + index,
    );
    const responses = await Promise.all(
      pages.map((page) =>
        loadPage(page).catch((error) => {
          console.warn(
            `[useCoverageQuery] Failed to load coverage page ${page}:`,
            error,
          );
          return null;
        }),
      ),
    );
    for (const response of responses) {
      const data = response?.data || response;
      const pageRows = Array.isArray(data?.functions)
        ? data.functions
        : Array.isArray(data?.files)
          ? data.files
          : [];
      for (const row of pageRows) {
        const key = rowKey(row);
        if (!key || seenRows.has(key)) continue;
        seenRows.add(key);
        rows.push(row);
      }
    }
  }

  const field = isFunctionPage ? "functions" : "files";
  return { ...firstResponse, data: { ...firstData, [field]: rows } };
}

/**
 * Fetch all coverage data for a given snapshot and coverage type in parallel.
 */
export async function fetchCoverageDashboardData({
  snapshotId,
  type,
  projectId,
  inventoryMode = "all",
}) {
  if (!snapshotId) return null;

  const loadAll = inventoryMode === "all";
  // The first dashboard response must stay small enough to render immediately.
  // A second bounded request fills the complete inventory in the background.
  const fetchFiles = () => {
    if (type === "unit") {
      const loadPage = (page) =>
        getCoverageFiles(snapshotId, {
          page,
          sortBy: "linesPct",
          order: "asc",
          limit: loadAll ? 200 : 50,
          type,
          skipAutoScan: true,
        });
      return loadAll
        ? loadAllCoveragePages(loadPage, { concurrency: 4 })
        : loadPage(1);
    }
    const loadPage = (page) =>
      getCoverageFiles(snapshotId, {
        page,
        sortBy: "linesPct",
        order: "asc",
        limit: loadAll ? 1000 : 100,
        type,
      });
    return loadAll ? loadAllCoveragePages(loadPage) : loadPage(1);
  };

  const promises = [
    getCoverageSummary(snapshotId, type).catch(() => ({ data: null })),
    fetchFiles().catch(() => ({ data: { files: [] } })),
    getTestExecution(snapshotId).catch(() => ({ data: {} })),
    getCoverageFrameworks(snapshotId).catch(() => ({ data: null })),
  ];

  if (type === "unit") {
    const loadFunctions = (page) =>
      getCoverageFunctions(snapshotId, {
        page,
        limit: loadAll ? 2000 : 200,
        sortBy: "hit",
        order: "asc",
        type,
      });
    const functionsPromise = loadAll
      ? loadAllCoveragePages(loadFunctions)
      : loadFunctions(1);
    promises.push(
      functionsPromise.catch(() => ({ data: { functions: [] } })),
      getCoverageTestSuites(snapshotId, type).catch(() => ({
        data: { testSuites: [] },
      })),
    );
  }

  const results = await Promise.all(promises);
  const [summaryRes, filesRes, execRes, frameworksRes, funcsRes, suitesRes] =
    results;

  let mergedFiles = filesRes?.data?.files || [];
  if (type === "integration" && projectId) {
    try {
      const cfgRes = await getProjectCfgApi(projectId, snapshotId);
      const cfgs = cfgRes?.data || [];
      const uniquePaths = [...new Set(cfgs.map((c) => c.filePath))];
      const existingPaths = new Set(mergedFiles.map((f) => f.filePath));
      for (const filePath of uniquePaths) {
        if (!existingPaths.has(filePath)) {
          mergedFiles.push({
            filePath,
            linesPct: 0,
            branchesPct: 0,
            funcsPct: 0,
            stmtsPct: 0,
          });
        }
      }
    } catch (e) {
      console.warn(
        "Failed to fetch CFG for source files in integration view",
        e,
      );
    }
  }

  return {
    summary: summaryRes?.data || null,
    files: mergedFiles,
    hasScannedUnit: Boolean(filesRes?.data?.hasScannedUnit),
    unitScanStatus:
      filesRes?.data?.unitScanStatus ||
      (filesRes?.data?.hasScannedUnit ? "SUCCESS" : "IDLE"),
    executions: execRes?.data || {},
    frameworks: frameworksRes?.data || null,
    functionsList: funcsRes?.data?.functions || [],
    testSuites: suitesRes?.data?.testSuites || [],
    fetchedAt: Date.now(),
  };
}

/**
 * React Query hook for coverage dashboard data (Unit, Integration, System).
 * Automatically caches results, provides instant render on tab/page switch,
 * and maintains previous data during background refreshes.
 */
export function useCoverageDashboard(snapshotId, type, projectId) {
  const { userId } = useAuth();
  const queryKey = [
    "coverageDashboard",
    snapshotId,
    type,
    projectId || null,
    userId,
  ];
  return useQuery({
    queryKey,
    queryFn: async () => {
      const initial = await fetchCoverageDashboardData({
        snapshotId,
        type,
        projectId,
        inventoryMode: "first",
      });
      const backgroundKey = queryKey.join("::");
      if (!backgroundCoverageLoads.has(backgroundKey)) {
        const fullLoad = fetchCoverageDashboardData({
          snapshotId,
          type,
          projectId,
          inventoryMode: "all",
        })
          .then((fullData) => {
            queryClient.setQueryData(queryKey, fullData);
            return fullData;
          })
          .catch((error) => {
            console.warn(
              "[useCoverageQuery] Background inventory load failed:",
              error,
            );
            return null;
          })
          .finally(() => backgroundCoverageLoads.delete(backgroundKey));
        backgroundCoverageLoads.set(backgroundKey, fullLoad);
      }
      return initial;
    },
    enabled: Boolean(snapshotId),
    placeholderData: (previous, query) =>
      query?.queryKey[1] === snapshotId && query?.queryKey.at(-1) === userId
        ? previous
        : undefined,
    staleTime: 10 * 60 * 1000, // 10 minutes cache freshness
    gcTime: 60 * 60 * 1000, // 1 hour in memory
    // Ingest now queues discovery in the background. Poll only while the
    // snapshot has not produced its unit inventory, then stop completely.
    // This keeps large projects from generating a permanent request loop.
    refetchInterval: (query) => {
      if (type !== "unit") return false;
      return query.state.data?.hasScannedUnit ? false : 4000;
    },
  });
}

/**
 * React Query hook for single file coverage & AST details.
 */
export function useFileCoverage(snapshotId, filePath) {
  const { userId } = useAuth();
  return useQuery({
    queryKey: ["fileCoverage", snapshotId, filePath, userId],
    queryFn: async () => {
      const res = await getFileCoverage(snapshotId, filePath);
      return res?.data || null;
    },
    enabled: Boolean(snapshotId && filePath),
    staleTime: 15 * 60 * 1000,
    gcTime: 60 * 60 * 1000,
  });
}

/**
 * React Query hook for Integration Workspace.
 */
export function useIntegrationWorkspace(snapshotId) {
  const { userId } = useAuth();
  return useQuery({
    queryKey: ["integrationWorkspace", snapshotId, userId],
    queryFn: async () => {
      const res = await getIntegrationWorkspace(snapshotId, {
        skipAutoScan: true,
      });
      return res?.data || null;
    },
    enabled: Boolean(snapshotId),
    placeholderData: (previous, query) =>
      query?.queryKey[1] === snapshotId && query?.queryKey.at(-1) === userId
        ? previous
        : undefined,
    staleTime: 10 * 60 * 1000,
    gcTime: 60 * 60 * 1000,
  });
}

/**
 * Invalidate all coverage-related queries when tests or analysis finish.
 */
export function invalidateCoverageQueries(snapshotId = null) {
  if (snapshotId) {
    queryClient
      .invalidateQueries({
        predicate: (query) => {
          const key = query.queryKey;
          if (!Array.isArray(key) || key.length < 2) return false;
          const [domain, snap] = key;
          return (
            ((domain === "coverageDashboard" ||
              domain === "fileCoverage" ||
              domain === "integrationWorkspace" ||
              domain === "unifiedDashboard" ||
              domain === "systemWorkspace") &&
              snap === snapshotId) ||
            (domain === "systemFrameworks" && key[2] === snapshotId)
          );
        },
        cancelRefetch: false,
      })
      .catch(() => {});
    queryClient
      .invalidateQueries({
        queryKey: ["projectsPortfolio"],
        cancelRefetch: false,
      })
      .catch(() => {});
    queryClient
      .invalidateQueries({ queryKey: ["projects"], cancelRefetch: false })
      .catch(() => {});
    queryClient.removeQueries({ queryKey: ["systemWorkspace", snapshotId] });
  } else {
    queryClient
      .invalidateQueries({
        queryKey: ["coverageDashboard"],
        cancelRefetch: false,
      })
      .catch(() => {});
    queryClient
      .invalidateQueries({ queryKey: ["fileCoverage"], cancelRefetch: false })
      .catch(() => {});
    queryClient
      .invalidateQueries({
        queryKey: ["integrationWorkspace"],
        cancelRefetch: false,
      })
      .catch(() => {});
    queryClient
      .invalidateQueries({
        queryKey: ["unifiedDashboard"],
        cancelRefetch: false,
      })
      .catch(() => {});
    queryClient
      .invalidateQueries({
        queryKey: ["projectsPortfolio"],
        cancelRefetch: false,
      })
      .catch(() => {});
    queryClient
      .invalidateQueries({ queryKey: ["projects"], cancelRefetch: false })
      .catch(() => {});
    queryClient.removeQueries({ queryKey: ["systemWorkspace"] });
    queryClient.removeQueries({ queryKey: ["systemFrameworks"] });
  }
}

/**
 * Optimistically updates the CoverageFile percentages in query data for affected source files
 * so the dashboard table updates immediately without waiting for a full re-fetch.
 */
export function updateCoverageFilesData(
  snapshotId,
  type,
  projectId,
  perFileResults,
) {
  if (!snapshotId || !perFileResults || typeof perFileResults !== "object")
    return;

  queryClient.setQueriesData(
    {
      predicate: (query) => {
        const key = query.queryKey;
        return (
          Array.isArray(key) &&
          key[0] === "coverageDashboard" &&
          key[1] === snapshotId
        );
      },
    },
    (oldData) => {
      if (!oldData || !Array.isArray(oldData.files)) return oldData;
      const updatedFiles = oldData.files.map((file) => {
        let matchRes = perFileResults[file.filePath];
        if (!matchRes) {
          const normFile = (file.filePath || "").replace(/\\/g, "/");
          for (const [k, v] of Object.entries(perFileResults)) {
            const normK = k.replace(/\\/g, "/");
            if (
              normK === normFile ||
              normK.endsWith("/" + normFile) ||
              normFile.endsWith("/" + normK)
            ) {
              matchRes = v;
              break;
            }
          }
        }

        if (matchRes && matchRes.newCoverage) {
          return {
            ...file,
            linesPct: matchRes.newCoverage.lines,
            branchesPct: matchRes.newCoverage.branches,
            funcsPct: matchRes.newCoverage.functions,
            stmtsPct: matchRes.newCoverage.statements,
          };
        }
        return file;
      });

      return {
        ...oldData,
        files: updatedFiles,
      };
    },
  );
}

/**
 * Optimistically hydrates coverage summary, file percentages, and test execution totals
 * immediately after a Full-mode AI Unit Test generation run finishes verification.
 */
export function updateUnitDraftVerificationCache(snapshotId, validation) {
  if (!snapshotId || !validation?.draftCoverage) return;

  if (
    validation.perFileResults &&
    typeof validation.perFileResults === "object"
  ) {
    updateCoverageFilesData(
      snapshotId,
      "unit",
      null,
      validation.perFileResults,
    );
  }

  const testResults = validation.testResults || {};
  const draftCov = validation.draftCoverage;
  const verifiedScenarios = Array.isArray(testResults.scenarios)
    ? testResults.scenarios
    : [];
  const totalTests = Number(
    testResults.totalTests ?? verifiedScenarios.length ?? 0,
  );
  const passedTests = Number(
    testResults.passedTests ??
      verifiedScenarios.filter(
        (s) => String(s?.status).toLowerCase() === "passed",
      ).length,
  );
  const failedTests = Number(
    testResults.failedTests ??
      verifiedScenarios.filter(
        (s) => String(s?.status).toLowerCase() === "failed",
      ).length,
  );
  const durationMs = Number(testResults.durationMs || 0);

  queryClient.setQueriesData(
    {
      predicate: (query) => {
        const key = query.queryKey;
        return (
          Array.isArray(key) &&
          key[0] === "coverageDashboard" &&
          key[1] === snapshotId
        );
      },
    },
    (oldData) => {
      if (!oldData || typeof oldData !== "object") return oldData;
      const oldExecs = oldData.executions || {};
      const runnerKey = oldExecs.vitest && !oldExecs.jest ? "vitest" : "jest";
      const prevRunner = oldExecs[runnerKey] || {};
      const prevScenarios = Array.isArray(prevRunner.scenarios)
        ? prevRunner.scenarios
        : [];
      const mergedScenMap = new Map();
      for (const sc of prevScenarios) {
        const k = `${String(sc?.testFile || "").toLowerCase()}::${String(
          sc?.title || "",
        )
          .trim()
          .toLowerCase()}`;
        if (k !== "::") mergedScenMap.set(k, sc);
      }
      for (const sc of verifiedScenarios) {
        const k = `${String(sc?.testFile || "").toLowerCase()}::${String(
          sc?.title || "",
        )
          .trim()
          .toLowerCase()}`;
        if (k !== "::") mergedScenMap.set(k, sc);
      }
      const nextScenarios = Array.from(mergedScenMap.values());
      const nextTotal =
        totalTests > 0 ? totalTests : Number(prevRunner.totalTests || 0);
      const nextPassed =
        totalTests > 0 ? passedTests : Number(prevRunner.passedTests || 0);
      const nextFailed =
        totalTests > 0 ? failedTests : Number(prevRunner.failedTests || 0);
      const nextDuration =
        durationMs > 0 ? durationMs : Number(prevRunner.durationMs || 0);

      return {
        ...oldData,
        summary: {
          ...(oldData.summary || {}),
          hasRun: true,
          coverage: {
            ...(oldData.summary?.coverage || {}),
            ...draftCov,
          },
          ...(validation.rawTotals ? { rawTotals: validation.rawTotals } : {}),
          testExecution: {
            ...(oldData.summary?.testExecution || {}),
            status: nextFailed > 0 ? "FAILED" : "PASSED",
            totalTests: nextTotal,
            passedTests: nextPassed,
            failedTests: nextFailed,
            durationMs: nextDuration,
            coverageLinesPct: draftCov.lines,
            coverageBranchesPct: draftCov.branches,
            coverageFunctionsPct: draftCov.functions,
            coverageStatementsPct: draftCov.statements,
          },
        },
        ...(totalTests > 0
          ? {
              executions: {
                ...oldExecs,
                [runnerKey]: {
                  ...prevRunner,
                  status: nextFailed > 0 ? "FAILED" : "PASSED",
                  totalTests: nextTotal,
                  passedTests: nextPassed,
                  failedTests: nextFailed,
                  durationMs: nextDuration,
                  scenarios: nextScenarios,
                },
              },
            }
          : {}),
      };
    },
  );
}

/**
 * React Query hook for Project list.
 */
export function useProjectsQuery() {
  const { userId } = useAuth();
  return useQuery({
    queryKey: ["projects", userId],
    queryFn: async () => {
      const res = await getProjectsApi();
      return res?.projects || [];
    },
    staleTime: 5 * 60 * 1000,
    gcTime: 60 * 60 * 1000,
  });
}

/**
 * React Query hook for Project file tree.
 */
export function useProjectTreeQuery(projectId) {
  const { userId } = useAuth();
  return useQuery({
    queryKey: ["projectTree", userId, projectId],
    queryFn: async () => {
      const res = await getProjectTreeApi(projectId);
      return {
        tree: res?.data || [],
        snapshotId: res.snapshotId,
        workspaceRevision: res.workspaceRevision,
      };
    },
    select: (result) => (Array.isArray(result) ? result : result.tree),
    enabled: Boolean(projectId && userId),
    staleTime: 5 * 60 * 1000,
    gcTime: 60 * 60 * 1000,
  });
}

/**
 * Invalidate Project file tree queries so Explorer immediately refreshes.
 */
export function invalidateProjectTree(projectId = null) {
  queryClient
    .invalidateQueries({
      predicate: (query) => query.queryKey?.[0] === "projectTree",
      cancelRefetch: false,
    })
    .catch(() => {});
  if (typeof window !== "undefined" && projectId) {
    window.dispatchEvent(
      new CustomEvent("covai:project-event", {
        detail: { projectId, type: "file" },
      }),
    );
  }
}
