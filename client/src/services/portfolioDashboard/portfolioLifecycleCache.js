import { isKpiIncludedLifecycleStatus } from "../../../../shared/portfolioGovernance.js";

/**
 * Immutably patch a project (lifecycleStatus and/or isPinned) in the portfolio React Query cache.
 * When lifecycleStatus changes, clears stale server-computed aggregate fields so adaptPortfolioDashboard
 * immediately recalculates DOING-only KPIs until the background refetch finishes.
 */
export function applyProjectPatchToPortfolioCache(
  cacheData,
  projectId,
  patch = {},
) {
  if (!cacheData || !projectId || !patch || typeof patch !== "object") {
    return cacheData;
  }

  const hasLifecycle = patch.lifecycleStatus !== undefined && patch.lifecycleStatus !== null;
  const hasPinned = patch.isPinned !== undefined;
  if (!hasLifecycle && !hasPinned) return cacheData;

  const nowIso = new Date().toISOString();

  const patchProject = (p) => {
    if (p.id !== projectId) return p;
    return {
      ...p,
      ...(hasLifecycle && {
        lifecycleStatus: patch.lifecycleStatus,
        isExcludedFromActiveKpis: !isKpiIncludedLifecycleStatus(patch.lifecycleStatus),
        lifecycleUpdatedAt: nowIso,
      }),
      ...(hasPinned && {
        isPinned: Boolean(patch.isPinned),
      }),
    };
  };

  if (Array.isArray(cacheData.projects)) {
    const idx = cacheData.projects.findIndex((p) => p.id === projectId);
    if (idx === -1) return cacheData;

    const updatedProjects = cacheData.projects.map(patchProject);
    return {
      ...cacheData,
      projects: updatedProjects,
      ...(hasLifecycle && {
        activeKpis: null,
        analytics: null,
        timeRoiAnalytics: null,
        lifecycleCounts: null,
        activeProjectsCount: undefined,
      }),
    };
  }

  if (Array.isArray(cacheData.data?.projects)) {
    const idx = cacheData.data.projects.findIndex((p) => p.id === projectId);
    if (idx === -1) return cacheData;

    const updatedProjects = cacheData.data.projects.map(patchProject);
    return {
      ...cacheData,
      data: {
        ...cacheData.data,
        projects: updatedProjects,
        ...(hasLifecycle && {
          activeKpis: null,
          analytics: null,
          timeRoiAnalytics: null,
          lifecycleCounts: null,
          activeProjectsCount: undefined,
        }),
      },
    };
  }

  return cacheData;
}

/**
 * Immutably update a project's lifecycleStatus in the portfolio React Query cache.
 */
export function applyLifecycleStatusToPortfolioCache(
  cacheData,
  projectId,
  lifecycleStatus,
) {
  if (!cacheData || !projectId || !lifecycleStatus) return cacheData;
  return applyProjectPatchToPortfolioCache(cacheData, projectId, {
    lifecycleStatus,
  });
}

/**
 * Immutably patch a project (lifecycleStatus and/or isPinned) in a ["projects"] React Query list.
 */
export function applyProjectPatchToProjectsList(
  projectsList,
  projectId,
  patch = {},
) {
  if (!projectsList || !projectId || !patch || typeof patch !== "object") {
    return projectsList;
  }

  const hasLifecycle = patch.lifecycleStatus !== undefined && patch.lifecycleStatus !== null;
  const hasPinned = patch.isPinned !== undefined;
  if (!hasLifecycle && !hasPinned) return projectsList;

  const patchItem = (p) =>
    p.id === projectId
      ? {
          ...p,
          ...(hasLifecycle && {
            lifecycleStatus: patch.lifecycleStatus,
            isExcludedFromActiveKpis: !isKpiIncludedLifecycleStatus(patch.lifecycleStatus),
          }),
          ...(hasPinned && {
            isPinned: Boolean(patch.isPinned),
          }),
        }
      : p;

  if (Array.isArray(projectsList)) {
    const idx = projectsList.findIndex((p) => p.id === projectId);
    if (idx === -1) return projectsList;
    return projectsList.map(patchItem);
  }

  if (Array.isArray(projectsList?.projects)) {
    const idx = projectsList.projects.findIndex((p) => p.id === projectId);
    if (idx === -1) return projectsList;
    return {
      ...projectsList,
      projects: projectsList.projects.map(patchItem),
    };
  }

  return projectsList;
}

/**
 * Immutably update a project's lifecycleStatus in a flat ["projects"] React Query array.
 */
export function applyLifecycleStatusToProjectsList(
  projectsList,
  projectId,
  lifecycleStatus,
) {
  if (!Array.isArray(projectsList) || !projectId || !lifecycleStatus) {
    return projectsList;
  }
  return applyProjectPatchToProjectsList(projectsList, projectId, {
    lifecycleStatus,
  });
}

/**
 * Immutably remove a deleted project from the portfolio React Query cache.
 */
export function removeProjectFromPortfolioCache(cacheData, projectId) {
  if (!cacheData || !projectId) return cacheData;

  if (Array.isArray(cacheData.projects)) {
    const projects = cacheData.projects.filter((p) => p.id !== projectId);
    if (projects.length === cacheData.projects.length) return cacheData;
    return {
      ...cacheData,
      projects,
      activeKpis: null,
      analytics: null,
      timeRoiAnalytics: null,
      lifecycleCounts: null,
      activeProjectsCount: undefined,
    };
  }

  if (Array.isArray(cacheData.data?.projects)) {
    const projects = cacheData.data.projects.filter((p) => p.id !== projectId);
    if (projects.length === cacheData.data.projects.length) return cacheData;
    return {
      ...cacheData,
      data: {
        ...cacheData.data,
        projects,
        activeKpis: null,
        analytics: null,
        timeRoiAnalytics: null,
        lifecycleCounts: null,
        activeProjectsCount: undefined,
      },
    };
  }

  return cacheData;
}

/**
 * Immutably remove a deleted project from a flat ["projects"] React Query list.
 */
export function removeProjectFromProjectsList(projectsList, projectId) {
  if (!projectId) return projectsList;
  if (Array.isArray(projectsList)) {
    return projectsList.filter((p) => p.id !== projectId);
  }
  if (Array.isArray(projectsList?.projects)) {
    return {
      ...projectsList,
      projects: projectsList.projects.filter((p) => p.id !== projectId),
    };
  }
  return projectsList;
}

/**
 * Normalize a newly created/imported project into a full portfolio project entry.
 */
export function buildOptimisticPortfolioProject(rawProject = {}) {
  const nowIso = new Date().toISOString();
  const lifecycleStatus = rawProject.lifecycleStatus || "NOT_STARTED";
  const snapshotId =
    rawProject.snapshotId ||
    rawProject.activeSnapshotId ||
    rawProject.latestSnapshotId ||
    null;

  return {
    id: rawProject.id,
    name: rawProject.name || "Imported Repository",
    description: rawProject.description || "Project Workspace",
    repoUrl: rawProject.repoUrl || null,
    branch: rawProject.branch || rawProject.defaultBranch || "main",
    branchSource: rawProject.repoUrl ? "git" : "snapshot_vcs",
    snapshotId,
    snapshotLabel: rawProject.snapshotLabel || (snapshotId ? `#1 (${snapshotId.slice(0, 7)})` : null),
    lifecycleStatus,
    lifecycleUpdatedAt: rawProject.lifecycleUpdatedAt || rawProject.updatedAt || nowIso,
    isExcludedFromActiveKpis: !isKpiIncludedLifecycleStatus(lifecycleStatus),
    currentUserRole: rawProject.currentUserRole || "OWNER",
    canManageLifecycle:
      rawProject.canManageLifecycle !== undefined
        ? Boolean(rawProject.canManageLifecycle)
        : true,
    hasLifecycleActivity: Boolean(rawProject.hasLifecycleActivity),
    isPinned: Boolean(rawProject.isPinned),
    createdAt: rawProject.createdAt || nowIso,
    updatedAt: rawProject.updatedAt || nowIso,
    frameworks: Array.isArray(rawProject.frameworks)
      ? rawProject.frameworks
      : rawProject.repoUrl
        ? ["GitHub", "Node.js"]
        : ["Node.js"],
    healthScore: rawProject.healthScore ?? null,
    grade: rawProject.grade || "—",
    delta: 0,
    hasDelta: false,
    gateStatus: rawProject.gateStatus || "UNTESTED",
    gateLabel: rawProject.gateLabel || "Untested",
    unifiedCoveragePct: rawProject.unifiedCoveragePct ?? null,
    passRatePct: rawProject.passRatePct ?? null,
    sparkline: [],
    activeJob: rawProject.activeJob || null,
    pillars: rawProject.pillars || {
      unit: {
        framework: "Jest",
        coveragePct: null,
        coverageMeasured: false,
        branchCoveragePct: null,
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        durationMs: 0,
      },
      integration: {
        framework: "Supertest",
        coveragePct: null,
        coverageMeasured: false,
        totalApis: 0,
        coveredApis: 0,
        uncoveredApis: 0,
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        durationMs: 0,
      },
      system: {
        framework: "Playwright",
        coveragePct: null,
        coverageMeasured: false,
        totalJourneys: 0,
        coveredJourneys: 0,
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        durationMs: 0,
      },
    },
    aiMetrics: rawProject.aiMetrics || {
      aiGeneratedTests: 0,
      aiRepairedTests: 0,
      uncoveredGaps: 0,
    },
  };
}

/**
 * Immutably upsert a newly imported project into a ["projects"] React Query list.
 */
export function upsertProjectIntoProjectsList(projectsList, rawProject) {
  if (!rawProject?.id) return projectsList;
  const entry = {
    ...buildOptimisticPortfolioProject(rawProject),
    ...rawProject,
  };

  if (Array.isArray(projectsList)) {
    const exists = projectsList.some((p) => p.id === entry.id);
    return exists
      ? projectsList.map((p) => (p.id === entry.id ? { ...p, ...entry } : p))
      : [entry, ...projectsList];
  }

  if (Array.isArray(projectsList?.projects)) {
    const exists = projectsList.projects.some((p) => p.id === entry.id);
    return {
      ...projectsList,
      projects: exists
        ? projectsList.projects.map((p) => (p.id === entry.id ? { ...p, ...entry } : p))
        : [entry, ...projectsList.projects],
    };
  }

  return [entry];
}

/**
 * Immutably upsert a newly imported project into the ["projectsPortfolio", "live"] React Query cache.
 */
export function upsertProjectIntoPortfolioCache(cacheData, rawProject) {
  if (!rawProject?.id) return cacheData;
  const entry = buildOptimisticPortfolioProject(rawProject);

  if (!cacheData) {
    return {
      projects: [entry],
      lifecycleCounts: null,
    };
  }

  if (Array.isArray(cacheData.projects)) {
    const exists = cacheData.projects.some((p) => p.id === entry.id);
    const updatedProjects = exists
      ? cacheData.projects.map((p) => (p.id === entry.id ? { ...p, ...entry } : p))
      : [entry, ...cacheData.projects];
    return {
      ...cacheData,
      projects: updatedProjects,
      lifecycleCounts: null,
    };
  }

  if (Array.isArray(cacheData.data?.projects)) {
    const exists = cacheData.data.projects.some((p) => p.id === entry.id);
    const updatedProjects = exists
      ? cacheData.data.projects.map((p) => (p.id === entry.id ? { ...p, ...entry } : p))
      : [entry, ...cacheData.data.projects];
    return {
      ...cacheData,
      data: {
        ...cacheData.data,
        projects: updatedProjects,
        lifecycleCounts: null,
      },
    };
  }

  return cacheData;
}
