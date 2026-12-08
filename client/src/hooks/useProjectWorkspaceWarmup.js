import { useEffect, useState } from "react";
import { queryClient } from "../lib/queryClient.js";
import { useAuth } from "./useAuth.js";
import { fetchCoverageDashboardData } from "./useCoverageQuery.js";
import { fetchAllTestingLayers } from "./useUnifiedDashboard.js";
import {
  getIntegrationWorkspace,
} from "../services/coverage.service.js";
import {
  getSystemTestFrameworks,
  getSystemTestPlans,
  getSystemTestSummary,
  systemEvidenceRequest,
} from "../services/systemTest.service.js";
import { warmProjectWorkspaceApi } from "../services/project.service.js";

const warmupRequests = new Map();
const fullInventoryLoads = new Set();

const runWithLogging = async (label, task) => {
  try {
    return await task();
  } catch (error) {
    console.warn(`[WorkspaceWarmup] ${label} unavailable:`, error?.message || error);
    return null;
  }
};

async function prefetchWorkspaceData({ projectId, snapshotId, userId }) {
  const unitKey = ["coverageDashboard", snapshotId, "unit", projectId || null, userId];
  const integrationKey = ["integrationWorkspace", snapshotId, userId];
  const frameworkKey = ["systemFrameworks", projectId, snapshotId];

  const [unit, integration, frameworks, system] = await Promise.all([
    runWithLogging("Unit dashboard", () => queryClient.fetchQuery({
      queryKey: unitKey,
      queryFn: () => fetchCoverageDashboardData({
        snapshotId,
        type: "unit",
        projectId,
        inventoryMode: "first",
      }),
      staleTime: 10 * 60 * 1000,
      gcTime: 60 * 60 * 1000,
    })),
    runWithLogging("Integration workspace", () => queryClient.fetchQuery({
      queryKey: integrationKey,
      queryFn: async () => {
        const response = await getIntegrationWorkspace(snapshotId, { skipAutoScan: true });
        return response?.data || null;
      },
      staleTime: 10 * 60 * 1000,
      gcTime: 60 * 60 * 1000,
    })),
    runWithLogging("System framework discovery", () => queryClient.fetchQuery({
      queryKey: frameworkKey,
      queryFn: () => getSystemTestFrameworks(projectId, snapshotId),
      staleTime: 10 * 60 * 1000,
      gcTime: 60 * 60 * 1000,
    })),
    runWithLogging("System workspace", () => queryClient.fetchQuery({
      queryKey: ["systemWorkspace", snapshotId, "playwright"],
      queryFn: async () => {
        const runner = "playwright";
        const [summaryResponse, catalogResponse, draftResponse, plansResponse, setupResponse] =
          await Promise.all([
            getSystemTestSummary(snapshotId, { runner }),
            systemEvidenceRequest(snapshotId, "catalog"),
            systemEvidenceRequest(snapshotId, "generation-drafts/latest"),
            getSystemTestPlans(snapshotId),
            systemEvidenceRequest(snapshotId, "setup"),
          ]);
        return { runner, summaryResponse, catalogResponse, draftResponse, plansResponse, setupResponse };
      },
      staleTime: 10 * 60 * 1000,
      gcTime: 60 * 60 * 1000,
    })),
  ]);

  if (unit) queryClient.setQueryData(unitKey, unit);
  if (integration) queryClient.setQueryData(integrationKey, integration);
  if (frameworks) queryClient.setQueryData(frameworkKey, frameworks);
  if (system) queryClient.setQueryData(["systemWorkspace", snapshotId, system.runner], system);

  // The full inventory is intentionally lower priority. The first page above
  // makes the tab interactive while this fills the cache without blocking it.
  const fullLoadKey = `${userId || "anonymous"}:${projectId}:${snapshotId}`;
  if (!fullInventoryLoads.has(fullLoadKey)) {
    fullInventoryLoads.add(fullLoadKey);
    void fetchCoverageDashboardData({
      snapshotId,
      type: "unit",
      projectId,
      inventoryMode: "all",
    })
      .then((fullUnit) => {
        if (fullUnit) queryClient.setQueryData(unitKey, fullUnit);
      })
      .catch((error) => {
        fullInventoryLoads.delete(fullLoadKey);
        console.warn("[WorkspaceWarmup] Full Unit inventory unavailable:", error?.message || error);
      });
  }

  return { unit, integration, frameworks, system };
}

async function warmProjectWorkspace({ projectId, snapshotId, userId }) {
  const serverStatePromise = runWithLogging(
    "Static discovery scheduling",
    () => warmProjectWorkspaceApi(projectId, snapshotId),
  );
  const cacheStatePromise = prefetchWorkspaceData({ projectId, snapshotId, userId });
  const [serverState, cacheState] = await Promise.all([
    serverStatePromise,
    cacheStatePromise,
  ]);

  // Seed the overview query as well. Its fast unified endpoint is preferred,
  // while the individual layer caches above keep the fallback instant too.
  const overview = await runWithLogging("Unified overview", () =>
    queryClient.fetchQuery({
      queryKey: ["unifiedDashboard", snapshotId, projectId || null],
      queryFn: () => fetchAllTestingLayers({ snapshotId, projectId, refresh: false }),
      staleTime: 15_000,
      gcTime: 30 * 60 * 1000,
    }),
  );

  return { serverState, cacheState, overview };
}

export function useProjectWorkspaceWarmup({ projectId, snapshotId }) {
  const { userId } = useAuth();
  const [state, setState] = useState({ key: null, status: "IDLE", error: null });

  useEffect(() => {
    if (!projectId || !snapshotId) {
      return undefined;
    }

    const key = `${userId || "anonymous"}:${projectId}:${snapshotId}`;
    let cancelled = false;
    let request = warmupRequests.get(key);
    if (!request) {
      request = warmProjectWorkspace({ projectId, snapshotId, userId });
      warmupRequests.set(key, request);
      request.finally(() => {
        if (warmupRequests.get(key) === request) warmupRequests.delete(key);
      }).catch((error) => {
        console.warn("[WorkspaceWarmup] Failed to release in-flight request:", error?.message || error);
      });
    }

    request
      .then(() => {
        if (!cancelled) setState({ key, status: "READY", error: null });
      })
      .catch((error) => {
        console.error("[WorkspaceWarmup] Workspace preload failed:", error);
        if (!cancelled) setState({ key, status: "ERROR", error });
      });

    return () => {
      cancelled = true;
    };
  }, [projectId, snapshotId, userId]);

  const activeKey = userId && projectId && snapshotId
    ? `${userId}:${projectId}:${snapshotId}`
    : null;
  const effectiveState = activeKey && state.key === activeKey
    ? state
    : activeKey
      ? { key: activeKey, status: "WARMING", error: null }
      : { key: null, status: "IDLE", error: null };

  return {
    ...effectiveState,
    isWarming: effectiveState.status === "WARMING",
    isReady: effectiveState.status === "READY",
  };
}

export default useProjectWorkspaceWarmup;
