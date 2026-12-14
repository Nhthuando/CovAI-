import { createRequire } from "node:module";
import { resolveProjectAccess } from "./projectAccess.service.js";
import {
  currentProjectOperation,
  operationSnapshot,
  stagePreparedValue,
  stagePreparedPublication,
  deferPreparedCommit,
} from "./projectOperationWorkspace.service.js";
import { withPreparedProjectWorkspace } from "./projectWorkspacePreparation.service.js";
import {
  scenarioArtifactVersion,
  assertScenarioVersion,
  updateScenarioService,
  getScenarioService,
  regenerateScenarioService,
  pruneScenariosFromCode,
} from "./scenarioManager.service.js";
import { createSnapshotJob } from "./job.service.js";
import { removeFailedTests } from "./unitTestPartialBatch.service.js";
import {
  buildExtendedIntegrationCandidate,
  coveredStatements,
  coverageHitMetrics,
  ensureEsmJestGlobalsImports,
  extendIntegrationSuite,
  readRunCoverage,
} from "./integrationCoverageRound.service.js";
import { isWildcardRoute, routePathRegex } from "../utils/routePathMatcher.js";
import { computeFilteredIntegrationCoverage } from "./integrationFileCoverage.service.js";
import { repairLocalSpecifiers } from "../utils/localSpecifierRepair.js";
import { safeSingletonSpies } from "../utils/singletonSpies.js";
const invalidateAfterCommit = (snapshotId) =>
  currentProjectOperation()
    ? deferPreparedCommit(() => invalidateEndpointCache(snapshotId))
    : invalidateEndpointCache(snapshotId);
const isIntegrationAiRow = (row) => {
  try {
    const meta = row?.metaJson ? JSON.parse(row.metaJson) : {};
    if (meta.framework === "SUPERTEST" || meta.framework === "PLAYWRIGHT_API") {
      return true;
    }
  } catch (_) {}
  const normPath = String(row?.filePath || "").replace(/\\/g, "/");
  return /(?:^|\/)tests\/(?:integration|api)\//i.test(normPath);
};

const findMatchingEndpoint = (endpoints = [], req = {}) => {
  const reqMethod = String(req.method || "").toUpperCase();
  const cleanReq =
    String(req.path || "/")
      .split("?")[0]
      .replace(/\/+$/, "") || "/";
  const matches = (ep) =>
    String(ep.method || "GET").toUpperCase() === reqMethod &&
    routePathRegex(ep.fullPath || ep.path).test(cleanReq);
  const isWildcard = (ep) => isWildcardRoute(ep.fullPath || ep.path);
  return (
    endpoints.find((ep) => !isWildcard(ep) && matches(ep)) ||
    endpoints.find((ep) => isWildcard(ep) && matches(ep))
  );
};

// Files already in the project count as used: a new suite holds only the missing cases, and Apply writes the whole file.
export const pickNonCollidingTargetFilePath = (
  defaultFilePath,
  usedFilePaths,
  rootDir = null,
  replaceableFilePaths = new Set(),
) => {
  const normalize = (p) =>
    String(p || "")
      .replace(/\\/g, "/")
      .replace(/^\/+/, "")
      .toLowerCase();
  const isFree = (p) => {
    const norm = normalize(p);
    return (
      !usedFilePaths.has(norm) &&
      (replaceableFilePaths.has(norm) ||
        !(rootDir && fs.existsSync(path.join(rootDir, p))))
    );
  };
  if (isFree(defaultFilePath)) {
    return defaultFilePath;
  }
  const extMatch = defaultFilePath.match(/(\.(?:test|spec)\.[jt]s|\.[jt]s)$/i);
  const ext = extMatch ? extMatch[1] : ".test.js";
  const stem = extMatch
    ? defaultFilePath.slice(0, -ext.length)
    : defaultFilePath;
  for (let idx = 2; idx <= 200; idx++) {
    const candidate = `${stem}-${idx}${ext}`;
    if (isFree(candidate)) {
      return candidate;
    }
  }
  return `${stem}-${Date.now()}${ext}`;
};

const stageArtifact = async (run, placeholder) =>
  stagePreparedValue(async (tx) => {
    const value = await run(tx);
    const operation = currentProjectOperation();
    if (
      operation &&
      !operation.publicationMetadata?.changedPaths?.length &&
      !operation._artifactRevisionIncremented
    ) {
      operation._artifactRevisionIncremented = true;
      await tx.project.update({
        where: { id: operation.projectId },
        data: { workspaceRevision: { increment: 1 } },
      });
    }
    return value;
  }, placeholder);
const guardedWorkspace = async (args, capability, run) => {
  const { snapshot, project } = args.snapshotId
    ? await verifySnapshotOwnership(args.snapshotId, args.userId)
    : await (async () => {
        const project = await verifyProjectOwnership(
          args.projectId,
          args.userId,
        );
        return { project, snapshot: project.snapshots?.[0] };
      })();
  if (!snapshot) throw new ServiceError("Snapshot not found", 404);
  await resolveProjectAccess({
    projectId: project.id,
    userId: args.userId,
    capability,
  });
  if (currentProjectOperation())
    return run({ ...args, snapshotId: snapshot.id });
  return withPreparedProjectWorkspace(
    {
      projectId: project.id,
      snapshotId: snapshot.id,
      userId: args.userId,
      capability,
      expectedWorkspaceRevision: project.workspaceRevision,
      type: "INTEGRATION_WRITE",
    },
    () => run({ ...args, snapshotId: snapshot.id }),
  );
};
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { jsonrepair } from "jsonrepair";
import prisma from "../config/prisma.js";
import { ServiceError } from "../utils/serviceError.js";
import { normalizeDiskPath } from "../utils/snapshotWorkspace.js";
import { loadSourceCode } from "./aiContextBuilder.service.js";
import { extractValidEndpoints } from "./apiEndpointParser.service.js";
import {
  detectIntegrationFrameworks,
  installIntegrationDependencies,
} from "./integrationDetection.service.js";
import {
  buildIntegrationTestPrompt,
  buildIntegrationRepairPrompt,
  validateIntegrationTestCode,
  detectProjectModuleSystem,
  assertCommonJsCompatibleTest,
  buildFaultyTestFixPrompt,
  harvestApiDeepContext,
  ensureAutoVivifyingPrismaMock,
  ensureJestMockHygiene,
  sanitizeEsmNamespaceMutations,
} from "./integrationAiTestGenerator.service.js";
import { deduplicateAstDeclarations } from "./testHelperRegistry.service.js";
import {
  prepareExpressEntriesForSupertest,
  adaptPlaywrightApiCodeForJest,
  transformTestCodeForProject,
  ensureProjectDependencies,
} from "./supertestCoverageJob.service.js";
import { runSupertest } from "./supertestRunner.service.js";
import {
  parseJestResults,
  formatScenariosForPrisma,
} from "./testResultParser.service.js";
import { generateText as generateFeatureText } from "./gemini.service.js";
import { withGeminiFeature } from "./geminiRouting.service.js";
const generateText = (...args) =>
  withGeminiFeature("integration-test", () => generateFeatureText(...args));
import { extractTestRequests } from "./testSourceParser.service.js";
import {
  invalidateEndpointCache,
  discoverProjectIntegrationTests,
} from "./integrationWorkspace.service.js";
import {
  getEndpointRequiredCases,
  getScenarioCaseKey,
} from "../../../shared/integrationCaseCoverage.js";
import {
  resolveAndValidateAiTestPath,
  resolveAppImportPath,
  resolveRelativeProjectImports,
} from "./aiTestStorage.service.js";
import { resolveProjectRoot } from "../utils/projectRootResolver.js";
import { addJobToQueue } from "./queue.service.js";
import { getJobById, addJobLog } from "./job.service.js";
import { updateJobStatus } from "./jobUpdate.service.js";

/**
 * Normalizes framework string to standardized enum format.
 * @param {string} framework
 * @returns {"SUPERTEST" | "PLAYWRIGHT_API"}
 */
// Dedicated time budget for the parallel coverage-booster phase (independent of initial generation latency).
const COVERAGE_ROUND_BUDGET_MS = 75_000;
const COVERAGE_TARGET_AVG_PCT = 93.5;

const scenarioNames = (code, filePath) =>
  new Set(extractTestRequests(code, filePath).map((item) => item.testName));

export const normalizeFramework = (framework = "") => {
  const lower = String(framework).toLowerCase();
  if (lower.includes("playwright")) {
    return "PLAYWRIGHT_API";
  }
  return "SUPERTEST";
};

/**
 * Validates user ownership of snapshot and project.
 * @param {string} snapshotId
 * @param {string} userId
 * @returns {Promise<{ snapshot: Object, project: Object }>}
 */
export const verifySnapshotOwnership = async (snapshotId, userId) => {
  if (!snapshotId) {
    throw new ServiceError("snapshotId is required", 400);
  }
  const snapshot = await prisma.projectSnapshot.findUnique({
    where: { id: snapshotId },
    include: { project: true },
  });
  if (!snapshot) {
    throw new ServiceError("Project snapshot not found", 404);
  }
  await resolveProjectAccess({
    projectId: snapshot.projectId,
    userId,
    capability: "project.read",
  });
  return { snapshot: operationSnapshot(snapshot), project: snapshot.project };
};

/**
 * Validates user ownership of project by projectId.
 * @param {string} projectId
 * @param {string} userId
 * @returns {Promise<Object>}
 */
export const verifyProjectOwnership = async (projectId, userId) => {
  if (!projectId) {
    throw new ServiceError("projectId is required", 400);
  }
  const project = await prisma.project.findUnique({
    where: { id: projectId },
    include: {
      snapshots: { orderBy: { createdAt: "desc" }, take: 1 },
    },
  });
  if (!project) {
    throw new ServiceError("Project not found", 404);
  }
  await resolveProjectAccess({
    projectId: projectId,
    userId,
    capability: "project.read",
  });
  return {
    ...project,
    snapshots: (project.snapshots || []).map(operationSnapshot),
  };
};

const resolveExistingRootDir = (snapshot, project) => {
  const raw = snapshot?.rootDir || snapshot?.storagePath || project?.rootDir;
  return normalizeDiskPath(raw) || raw;
};

/**
 * Task 4.2: Detect integration test frameworks & dependencies
 */
export const detectIntegrationFrameworksService = async ({
  snapshotId,
  projectId,
  userId,
}) => {
  let rootDir = null;
  if (snapshotId) {
    const { snapshot, project } = await verifySnapshotOwnership(
      snapshotId,
      userId,
    );
    rootDir = resolveExistingRootDir(snapshot, project);
  } else if (projectId) {
    const project = await verifyProjectOwnership(projectId, userId);
    const latest = project.snapshots?.[0];
    rootDir = resolveExistingRootDir(latest, project);
  } else {
    throw new ServiceError("Either snapshotId or projectId is required", 400);
  }

  if (
    rootDir &&
    /^\/?app\/(?:storage|uploads)\//i.test(
      String(rootDir).replace(/\\/g, "/"),
    ) &&
    !fs.existsSync(rootDir)
  ) {
    rootDir = resolveProjectRoot(rootDir) || rootDir;
  }

  if (!rootDir || !fs.existsSync(rootDir)) {
    throw new ServiceError("Project directory does not exist on disk", 404);
  }

  const detection = await detectIntegrationFrameworks(rootDir);
  return detection;
};

/**
 * Task 4.2: Install missing dependencies for integration testing
 */
const installIntegrationDependenciesInWorkspace = async ({
  snapshotId,
  projectId,
  userId,
  packages,
  framework,
}) => {
  let rootDir = null;
  if (snapshotId) {
    const { snapshot, project } = await verifySnapshotOwnership(
      snapshotId,
      userId,
    );
    rootDir = resolveExistingRootDir(snapshot, project);
  } else if (projectId) {
    const project = await verifyProjectOwnership(projectId, userId);
    const latest = project.snapshots?.[0];
    rootDir = resolveExistingRootDir(latest, project);
  } else {
    throw new ServiceError("Either snapshotId or projectId is required", 400);
  }

  if (
    rootDir &&
    /^\/?app\/(?:storage|uploads)\//i.test(
      String(rootDir).replace(/\\/g, "/"),
    ) &&
    !fs.existsSync(rootDir)
  ) {
    rootDir = resolveProjectRoot(rootDir) || rootDir;
  }

  if (!rootDir || !fs.existsSync(rootDir)) {
    throw new ServiceError("Project directory does not exist on disk", 404);
  }

  const target = framework || packages;
  const result = await installIntegrationDependencies({
    rootDir,
    packages,
    framework,
  });
  if (!result.success)
    throw new ServiceError("Dependency installation failed", 500);
  return result;
};

/**
 * Task 4.3: Queue comprehensive AI integration test generation (Cold-Start & Multi-Endpoint)
 */
export const queueIntegrationTestGenerationService = async ({
  snapshotId,
  userId,
  framework = "supertest",
  targetEndpoints = [],
  force = false,
  validationMode = "fast",
  model,
  requestId,
}) => {
  const { snapshot, project } = await verifySnapshotOwnership(
    snapshotId,
    userId,
  );
  await resolveProjectAccess({
    projectId: snapshot.projectId,
    userId,
    capability: "ai.use",
  });
  const normFramework = normalizeFramework(framework);

  // Non-destructive generation policy: existing user/manual scenarios are
  // preserved and must never be overwritten by an AI regeneration unless the
  // caller explicitly opts into force.
  if (!force) {
    const existingRows = await prisma.aiTest.findMany({
      where: { snapshotId },
      select: { id: true, metaJson: true, filePath: true },
    });
    const hasUserEditedScenario = existingRows.some((row) => {
      try {
        const meta = row?.metaJson ? JSON.parse(row.metaJson) : {};
        return (meta.requests || []).some(
          (request) =>
            request?.userEdited === true ||
            ["USER_ADDED", "USER_MODIFIED"].includes(
              String(request?.origin || "").toUpperCase(),
            ),
        );
      } catch (parseError) {
        console.warn(
          "[Integration AI] Could not inspect existing scenario ownership:",
          parseError?.message || parseError,
        );
        return false;
      }
    });
    if (hasUserEditedScenario) {
      throw new ServiceError(
        "Cannot overwrite user-edited integration scenarios. Set force=true or edit the existing scenario directly.",
        409,
      );
    }
  }

  const payload = {
    mode: "INTEGRATION_GENERATION",
    framework: normFramework,
    targetEndpoints,
    force,
    model,
    validationMode,
    fastGeneration: validationMode !== "full",
  };
  const job = await createSnapshotJob({
    projectId: snapshot.projectId,
    snapshotId,
    userId,
    type: "AI_TESTS",
    payloadJson: payload,
    requestId,
  });
  if (!job.reused) await addJobToQueue("AI_TESTS", job.id, payload);

  return {
    job,
    message: "Integration test generation job queued successfully.",
  };
};

/**
 * Task 4.3: Pipeline execution for generating integration tests
 */
export const runIntegrationGenerationPipeline = async ({
  jobId,
  snapshotId,
  projectId,
  framework = "SUPERTEST",
  targetEndpoints = [],
  force = false,
  validationMode = "fast",
  abortSignal = null,
  model,
}) => {
  // Integration Test generation targets Jest + Supertest exclusively (Playwright remains reserved for System/E2E tests)
  void framework;
  const normFramework = "SUPERTEST";
  await updateJobStatus({ jobId, progress: 10, status: "RUNNING" }).catch(
    () => {},
  );
  await addJobLog(
    jobId,
    "INFO",
    `[Integration AI] Starting test generation for framework: ${normFramework}`,
  ).catch(() => {});

  // 1. Load source code & extract valid endpoints
  await updateJobStatus({ jobId, progress: 25 }).catch(() => {});
  await addJobLog(
    jobId,
    "INFO",
    "[Integration AI] Scanning Router and Controller source code...",
  ).catch(() => {});
  const sourceCode = await loadSourceCode(snapshotId).catch(() => []);
  const allEndpoints = extractValidEndpoints(sourceCode);

  let endpointsToGenerate = allEndpoints;
  if (Array.isArray(targetEndpoints) && targetEndpoints.length > 0) {
    const targetSet = new Set(
      targetEndpoints.map((t) =>
        typeof t === "string"
          ? t.trim().toUpperCase()
          : `${t.method} ${t.path}`.trim().toUpperCase(),
      ),
    );
    endpointsToGenerate = allEndpoints.filter(
      (ep) =>
        targetSet.has(
          `${ep.method.toUpperCase()} ${ep.fullPath || ep.path}`.toUpperCase(),
        ) ||
        targetSet.has(`${ep.method.toUpperCase()} ${ep.path}`.toUpperCase()),
    );
    if (endpointsToGenerate.length === 0) {
      endpointsToGenerate = targetEndpoints.map((t) => {
        const parts =
          typeof t === "string"
            ? t.trim().split(/\s+/)
            : [t.method || "GET", t.path || "/api"];
        const method = parts.length > 1 ? parts[0].toUpperCase() : "GET";
        const routePath = parts.length > 1 ? parts[1] : parts[0];
        return { method, path: routePath, fullPath: routePath };
      });
    }
  } else if (endpointsToGenerate.length === 0) {
    endpointsToGenerate = [{ method: "GET", path: "/api", fullPath: "/api" }];
  }

  // 2. Gather preserved existing scenarios so Setup generation respects language and skips already-covered cases
  const snapshotRecord = await prisma.projectSnapshot
    .findUnique({
      where: { id: snapshotId },
      select: { rootDir: true },
    })
    .catch(() => null);
  const originalSnapshotRoot = snapshotRecord?.rootDir
    ? normalizeDiskPath(snapshotRecord.rootDir) || snapshotRecord.rootDir
    : null;
  const operation = currentProjectOperation();
  const operationSnapshotRoot = operation?.rootDir
    ? path.join(operation.rootDir, operation.analysisRelative || "")
    : null;
  // AI_TESTS runs in an isolated workspace that intentionally excludes
  // node_modules. Use that workspace for reads/runs and link the already
  // installed dependencies from the canonical snapshot before verification;
  // otherwise this pipeline falls back to npm install on every generation.
  const resolvedSnapshotRoot = operationSnapshotRoot || originalSnapshotRoot;
  if (
    operationSnapshotRoot &&
    originalSnapshotRoot &&
    path.resolve(operationSnapshotRoot) !== path.resolve(originalSnapshotRoot)
  ) {
    try {
      const { ensureWorkspaceNodeModulesLinked } =
        await import("./dependencyResolution.service.js");
      ensureWorkspaceNodeModulesLinked(
        originalSnapshotRoot,
        operationSnapshotRoot,
      );
    } catch (linkError) {
      console.warn(
        "[Integration AI] Could not link existing project dependencies into the operation workspace:",
        linkError?.message || linkError,
      );
    }
  }
  const isTargetedBatch =
    Array.isArray(targetEndpoints) && targetEndpoints.length > 0;
  const backendSubdir =
    resolvedSnapshotRoot && fs.existsSync(resolvedSnapshotRoot)
      ? ["server", "backend", "api"].find(
          (sub) =>
            fs.existsSync(
              path.join(resolvedSnapshotRoot, sub, "package.json"),
            ) || fs.existsSync(path.join(resolvedSnapshotRoot, sub, "src")),
        ) || ""
      : "";
  const baseTargetFilePath =
    normFramework === "PLAYWRIGHT_API"
      ? "tests/api/api-integration.spec.js"
      : "tests/integration/api-integration.test.js";
  const defaultTargetFilePath = backendSubdir
    ? `${backendSubdir}/${baseTargetFilePath}`
    : baseTargetFilePath;

  const previousIntegrationRows = await prisma.aiTest
    .findMany({
      where: { snapshotId },
      select: { id: true, metaJson: true, filePath: true, content: true },
    })
    .catch(() => []);
  const previousIntegrationAiTests =
    previousIntegrationRows.filter(isIntegrationAiRow);
  const previousIdsToDelete = [];
  const previousRowsToPrune = [];
  const keptFilePaths = new Set();
  const replacedAiFilePaths = new Set();
  const staleTitleSet = new Set();
  const normalizeRelPath = (p) =>
    String(p || "")
      .replace(/\\/g, "/")
      .replace(/^\/+/, "")
      .toLowerCase();
  const addReplacedAiPathVariants = (rawPath) => {
    const norm = normalizeRelPath(rawPath);
    if (!norm) return;
    replacedAiFilePaths.add(norm);
    const stripped = norm.replace(/^(?:server|backend|api)\//, "");
    replacedAiFilePaths.add(stripped);
    if (backendSubdir) {
      replacedAiFilePaths.add(`${backendSubdir.toLowerCase()}/${stripped}`);
    }
  };

  for (const row of previousIntegrationAiTests) {
    let parsedMeta = {};
    try {
      parsedMeta = row?.metaJson ? JSON.parse(row.metaJson) : {};
    } catch (_) {}
    const rowReqs = Array.isArray(parsedMeta.requests)
      ? parsedMeta.requests
      : [];

    if (!isTargetedBatch) {
      previousIdsToDelete.push(row.id);
      if (row.filePath) addReplacedAiPathVariants(row.filePath);
      for (const r of rowReqs) {
        const title = String(r.testName || r.title || "").trim();
        if (title) staleTitleSet.add(title);
      }
      continue;
    }

    const matchingReqs = rowReqs.filter((r) =>
      Boolean(findMatchingEndpoint(endpointsToGenerate, r)),
    );
    const nonMatchingReqs = rowReqs.filter(
      (r) => !findMatchingEndpoint(endpointsToGenerate, r),
    );

    if (rowReqs.length === 0 || nonMatchingReqs.length === 0) {
      if (rowReqs.length > 0) {
        previousIdsToDelete.push(row.id);
        if (row.filePath) addReplacedAiPathVariants(row.filePath);
        for (const r of matchingReqs) {
          const title = String(r.testName || r.title || "").trim();
          if (title) staleTitleSet.add(title);
        }
      } else if (row.filePath) {
        keptFilePaths.add(normalizeRelPath(row.filePath));
      }
      continue;
    }

    if (matchingReqs.length > 0) {
      let updatedContent = String(row.content || "");
      try {
        updatedContent = pruneScenariosFromCode(
          updatedContent,
          rowReqs,
          matchingReqs,
        );
      } catch (_) {}
      const updatedMeta = { ...parsedMeta, requests: nonMatchingReqs };
      previousRowsToPrune.push({
        id: row.id,
        content: updatedContent,
        metaJson: JSON.stringify(updatedMeta),
      });
      for (const r of matchingReqs) {
        const title = String(r.testName || r.title || "").trim();
        if (title) staleTitleSet.add(title);
      }
    }
    if (row.filePath) {
      keptFilePaths.add(normalizeRelPath(row.filePath));
    }
  }
  if (!isTargetedBatch) {
    addReplacedAiPathVariants(defaultTargetFilePath);
  }

  const rawExistingSuites = resolvedSnapshotRoot
    ? await discoverProjectIntegrationTests(resolvedSnapshotRoot).catch(
        () => [],
      )
    : [];
  const existingSuites = rawExistingSuites.filter((s) => {
    const norm = normalizeRelPath(s?.filePath);
    if (!norm) return false;
    if (replacedAiFilePaths.has(norm)) return false;
    if (
      !isTargetedBatch &&
      force &&
      /(?:^|\/)api-integration(?:-\d+)?\.(?:test|spec)\.[cm]?[jt]s$/i.test(norm)
    ) {
      replacedAiFilePaths.add(norm);
      return false;
    }
    return true;
  });
  const existingReqs = existingSuites.flatMap((s) =>
    (s.requests || []).map((r) => ({ ...r, filePath: s.filePath })),
  );

  endpointsToGenerate = endpointsToGenerate.map((ep) => {
    const epMethod = String(ep.method || "GET").toUpperCase();
    const epRegex = routePathRegex(ep.fullPath || ep.path);
    const matchedExisting = existingReqs.filter((r) => {
      if (String(r.method || "").toUpperCase() !== epMethod) return false;
      const cleanReq =
        String(r.path || "/")
          .split("?")[0]
          .replace(/\/+$/, "") || "/";
      return epRegex.test(cleanReq);
    });
    const requiredCases = getEndpointRequiredCases(ep);
    const coveredKeys = new Set();
    const existingScenarios = matchedExisting.map((r) => {
      const caseKey = getScenarioCaseKey({
        title: r.testName,
        expectedStatus: r.expectedStatus,
        expectedStatuses: r.expectedStatuses,
        category: r.category,
      });
      coveredKeys.add(caseKey);
      const matchedDef = requiredCases.find((rc) => rc.key === caseKey);
      return {
        testName: r.testName,
        expectedStatus: r.expectedStatus,
        caseKey,
        caseLabel: matchedDef?.label || caseKey,
      };
    });
    return {
      ...ep,
      existingScenarios,
      // Existing project tests already satisfy their case slot for generation purposes.
      // Keep them in the workspace and generate only the missing case categories.
      missingCoverageRequested: requiredCases
        .filter((rc) => !coveredKeys.has(rc.key))
        .map((rc) => rc.promptHint),
    };
  });

  const endpointsNeedingGeneration = endpointsToGenerate.filter(
    (ep) =>
      Array.isArray(ep.missingCoverageRequested) &&
      ep.missingCoverageRequested.length > 0,
  );
  if (endpointsNeedingGeneration.length === 0) {
    let alreadyMeetsCoverageGoal = false;
    if (!force && prisma.testRun?.findFirst) {
      const latestSupertestRun = await prisma.testRun
        .findFirst({
          where: { snapshotId, type: "SUPERTEST" },
          orderBy: { createdAt: "desc" },
          select: {
            passedTests: true,
            failedTests: true,
            coverageLinesPct: true,
            coverageBranchesPct: true,
            coverageFunctionsPct: true,
            coverageStatementsPct: true,
          },
        })
        .catch(() => null);
      if (
        latestSupertestRun &&
        (latestSupertestRun.passedTests || 0) > 0 &&
        (latestSupertestRun.failedTests || 0) === 0
      ) {
        const runAvg =
          ((Number(latestSupertestRun.coverageLinesPct) || 0) +
            (Number(latestSupertestRun.coverageBranchesPct) || 0) +
            (Number(latestSupertestRun.coverageFunctionsPct) || 0) +
            (Number(latestSupertestRun.coverageStatementsPct) || 0)) /
          4;
        alreadyMeetsCoverageGoal = runAvg >= COVERAGE_TARGET_AVG_PCT;
      }
    }
    if (!force && alreadyMeetsCoverageGoal) {
      await addJobLog(
        jobId,
        "INFO",
        "[Integration AI] All required endpoint cases and >=90% backend code coverage are already satisfied by existing project tests. No duplicate AI scenarios were generated.",
      ).catch(() => {});
      await updateJobStatus({ jobId, progress: 100, status: "SUCCESS" }).catch(
        () => {},
      );
      return {
        aiTestId: null,
        filePath: null,
        scenariosCount: 0,
        telemetry: null,
        skipped: true,
      };
    }
    endpointsToGenerate = endpointsToGenerate.map((ep) => ({
      ...ep,
      missingCoverageRequested:
        Array.isArray(ep.missingCoverageRequested) &&
        ep.missingCoverageRequested.length > 0
          ? ep.missingCoverageRequested
          : [
              "Supplemental branch, validation, edge-case, and error-path HTTP scenarios to achieve >90% backend code coverage without duplicating existing scenario titles",
            ],
    }));
  }

  // 2.5 Build multi-scenario prompt
  await updateJobStatus({ jobId, progress: 45 }).catch(() => {});
  await addJobLog(
    jobId,
    "INFO",
    `[Integration AI] Thu thập AST context & sinh prompt cho ${endpointsToGenerate.length} API endpoint...`,
  ).catch(() => {});

  const hydratedTestFiles = existingSuites.map((s) => {
    let content = s.content || "";
    if (!content && s.filePath && resolvedSnapshotRoot) {
      try {
        const absTest = path.isAbsolute(s.filePath)
          ? s.filePath
          : path.join(resolvedSnapshotRoot, s.filePath);
        if (fs.existsSync(absTest)) {
          content = fs.readFileSync(absTest, "utf8");
        }
      } catch (readErr) {
        console.warn(
          "[Integration AI] Could not read existing test file:",
          readErr?.message,
        );
      }
    }
    return { path: s.filePath, content };
  });

  const targetFilePath = pickNonCollidingTargetFilePath(
    defaultTargetFilePath,
    isTargetedBatch ? keptFilePaths : new Set(),
    resolvedSnapshotRoot,
    replacedAiFilePaths,
  );

  const moduleSystem = detectProjectModuleSystem(
    resolvedSnapshotRoot,
    (sourceCode || []).map((f) => String(f?.content || "")),
  );
  const prompt = buildIntegrationTestPrompt({
    endpoints: endpointsToGenerate,
    sourceCode,
    testFiles: hydratedTestFiles,
    framework: normFramework.toLowerCase(),
    targetFilePath,
    moduleSystem,
  });

  // 3. Call LLM
  await updateJobStatus({ jobId, progress: 70 }).catch(() => {});
  await addJobLog(
    jobId,
    "INFO",
    "[Integration AI] Đang gửi yêu cầu tới mô hình AI LLM...",
  ).catch(() => {});

  // Bound one provider generation. Otherwise the shared AI pool can retry
  // slow/overloaded slots for several minutes before verification starts.
  const configuredAiRequestTimeout = Number.parseInt(
    process.env.COVAI_INTEGRATION_AI_REQUEST_TIMEOUT_MS || "45000",
    10,
  );
  const integrationAiRequestTimeoutMs = Number.isFinite(
    configuredAiRequestTimeout,
  )
    ? Math.max(30000, Math.min(90000, configuredAiRequestTimeout))
    : 45000;
  const configuredAiTotalTimeout = Number.parseInt(
    process.env.COVAI_INTEGRATION_AI_TOTAL_TIMEOUT_MS || "90000",
    10,
  );
  const integrationAiTotalTimeoutMs = Number.isFinite(configuredAiTotalTimeout)
    ? Math.max(
        integrationAiRequestTimeoutMs,
        Math.min(150000, configuredAiTotalTimeout),
      )
    : 90000;
  const configuredAiAttempts = Number.parseInt(
    process.env.COVAI_INTEGRATION_AI_MAX_ATTEMPTS || "1",
    10,
  );
  const integrationAiMaxAttempts = Number.isFinite(configuredAiAttempts)
    ? Math.max(1, Math.min(2, configuredAiAttempts))
    : 1;
  await addJobLog(
    jobId,
    "INFO",
    `[Integration AI] Provider deadline: ${Math.ceil(integrationAiTotalTimeoutMs / 1000)}s total, ${integrationAiMaxAttempts} attempt(s).`,
  ).catch((logError) => {
    console.warn(
      "[Integration AI] Could not write provider deadline log:",
      logError?.message || logError,
    );
  });

  // One prompt covers every endpoint and returns a very long file. The fast Gemini
  // pool answers it well within the deadline; the OpenAI slots time out first.
  const preferGeminiPool = !model || /^gemini/i.test(String(model));
  const callStart = Date.now();
  const aiResponse = await generateText(prompt, model || null, {
    taskType: "integration",
    temperature: 0.2,
    maxOutputTokens: 16384,
    requestTimeoutMs: integrationAiRequestTimeoutMs,
    totalTimeoutMs: integrationAiTotalTimeoutMs,
    maxAttempts: integrationAiMaxAttempts,
    retryBaseDelayMs: 500,
    preferGeminiPool,
    allowOpenAiFallback: !preferGeminiPool,
    signal: abortSignal,
    returnTelemetry: true,
  });
  const aiResponseText =
    typeof aiResponse === "object" && aiResponse?.text !== undefined
      ? aiResponse.text
      : aiResponse;
  if (!aiResponseText || !aiResponseText.trim()) {
    throw new ServiceError("Mô hình AI trả về phản hồi rỗng", 500);
  }
  const telemetry = aiResponse?.telemetry || {
    durationMs: Date.now() - callStart,
    durationSeconds: Number(((Date.now() - callStart) / 1000).toFixed(2)),
    tokens: {
      prompt: Math.max(1, Math.round(prompt.length / 4)),
      completion: Math.max(1, Math.round((aiResponseText || "").length / 4)),
      total: Math.max(
        2,
        Math.round((prompt.length + (aiResponseText || "").length) / 4),
      ),
    },
    model: model || "gemini-3.5-flash-lite",
  };

  // 4. Extract and validate generated code
  await updateJobStatus({ jobId, progress: 85 }).catch(() => {});
  await addJobLog(
    jobId,
    "INFO",
    "[Integration AI] Kiểm duyệt an toàn cú pháp Babel AST...",
  ).catch(() => {});

  const extractRawGeneratedCode = (rawResponseText) => {
    let extracted = "";
    try {
      let jsonStr = String(rawResponseText || "").trim();
      const fencedJsonMatch = jsonStr.match(
        /^```(?:json)?\s*([\s\S]*?)\s*```$/i,
      );
      if (fencedJsonMatch && fencedJsonMatch[1]) {
        jsonStr = fencedJsonMatch[1].trim();
      } else {
        const firstBrace = jsonStr.indexOf("{");
        const lastBrace = jsonStr.lastIndexOf("}");
        if (firstBrace !== -1 && lastBrace > firstBrace) {
          jsonStr = jsonStr.slice(firstBrace, lastBrace + 1);
        } else {
          jsonStr = jsonStr
            .replace(/^```(?:json)?\s*/i, "")
            .replace(/\s*```$/i, "")
            .trim();
        }
      }
      const parsed = JSON.parse(jsonrepair(jsonStr));
      if (Array.isArray(parsed?.tests) && parsed.tests.length > 0) {
        extracted = parsed.tests
          .map((t) => t.content)
          .filter(Boolean)
          .join("\n\n");
      } else if (parsed?.content) {
        extracted = parsed.content;
      } else if (typeof parsed === "string") {
        extracted = parsed;
      }
    } catch (_) {
      // Fallback: extract raw markdown code block when response is not JSON
    }

    if (!extracted) {
      const codeMatch = String(rawResponseText || "").match(
        /```(?:javascript|js|typescript|ts)?\s*([\s\S]*)```/i,
      );
      extracted =
        codeMatch?.[1]?.trim() || String(rawResponseText || "").trim();
    }

    const innerMatch = extracted.match(
      /^```(?:javascript|js|typescript|ts)?\s*([\s\S]*?)\s*```$/i,
    );
    if (innerMatch?.[1]) extracted = innerMatch[1].trim();
    return extracted;
  };

  const parseAndDeduplicateResponse = (rawResponseText) => {
    let extracted = extractRawGeneratedCode(rawResponseText);

    if (extracted) {
      extracted = safeSingletonSpies(extracted);
      try {
        const deduped = deduplicateAstDeclarations(extracted, {
          filePath: targetFilePath,
        });
        if (deduped?.changed && deduped.code) extracted = deduped.code;
      } catch (dedupErr) {
        console.warn(
          "[Integration AI] AST declaration deduplication warning:",
          dedupErr?.message,
        );
      }
      if (resolvedSnapshotRoot && fs.existsSync(resolvedSnapshotRoot)) {
        extracted = resolveRelativeProjectImports(
          extracted,
          resolvedSnapshotRoot,
          targetFilePath,
        );
      }
      // Deterministic safety net 1: if AI manually mocked Stripe objects (cs_* / pi_*) without a `created` Unix timestamp,
      // inject `created` so `new Date(obj.created * 1000).toISOString()` never throws RangeError: Invalid time value.
      if (
        /(?:unstable_mockModule|mock)\s*\(\s*['"]stripe['"]/.test(extracted)
      ) {
        extracted = extracted.replace(
          /(\{\s*id\s*:\s*(?:['"](?:cs|pi)_[^'"]*['"]|id\b(?:\s*\|\|\s*['"](?:cs|pi)_[^'"]*['"])?))(?![^{}]*\bcreated\s*:)/g,
          "$1, created: Math.floor(Date.now() / 1000)",
        );
        extracted = extracted.replace(
          /(retrieve\s*:\s*jest\.fn\(\)\.mockImplementation\(\s*(?:async\s*)?\(?\s*([a-zA-Z_$][\w$]*)\s*\)?\s*=>\s*\{)(?![\s\S]{0,120}\.trim\(\))/,
          "$1\n              if (!$2 || !String($2).trim()) { throw new Error('Invalid id'); }",
        );
      }
      // Deterministic safety net 2: in ESM tests, CommonJS setupFilesAfterEnv cannot intercept ESM `import` of `@google/generative-ai`.
      // If the project imports `@google/generative-ai` and the generated ESM test forgot to mock it, inject a deterministic mock before the app import.
      const projectUsesGenAi = (sourceCode || []).some((f) =>
        /@google\/generative-ai/.test(String(f?.content || "")),
      );
      if (
        projectUsesGenAi &&
        /\bawait\s+import\s*\(/.test(extracted) &&
        !/(?:unstable_mockModule|mock)\s*\(\s*['"]@google\/generative-ai['"]/.test(
          extracted,
        )
      ) {
        const genAiMockSnippet = [
          `await jest.unstable_mockModule('@google/generative-ai', () => ({`,
          `  GoogleGenerativeAI: jest.fn().mockImplementation(() => ({`,
          `    getGenerativeModel: jest.fn().mockReturnValue({`,
          `      generateContent: jest.fn().mockResolvedValue({ response: { text: () => JSON.stringify({ summary: 'Mock AI summary.', topics: ['Technology'] }), usageMetadata: { totalTokenCount: 30 } } }),`,
          `      startChat: jest.fn().mockReturnValue({ sendMessage: jest.fn().mockResolvedValue({ response: { text: () => 'Mock AI chat response.', usageMetadata: { totalTokenCount: 30 } } }) }),`,
          `    }),`,
          `  })),`,
          `}));`,
          ``,
        ].join("\n");
        extracted = extracted.replace(
          /^((?:const|let|var)\s+[^\n;]*?=\s*await\s+import\s*\()/m,
          `${genAiMockSnippet}$1`,
        );
      }
      extracted = ensureEsmJestGlobalsImports(extracted);
    }

    validateIntegrationTestCode(extracted, normFramework.toLowerCase());
    // A CommonJS project cannot load an ESM test file under Jest; send it
    // through the syntax-repair pass instead of saving a suite that never runs.
    if (
      moduleSystem === "commonjs" &&
      !normFramework.toLowerCase().includes("playwright")
    ) {
      assertCommonJsCompatibleTest(extracted);
    }
    return extracted;
  };

  let cleanedCode;
  const coverageScenarioNames = new Set();
  let suiteLoadError = null;
  try {
    cleanedCode = parseAndDeduplicateResponse(aiResponseText);
  } catch (initialParseErr) {
    const isSyntaxOrEmpty =
      /AST syntax error|Generated test code is empty/i.test(
        initialParseErr?.message || "",
      );
    if (!isSyntaxOrEmpty || abortSignal?.aborted) {
      throw initialParseErr;
    }
    await addJobLog(
      jobId,
      "WARN",
      `[Integration AI] Phát hiện lỗi cú pháp trong mã test vừa sinh (${initialParseErr.message}). Đang yêu cầu AI tự sửa cú pháp...`,
    ).catch(() => {});
    const brokenCode = extractRawGeneratedCode(aiResponseText);
    const syntaxRepairPrompt = [
      `You are a Principal Node.js QA Engineer.`,
      `The generated ${normFramework} integration test file below failed Babel AST parsing with:`,
      `\`${initialParseErr.message}\``,
      ``,
      `Fix ONLY the JavaScript syntax error(s) so the entire file parses cleanly (ensure all blocks, parentheses, template literals, and strings are closed properly; do not drop endpoints).`,
      `Return ONLY valid JSON inside \`\`\`json\`\`\`:`,
      `\`\`\`json`,
      `{`,
      `  "content": "// Complete, syntactically valid test file..."`,
      `}`,
      `\`\`\``,
      ``,
      `### BROKEN TEST FILE:`,
      `\`\`\`javascript`,
      brokenCode.slice(0, 32000),
      `\`\`\``,
    ].join("\n");
    const repairedResp = await generateText(syntaxRepairPrompt, model || null, {
      taskType: "integration",
      temperature: 0.1,
      maxOutputTokens: 16384,
      requestTimeoutMs: integrationAiRequestTimeoutMs,
      totalTimeoutMs: integrationAiTotalTimeoutMs,
      preferGeminiPool,
      allowOpenAiFallback: !preferGeminiPool,
      signal: abortSignal,
      returnTelemetry: true,
    });
    const repairedText =
      typeof repairedResp === "object" && repairedResp?.text !== undefined
        ? repairedResp.text
        : repairedResp;
    cleanedCode = parseAndDeduplicateResponse(repairedText);
  }

  const evaluateGeneratedCompleteness = (
    code,
    filePath,
    endpointsToGenerate = [],
  ) => {
    const parsedRequests = extractTestRequests(code, filePath);

    const coveredByEpKey = new Map();
    const unexpectedRequests = [];

    for (const r of parsedRequests) {
      const matchedEp = findMatchingEndpoint(endpointsToGenerate, r);
      if (!matchedEp) {
        unexpectedRequests.push({
          method: String(r.method || "GET").toUpperCase(),
          path: r.path || "/",
          testName: r.testName || "Unnamed scenario",
        });
        continue;
      }
      const epKey = `${String(matchedEp.method || "GET").toUpperCase()} ${matchedEp.fullPath || matchedEp.path || "/"}`;
      const caseKey = getScenarioCaseKey({
        title: r.testName,
        expectedStatus: r.expectedStatus,
        expectedStatuses: r.expectedStatuses,
      });
      const set = coveredByEpKey.get(epKey) || new Set();
      set.add(caseKey);
      coveredByEpKey.set(epKey, set);
    }

    let coveredCasesCount = 0;
    let totalRequiredCases = 0;
    const missingCases = [];

    for (const ep of endpointsToGenerate) {
      const epMethod = String(ep.method || "GET").toUpperCase();
      const epPath = ep.fullPath || ep.path || "/";
      const epKey = `${epMethod} ${epPath}`;
      // Cases that existing project tests already cover were not requested, so they are not missing here.
      const ownedCases = new Set(
        (ep.existingScenarios || []).map((existing) => existing.caseKey),
      );
      const requiredCases = getEndpointRequiredCases(ep).filter(
        (rc) => !ownedCases.has(rc.key),
      );
      totalRequiredCases += requiredCases.length;
      const present = coveredByEpKey.get(epKey) || new Set();
      const missing = [];
      for (const rc of requiredCases) {
        if (present.has(rc.key)) {
          coveredCasesCount++;
        } else {
          missing.push(rc.promptHint || rc.label || rc.key);
        }
      }
      if (missing.length > 0) {
        missingCases.push({
          epKey,
          method: epMethod,
          path: epPath,
          missingLabels: missing,
        });
      }
    }

    return {
      parsedRequests,
      coveredCasesCount,
      totalRequiredCases,
      missingCases,
      unexpectedRequests,
    };
  };

  // 4.5 Verify generated scenarios against real Jest/Supertest runner & auto-repair failures
  let verificationSummary = null;
  // Use Node's own lookup: the runner also resolves packages hoisted to a parent
  // folder, so checking only <root>/node_modules skipped verification needlessly.
  const canResolveFrom = (dir, packageName) => {
    try {
      createRequire(path.join(dir, "package.json")).resolve(
        `${packageName}/package.json`,
      );
      return true;
    } catch (resolveErr) {
      if (resolveErr?.code === "ERR_PACKAGE_PATH_NOT_EXPORTED") return true;
      if (resolveErr?.code === "MODULE_NOT_FOUND") return false;
      throw resolveErr;
    }
  };
  const checkHasRunnableJestAndSupertest = () =>
    Boolean(
      resolvedSnapshotRoot &&
      fs.existsSync(resolvedSnapshotRoot) &&
      ["", "server", "backend", "api"]
        .map((sub) => path.join(resolvedSnapshotRoot, sub))
        .some(
          (dir) =>
            fs.existsSync(dir) &&
            canResolveFrom(dir, "jest") &&
            canResolveFrom(dir, "supertest"),
        ),
    );
  let hasRunnableJestAndSupertest = checkHasRunnableJestAndSupertest();
  if (
    !hasRunnableJestAndSupertest &&
    resolvedSnapshotRoot &&
    fs.existsSync(resolvedSnapshotRoot) &&
    !abortSignal?.aborted
  ) {
    try {
      await addJobLog(
        jobId,
        "INFO",
        "[Integration AI] Đang chuẩn bị dependencies (jest/supertest) để xác minh kịch bản AI...",
      ).catch(() => {});
      await ensureProjectDependencies(jobId, resolvedSnapshotRoot);
      hasRunnableJestAndSupertest = checkHasRunnableJestAndSupertest();
      if (!hasRunnableJestAndSupertest) {
        await installIntegrationDependencies({
          rootDir: resolvedSnapshotRoot,
          framework: "supertest",
          jobId,
        });
        hasRunnableJestAndSupertest = checkHasRunnableJestAndSupertest();
      }
    } catch (depErr) {
      console.warn(
        "[Integration AI] Dependency install before verification warning:",
        depErr?.message,
      );
      await addJobLog(
        jobId,
        "WARN",
        `[Integration AI] Không thể cài dependencies tự động để xác minh: ${depErr?.message || "Unknown error"}`,
      ).catch(() => {});
    }
  }

  if (hasRunnableJestAndSupertest && !abortSignal?.aborted) {
    const absCandidatePath = resolveAndValidateAiTestPath(
      resolvedSnapshotRoot,
      targetFilePath,
    );
    const hadOriginalFile = fs.existsSync(absCandidatePath);
    const originalFileContent = hadOriginalFile
      ? fs.readFileSync(absCandidatePath, "utf8")
      : null;
    let restoreEntries = () => {};
    let bestCode = cleanedCode;
    let bestCoveredCases = -1;
    let bestPassed = -1;
    let bestFailed = Number.POSITIVE_INFINITY;
    let bestFailureSummary = null;
    let bestFailures = [];
    let bestCoverage = null;
    let bestScenarios = [];
    let bestDurationMs = 0;
    const withheldScenarios = [];

    try {
      restoreEntries =
        await prepareExpressEntriesForSupertest(resolvedSnapshotRoot);
      const configuredPasses = Number.parseInt(
        process.env.COVAI_INTEGRATION_GENERATION_VERIFY_PASSES || "3",
        10,
      );
      const maxVerifyPasses = Number.isFinite(configuredPasses)
        ? Math.max(1, Math.min(4, configuredPasses))
        : 3;
      // A repair costs another AI call plus another run; allow enough budget
      // so missing required contract cases and failing tests can be completed.
      const configuredRepairBudget = Number.parseInt(
        process.env.COVAI_INTEGRATION_REPAIR_START_BUDGET_MS || "90000",
        10,
      );
      const repairStartBudgetMs = Number.isFinite(configuredRepairBudget)
        ? Math.max(0, configuredRepairBudget)
        : 90000;
      const configuredRunnerTimeout = Number.parseInt(
        process.env.COVAI_INTEGRATION_GENERATION_RUNNER_TIMEOUT_MS || "45000",
        10,
      );
      const runnerTimeoutMs = Number.isFinite(configuredRunnerTimeout)
        ? Math.max(30000, Math.min(120000, configuredRunnerTimeout))
        : 45000;

      const existingRunnableSupertestPaths = (existingSuites || [])
        .map((s) =>
          s?.filePath
            ? path.isAbsolute(s.filePath)
              ? s.filePath
              : path.resolve(resolvedSnapshotRoot, s.filePath)
            : null,
        )
        .filter(
          (absP) =>
            absP &&
            fs.existsSync(absP) &&
            path.resolve(absP) !== path.resolve(absCandidatePath),
        );

      const runCandidate = async (code, { extraTestFiles = [] } = {}) => {
        const adaptedForExec =
          normFramework === "PLAYWRIGHT_API" || /@playwright\/test/.test(code)
            ? adaptPlaywrightApiCodeForJest(
                code,
                resolvedSnapshotRoot,
                absCandidatePath,
              )
            : code;
        const execCode = await transformTestCodeForProject(
          adaptedForExec,
          resolvedSnapshotRoot,
          absCandidatePath,
        );
        fs.mkdirSync(path.dirname(absCandidatePath), { recursive: true });
        fs.writeFileSync(absCandidatePath, execCode, "utf8");

        const filesToRun = [absCandidatePath, ...extraTestFiles];
        const runResult = await runSupertest(
          jobId,
          resolvedSnapshotRoot,
          null,
          filesToRun,
          {
            useLiveDatabase: false,
            signal: abortSignal,
            timeoutMs: runnerTimeoutMs,
          },
        ).catch((err) => ({
          exitCode: 1,
          stderr: err?.message || "Execution failed",
          stdout: "",
          coverageDir: null,
        }));

        const parsedJest = runResult?.coverageDir
          ? parseJestResults(runResult.coverageDir, {
              rootDir: resolvedSnapshotRoot,
            })
          : null;
        const reportPath =
          runResult?.coverageDir &&
          path.join(runResult.coverageDir, "test-results.json");
        const report =
          reportPath && fs.existsSync(reportPath)
            ? JSON.parse(fs.readFileSync(reportPath, "utf8"))
            : null;
        const allSuites = report?.testResults || [];
        const resolvedCandidateNorm = path
          .resolve(absCandidatePath)
          .replace(/\\/g, "/")
          .toLowerCase();
        const candidateSuites =
          extraTestFiles.length > 0 && allSuites.length > 0
            ? allSuites.filter(
                (s) =>
                  s?.name &&
                  path.resolve(s.name).replace(/\\/g, "/").toLowerCase() ===
                    resolvedCandidateNorm,
              )
            : allSuites;
        const effectiveSuites =
          candidateSuites.length > 0 ? candidateSuites : allSuites;

        const candidateScenarios =
          extraTestFiles.length > 0
            ? effectiveSuites.flatMap((suite) =>
                (suite.assertionResults || []).map((item) => ({
                  title: item.title,
                  suiteName: Array.isArray(item.ancestorTitles)
                    ? item.ancestorTitles.join(" > ")
                    : "",
                  status: item.status,
                  durationMs: Number(item.duration || 0),
                  failureMessages: item.failureMessages || [],
                })),
              )
            : Array.isArray(parsedJest?.scenarios)
              ? parsedJest.scenarios
              : [];

        return {
          runResult,
          // Set when the candidate file itself could not be loaded, so that none of its tests ran.
          loadError:
            effectiveSuites.length > 0 &&
            !effectiveSuites.some((suite) => suite.assertionResults?.length)
              ? String(
                  effectiveSuites[0].message ||
                    "The test file could not be loaded.",
                )
              : null,
          // The next run writes to the same folder, so the numbers are read now.
          coverage: readRunCoverage(runResult?.coverageDir),
          scenarios: candidateScenarios,
          durationMs: Number(parsedJest?.durationMs || 0),
          // Raw titles keep their describe() ancestors, which is what maps a failure back to its source.
          failures: effectiveSuites
            .flatMap((suite) => suite.assertionResults || [])
            .filter((item) => item.status === "failed"),
        };
      };

      const withExistingImports = (code) =>
        ensureEsmJestGlobalsImports(
          ensureJestMockHygiene(
            sanitizeEsmNamespaceMutations(
              ensureAutoVivifyingPrismaMock(
                repairLocalSpecifiers(code, {
                  rootDir: resolvedSnapshotRoot,
                  testFile: targetFilePath,
                }),
              ),
            ),
          ),
        );

      const mergeIstanbulCoverage = (baseCov, candidateCov) => {
        if (!baseCov) return candidateCov;
        if (!candidateCov) return baseCov;
        const merged = {};
        const keyByNorm = new Map();
        const normKey = (k) =>
          String(k || "")
            .replace(/\\/g, "/")
            .toLowerCase();
        for (const [k, entry] of Object.entries(candidateCov)) {
          if (!entry || typeof entry !== "object") continue;
          merged[k] = {
            ...entry,
            s: { ...(entry.s || {}) },
            f: { ...(entry.f || {}) },
            b: Object.fromEntries(
              Object.entries(entry.b || {}).map(([bk, arr]) => [
                bk,
                Array.isArray(arr) ? [...arr] : arr,
              ]),
            ),
          };
          keyByNorm.set(normKey(k), k);
        }
        for (const [k, extra] of Object.entries(baseCov)) {
          if (!extra || typeof extra !== "object") continue;
          const targetKey = keyByNorm.get(normKey(k)) || k;
          if (!merged[targetKey]) {
            merged[targetKey] = extra;
            keyByNorm.set(normKey(k), targetKey);
            continue;
          }
          const cur = merged[targetKey];
          for (const [sk, sv] of Object.entries(extra.s || {})) {
            cur.s[sk] = (Number(cur.s[sk]) || 0) + (Number(sv) || 0);
          }
          for (const [fk, fv] of Object.entries(extra.f || {})) {
            cur.f[fk] = (Number(cur.f[fk]) || 0) + (Number(fv) || 0);
          }
          for (const [bk, barr] of Object.entries(extra.b || {})) {
            if (!Array.isArray(barr)) continue;
            const curArr = Array.isArray(cur.b[bk]) ? cur.b[bk] : [];
            cur.b[bk] = barr.map(
              (v, idx) => (Number(curArr[idx]) || 0) + (Number(v) || 0),
            );
          }
        }
        return merged;
      };

      for (let pass = 1; pass <= maxVerifyPasses; pass++) {
        if (abortSignal?.aborted) break;
        cleanedCode = withExistingImports(cleanedCode);
        await updateJobStatus({
          jobId,
          progress: Math.min(92, 72 + pass * 5),
        }).catch(() => {});
        await addJobLog(
          jobId,
          "INFO",
          `[Integration AI] Chạy kiểm thử xác minh kịch bản sinh ra (lượt ${pass}/${maxVerifyPasses})...`,
        ).catch(() => {});

        const {
          runResult,
          scenarios,
          failures,
          coverage,
          durationMs,
          loadError,
        } = await runCandidate(cleanedCode);
        const totalTests = scenarios.length;
        const passedTests = scenarios.filter(
          (s) => s.status === "passed",
        ).length;
        const failedScenarios = scenarios.filter((s) => s.status === "failed");
        const failedTests = failedScenarios.length;
        const completeness = evaluateGeneratedCompleteness(
          cleanedCode,
          targetFilePath,
          endpointsToGenerate,
        );
        const coveredCasesCount = completeness.coveredCasesCount;
        const isComplete =
          completeness.missingCases.length === 0 &&
          completeness.unexpectedRequests.length === 0;

        const candidateLoaded = !loadError && totalTests > 0;
        const bestWasUnloadable = Boolean(suiteLoadError) && bestPassed <= 0;
        const isBetterCandidate =
          (candidateLoaded && bestWasUnloadable) ||
          (!(Boolean(loadError) && bestPassed > 0) &&
            (coveredCasesCount > bestCoveredCases ||
              (coveredCasesCount === bestCoveredCases &&
                ((totalTests > 0 && passedTests > bestPassed) ||
                  (passedTests === bestPassed && failedTests < bestFailed)))));
        if (isBetterCandidate) {
          bestCode = cleanedCode;
          bestCoveredCases = coveredCasesCount;
          bestPassed = passedTests;
          bestFailed = failedTests;
          bestFailures = failures;
          bestCoverage = coverage;
          bestScenarios = scenarios;
          bestDurationMs = Number(durationMs || 0);
          suiteLoadError = loadError;
        }

        verificationSummary = {
          passed:
            totalTests > 0 &&
            failedTests === 0 &&
            runResult.exitCode === 0 &&
            isComplete,
          totalTests,
          passedTests,
          failedTests,
          coveredCases: coveredCasesCount,
          totalRequiredCases: completeness.totalRequiredCases,
          attempts: pass,
        };

        if (verificationSummary.passed) {
          await addJobLog(
            jobId,
            "INFO",
            `[Integration AI] Xác minh thành công ${passedTests}/${totalTests} kịch bản pass 100% và bao phủ đủ ${coveredCasesCount}/${completeness.totalRequiredCases} case!`,
          ).catch(() => {});
          break;
        }

        const hasMissingRequiredCases = completeness.missingCases.length > 0;
        const hasRepairableFailure =
          failedTests > 0 ||
          totalTests === 0 ||
          runResult.exitCode !== 0 ||
          hasMissingRequiredCases;
        // Rewriting the whole file takes 35-45s. When >=55% of scenarios already pass, skip full-file rewrite:
        // failing tests are pruned cleanly below and both withheld failures + missing cases + uncovered branches
        // are resolved in parallel by extendIntegrationSuite in ~10s.
        const isMostlyPassing =
          totalTests > 0 &&
          passedTests >= Math.max(1, Math.floor(totalTests * 0.55));
        if (
          pass === maxVerifyPasses ||
          !hasRepairableFailure ||
          isMostlyPassing ||
          Date.now() - callStart > repairStartBudgetMs
        ) {
          cleanedCode = bestCode;
          verificationSummary = {
            ...verificationSummary,
            totalTests: bestPassed + bestFailed,
            passedTests: bestPassed,
            failedTests: bestFailed,
            coveredCases: bestCoveredCases,
          };
          await addJobLog(
            jobId,
            bestFailed > 0 || bestPassed === 0 ? "WARN" : "INFO",
            `[Integration AI] Verified by running the generated suite: ${bestPassed}/${bestPassed + bestFailed} scenarios passed.`,
          ).catch((logError) => {
            console.warn(
              "[Integration AI] Could not write verification log:",
              logError?.message || logError,
            );
          });
          break;
        }

        const failureDetails = [];
        if (loadError) {
          failureDetails.push(
            `SUITE MODULE LOAD ERROR (FIX THIS FIRST):\n${String(loadError).slice(0, 1500)}`,
          );
        }
        let saw500Got400 = false;
        let sawPaymentOrStripeFailure = false;
        let sawNotAConstructor = false;
        let saw400Got404 = false;
        for (const fsItem of failedScenarios.slice(0, 12)) {
          const msg = Array.isArray(fsItem.failureMessages)
            ? fsItem.failureMessages.join("\n")
            : fsItem.errorMessage || "";
          if (/Expected:\s*500[\s\S]*?Received:\s*400/i.test(msg)) {
            saw500Got400 = true;
          }
          if (/is not a constructor/i.test(msg)) {
            sawNotAConstructor = true;
          }
          if (
            /(?:Expected(?: value)?:\s*404[\s\S]*?Received array:\s*\[400|Expected:\s*400[\s\S]*?Received:\s*404)/i.test(
              msg,
            )
          ) {
            saw400Got404 = true;
          }
          if (/payment|checkout-session|stripe/i.test(fsItem.title || "")) {
            sawPaymentOrStripeFailure = true;
          }
          failureDetails.push(
            `FAILED: ${fsItem.title}\n${String(msg).slice(0, 1200)}`,
          );
        }
        const rawStderr = String(runResult?.stderr || "").trim();
        const rawStdout = String(runResult?.stdout || "").trim();
        // Put stderr BEFORE stdout so Jest's verbose --json payload on stdout never pushes controller console.error/TypeError/RangeError off the slice.
        const combinedLogs = [rawStderr, rawStdout].filter(Boolean).join("\n");
        const runtimeErrLines = combinedLogs
          .split(/\r?\n/)
          .filter((line) =>
            /(?:TypeError|RangeError|ReferenceError|SyntaxError|Invalid time value|is not a function|is not a constructor|console\.error|Error:)/i.test(
              line,
            ),
          )
          .slice(0, 25)
          .join("\n");
        if (runtimeErrLines) {
          failureDetails.push(
            `Extracted Runtime Exceptions:\n${runtimeErrLines}`,
          );
        }
        if (saw500Got400) {
          failureDetails.push(
            `DIAGNOSTIC HINT (Expected 500, Received 400): Input validation rejected the request with 400 BEFORE calling the mocked service/DB! In every 500 error test using .mockRejectedValueOnce(...), send a VALID NON-EMPTY payload (e.g. non-empty 'content', valid required fields), NEVER '' or {}.`,
          );
        }
        if (sawNotAConstructor) {
          failureDetails.push(
            `DIAGNOSTIC HINT (Singleton Service — is not a constructor): The imported service module exports a singleton INSTANCE (export default new XxxService()), NOT a class! NEVER write 'new serviceModule.default()'. Trigger 500 errors via mocked leaf DB/SDK '.mockRejectedValueOnce(...)', or if no leaf DB/SDK exists, wrap 'const spy = jest.spyOn(serviceModule.default, "methodName").mockRejectedValueOnce(new Error("Simulated failure")); try { ... } finally { spy.mockRestore(); }'.`,
          );
        }
        if (saw400Got404) {
          failureDetails.push(
            `DIAGNOSTIC HINT (Expected 400, Received 404 on URL Param): Express strips raw unencoded trailing spaces in URLs like '/checkout-session/   ', causing 404 Not Found! Replace raw spaces with URL-encoded '/%20' (e.g. '/api/sandbox/payments/checkout-session/%20') so req.params receives ' ' and the controller returns 400.`,
          );
        }
        if (
          sawPaymentOrStripeFailure ||
          /Invalid time value|sessions\.list|paymentIntents\.list/i.test(
            combinedLogs,
          )
        ) {
          failureDetails.push(
            `DIAGNOSTIC HINT (Stripe Mock Incomplete): A Stripe-backed route threw (often RangeError on 'new Date(item.created * 1000)' or missing '.list()'). REMOVE custom jest.unstable_mockModule('stripe', ...) so CovAI's complete built-in mock handles all Stripe methods & timestamps, OR add 'created: Math.floor(Date.now() / 1000)' on every session/intent AND implement checkout.sessions.list + paymentIntents.list returning { data: [...] }.`,
          );
        }
        if (failureDetails.length === 0 && combinedLogs) {
          failureDetails.push(combinedLogs.slice(0, 2500));
        } else if (rawStderr) {
          const stderrHead = rawStderr.slice(0, 2500);
          const stderrTail =
            rawStderr.length > 2500 ? rawStderr.slice(-1500) : "";
          failureDetails.push(
            `Jest Stderr (Head):\n${stderrHead}${stderrTail ? `\n...\nJest Stderr Tail:\n${stderrTail}` : ""}`,
          );
        }

        // If a mocked module omitted a required named export, surface that file's exports explicitly for repair
        const combinedErrorText = `${failureDetails.join("\n")}\n${rawStderr}`;
        const exportErrMatch = combinedErrorText.match(
          /The requested module ['"]([^'"]+)['"] does not provide an export named ['"]([^'"]+)['"]/i,
        );
        if (exportErrMatch) {
          const [, missingMod, missingExport] = exportErrMatch;
          const cleanMod = missingMod.replace(/^(?:\.\.?\/)+/, "");
          const modFile = (sourceCode || []).find((f) => {
            const p = String(f.path || f.filePath || "").replace(/\\/g, "/");
            return (
              p === cleanMod ||
              p.endsWith(`/${cleanMod}`) ||
              p.endsWith(cleanMod)
            );
          });
          failureDetails.push(
            `CRITICAL MOCK FIX NEEDED: Your mock for '${missingMod}' MUST also export '${missingExport}' (plus any default/named exports in that file):${modFile?.content ? `\n// ${modFile.path || modFile.filePath}\n${String(modFile.content).slice(0, 1500)}` : ""}`,
          );
        }

        const currentFailureSummary = failureDetails.join("\n---\n");
        if (isBetterCandidate || !bestFailureSummary) {
          bestFailureSummary = currentFailureSummary;
        }
        // Prevent repair regression: if this pass performed worse than bestCode, repair from bestCode instead.
        const repairBaseCode = isBetterCandidate ? cleanedCode : bestCode;
        const repairBaseSummary = isBetterCandidate
          ? currentFailureSummary
          : bestFailureSummary;

        await addJobLog(
          jobId,
          "WARN",
          `[Integration AI] Pass ${passedTests}/${totalTests}, bao phủ ${coveredCasesCount}/${completeness.totalRequiredCases} case. Đang gửi AI tự sửa...`,
        ).catch(() => {});

        const repairPrompt = buildIntegrationRepairPrompt({
          code: repairBaseCode,
          failureSummary: repairBaseSummary,
          framework: normFramework.toLowerCase(),
          endpoints: endpointsToGenerate,
          sourceCode,
          targetFilePath,
          missingCases: completeness.missingCases,
          unexpectedPaths: completeness.unexpectedRequests,
        });
        const repairResponse = await generateText(repairPrompt, model || null, {
          taskType: "integration",
          temperature: 0.15,
          maxOutputTokens: 16384,
          requestTimeoutMs: integrationAiRequestTimeoutMs,
          totalTimeoutMs: integrationAiTotalTimeoutMs,
          preferGeminiPool,
          allowOpenAiFallback: !preferGeminiPool,
          signal: abortSignal,
          returnTelemetry: true,
        });
        const repairText =
          typeof repairResponse === "object" &&
          repairResponse?.text !== undefined
            ? repairResponse.text
            : repairResponse;
        if (repairText && repairText.trim()) {
          try {
            cleanedCode = parseAndDeduplicateResponse(repairText);
          } catch (repairParseErr) {
            console.warn(
              `[Integration AI] Repair output failed validation on pass ${pass}:`,
              repairParseErr?.message,
            );
          }
        }
      }

      // A scenario that still fails after the repair would fail again after Apply. Keep the ones proven to
      // pass, confirm them in a run of their own, and report the rest with the reason they were left out.
      for (
        let round = 0;
        round < 2 &&
        bestFailed > 0 &&
        bestPassed > 0 &&
        bestFailures.length > 0 &&
        !abortSignal?.aborted;
        round++
      ) {
        const pruned = removeFailedTests(bestCode, bestFailures);
        if (!pruned) break;
        const confirmation = await runCandidate(pruned.code);
        const confirmedPassed = confirmation.scenarios.filter(
          (item) => item.status === "passed",
        ).length;
        if (confirmedPassed === 0) break;
        withheldScenarios.push(
          ...bestFailures.map((item) => ({
            title: [...(item.ancestorTitles || []), item.title].join(" "),
            reason: String(item.failureMessages?.[0] || "The test failed.")
              .replace(/\u001b\[[0-9;]*m/g, "")
              .slice(0, 400),
          })),
        );
        bestCode = pruned.code;
        bestFailures = confirmation.failures;
        bestFailed = confirmation.failures.length;
        bestPassed = confirmedPassed;
        bestCoverage = confirmation.coverage;
        bestScenarios = confirmation.scenarios || bestScenarios;
        bestDurationMs = Number(confirmation.durationMs || bestDurationMs || 0);
        cleanedCode = bestCode;
        const completeness = evaluateGeneratedCompleteness(
          cleanedCode,
          targetFilePath,
          endpointsToGenerate,
        );
        verificationSummary = {
          ...verificationSummary,
          passed:
            bestFailed === 0 &&
            completeness.missingCases.length === 0 &&
            completeness.unexpectedRequests.length === 0,
          totalTests: bestPassed + bestFailed,
          passedTests: bestPassed,
          failedTests: bestFailed,
          coveredCases: completeness.coveredCasesCount,
        };
      }
      // Measure baseline coverage of existing project integration tests ONCE if present,
      // then merge in memory during parallel coverage-booster rounds for maximum speed.
      let extraSuitesCoverage = null;
      if (
        bestPassed > 0 &&
        bestFailed === 0 &&
        existingRunnableSupertestPaths.length > 0 &&
        !abortSignal?.aborted
      ) {
        const combinedBaseline = await runCandidate(bestCode, {
          extraTestFiles: existingRunnableSupertestPaths,
        });
        if (combinedBaseline.coverage) {
          extraSuitesCoverage = combinedBaseline.coverage;
          bestCoverage = mergeIstanbulCoverage(
            extraSuitesCoverage,
            bestCoverage,
          );
        }
      }

      const coveragePhaseStart = Date.now();
      const maxCoverageRounds = 6;
      const effectiveCoverageBudgetMs = Math.max(
        COVERAGE_ROUND_BUDGET_MS,
        115_000,
      );
      for (
        let extension = 0, gained = true;
        extension < maxCoverageRounds &&
        gained &&
        bestPassed > 0 &&
        bestFailed === 0 &&
        !abortSignal?.aborted &&
        Date.now() - coveragePhaseStart < effectiveCoverageBudgetMs;
        extension++
      ) {
        gained = false;
        const coveredBefore = coveredStatements(bestCoverage);
        const hitBefore = coverageHitMetrics(
          bestCoverage,
          resolvedSnapshotRoot,
        );
        if (!coveredBefore && !hitBefore) break;
        const currentCompleteness = evaluateGeneratedCompleteness(
          bestCode,
          targetFilePath,
          endpointsToGenerate,
        );
        if (
          hitBefore &&
          hitBefore.avgPct >= COVERAGE_TARGET_AVG_PCT &&
          currentCompleteness.missingCases.length === 0 &&
          (extension > 0 || withheldScenarios.length === 0)
        ) {
          break;
        }
        await addJobLog(
          jobId,
          "INFO",
          `[Integration AI] Boosting backend HTTP code coverage (round ${extension + 1}/${maxCoverageRounds}, current avg: ${hitBefore?.avgPct ?? 0}%)...`,
        ).catch(() => {});
        let roundGroups = [];
        const extended = await extendIntegrationSuite({
          code: bestCode,
          failures: extension ? [] : withheldScenarios,
          missingCases: currentCompleteness.missingCases,
          coverage: bestCoverage,
          rootDir: resolvedSnapshotRoot,
          testFile: targetFilePath,
          endpoints: endpointsToGenerate.map(
            (item) => `${item.method} ${item.fullPath || item.path}`,
          ),
          onGroupSnippets: (groups) => {
            roundGroups = Array.isArray(groups) ? groups : [];
          },
          ask: (text, config) =>
            generateText(text, model || null, {
              ...config,
              taskType: "integration",
              preferGeminiPool,
              allowOpenAiFallback: !preferGeminiPool,
              signal: abortSignal,
            }),
        });

        const tryAcceptBoosterCandidate = async (rawCandidate) => {
          let candidate = rawCandidate && withExistingImports(rawCandidate);
          if (!candidate) return { accepted: false, unrecoverable: false };
          const curCoveredBefore = coveredStatements(bestCoverage);
          const curHitBefore = coverageHitMetrics(
            bestCoverage,
            resolvedSnapshotRoot,
          );
          const curCompleteness = evaluateGeneratedCompleteness(
            bestCode,
            targetFilePath,
            endpointsToGenerate,
          );
          for (
            let round = 0;
            round < 3 && candidate && !abortSignal?.aborted;
            round++
          ) {
            const attempt = await runCandidate(candidate);
            if (attempt.loadError) {
              return { accepted: false, unrecoverable: true };
            }
            const mergedAttemptCoverage = mergeIstanbulCoverage(
              extraSuitesCoverage,
              attempt.coverage,
            );
            const passed = attempt.scenarios.filter(
              (item) => item.status === "passed",
            ).length;
            if (attempt.failures.length > 0) {
              const stripped = removeFailedTests(
                candidate,
                attempt.failures,
              )?.code;
              if (!stripped) {
                return { accepted: false, unrecoverable: true };
              }
              candidate = withExistingImports(stripped);
              continue;
            }
            const coveredNow = coveredStatements(mergedAttemptCoverage);
            const hitNow = coverageHitMetrics(
              mergedAttemptCoverage,
              resolvedSnapshotRoot,
            );
            const improvedCoverage = Boolean(
              (hitNow &&
                curHitBefore &&
                (hitNow.totalCoveredUnits > curHitBefore.totalCoveredUnits ||
                  hitNow.avgPct > curHitBefore.avgPct)) ||
              (coveredNow &&
                curCoveredBefore &&
                coveredNow.covered > curCoveredBefore.covered),
            );
            const nextCompleteness = evaluateGeneratedCompleteness(
              candidate,
              targetFilePath,
              endpointsToGenerate,
            );
            const improvedContractCases =
              nextCompleteness.coveredCasesCount >
              curCompleteness.coveredCasesCount;
            if (
              passed > bestPassed &&
              (improvedCoverage || improvedContractCases)
            ) {
              await addJobLog(
                jobId,
                "INFO",
                `[Integration AI] Added ${passed - bestPassed} verified scenario(s): backend HTTP coverage ${curHitBefore?.avgPct ?? 0}% → ${hitNow?.avgPct ?? 0}% (${curCoveredBefore?.covered ?? 0} → ${coveredNow?.covered ?? 0} statements).`,
              ).catch((logError) => {
                console.warn(
                  "[Integration AI] Could not write the coverage log:",
                  logError?.message || logError,
                );
              });
              const known = scenarioNames(bestCode, targetFilePath);
              for (const name of scenarioNames(candidate, targetFilePath)) {
                if (!known.has(name)) coverageScenarioNames.add(name);
              }
              // A corrected scenario is no longer left out.
              const corrected = attempt.scenarios.map((item) => item.title);
              withheldScenarios.splice(
                0,
                withheldScenarios.length,
                ...withheldScenarios.filter(
                  (item) =>
                    !corrected.some(
                      (title) => title && item.title.endsWith(title),
                    ),
                ),
              );
              bestCode = candidate;
              bestPassed = passed;
              bestFailed = 0;
              bestCoverage = mergedAttemptCoverage;
              bestScenarios = attempt.scenarios || bestScenarios;
              bestDurationMs = Number(
                attempt.durationMs || bestDurationMs || 0,
              );
              gained = true;
              verificationSummary = {
                ...verificationSummary,
                passed:
                  nextCompleteness.missingCases.length === 0 &&
                  nextCompleteness.unexpectedRequests.length === 0,
                totalTests: passed,
                passedTests: passed,
                failedTests: 0,
                coveredCases: nextCompleteness.coveredCasesCount,
              };
              return { accepted: true, unrecoverable: false };
            }
            return { accepted: false, unrecoverable: false };
          }
          return { accepted: false, unrecoverable: false };
        };

        const fullAttempt = await tryAcceptBoosterCandidate(extended);
        if (
          !fullAttempt.accepted &&
          fullAttempt.unrecoverable &&
          roundGroups.length > 1 &&
          !abortSignal?.aborted
        ) {
          const mid = Math.ceil(roundGroups.length / 2);
          const halves = [roundGroups.slice(0, mid), roundGroups.slice(mid)];
          for (const half of halves) {
            if (!half.length || abortSignal?.aborted) continue;
            const halfCandidate = buildExtendedIntegrationCandidate(
              bestCode,
              half.flat(),
            );
            const halfRes = await tryAcceptBoosterCandidate(halfCandidate);
            if (
              !halfRes.accepted &&
              halfRes.unrecoverable &&
              half.length > 1 &&
              !abortSignal?.aborted
            ) {
              for (const singleGroup of half) {
                if (abortSignal?.aborted) break;
                const singleCandidate = buildExtendedIntegrationCandidate(
                  bestCode,
                  singleGroup,
                );
                await tryAcceptBoosterCandidate(singleCandidate);
              }
            }
          }
        }
        cleanedCode = bestCode;
      }
      if (withheldScenarios.length > 0) {
        verificationSummary = { ...verificationSummary, withheldScenarios };
        await addJobLog(
          jobId,
          "WARN",
          `[Integration AI] Kept ${bestPassed} passing scenario(s) and left out ${withheldScenarios.length} that failed. They may point to a real defect in the API:\n` +
            withheldScenarios
              .map((item) => `- ${item.title}: ${item.reason.split("\n")[0]}`)
              .join("\n"),
        ).catch((logError) => {
          console.warn(
            "[Integration AI] Could not write the left-out scenarios log:",
            logError?.message || logError,
          );
        });
      }
    } catch (verifyErr) {
      console.warn(
        "[Integration AI] Verification pass warning:",
        verifyErr?.message,
      );
    } finally {
      try {
        restoreEntries();
      } catch (restoreErr) {
        console.warn(
          "[Integration AI] Express restore warning:",
          restoreErr?.message,
        );
      }
      try {
        if (hadOriginalFile && originalFileContent !== null) {
          fs.writeFileSync(absCandidatePath, originalFileContent, "utf8");
        } else if (!hadOriginalFile && fs.existsSync(absCandidatePath)) {
          fs.unlinkSync(absCandidatePath);
        }
      } catch (cleanupErr) {
        console.warn(
          "[Integration AI] Candidate cleanup warning:",
          cleanupErr?.message,
        );
      }
    }
  }

  // A suite that cannot even be loaded is useless. Saving it would replace a working one and report success.
  if (suiteLoadError && !abortSignal?.aborted) {
    const [reason] = suiteLoadError
      .replace(/\u001b\[[0-9;]*m/g, "")
      .split("\n")
      .map((line) => line.replace(/^\s*●\s*/, "").trim())
      .filter((line) => line && !/^Test suite failed to run$/i.test(line));
    throw new ServiceError(
      `The generated integration tests could not be loaded (${reason || "unknown reason"}). Your existing tests were left unchanged. Please generate again.`,
      422,
    );
  }

  // 5. Extract scenarios and save to database
  await updateJobStatus({ jobId, progress: 95 }).catch(() => {});

  const originalTestRequests = extractTestRequests(cleanedCode, targetFilePath);
  const suiteWasVerifiedGreen = Boolean(
    verificationSummary &&
    verificationSummary.passedTests > 0 &&
    verificationSummary.failedTests === 0,
  );
  const existingTitleLookup = new Set(
    existingReqs
      .map((r) => String(r.testName || r.title || "").trim())
      .filter(Boolean),
  );
  const seenGeneratedCaseKeys = new Map();
  const keptRequests = [];
  const prunedRequests = [];
  for (const r of originalTestRequests) {
    if (r.testName && existingTitleLookup.has(String(r.testName).trim())) {
      prunedRequests.push(r);
      continue;
    }
    // Coverage-booster scenarios and verified green scenarios that cover extra branches/static/404/405 paths are preserved.
    if (coverageScenarioNames.has(r.testName)) {
      keptRequests.push(r);
      continue;
    }
    const matchedEp = findMatchingEndpoint(endpointsToGenerate, r);
    if (!matchedEp) {
      if (suiteWasVerifiedGreen) {
        keptRequests.push(r);
      } else {
        prunedRequests.push(r);
      }
      continue;
    }
    const epKey = `${String(matchedEp.method || "GET").toUpperCase()} ${matchedEp.fullPath || matchedEp.path || "/"}`;
    const reqCaseSet = new Set(
      getEndpointRequiredCases(matchedEp).map((c) => c.key),
    );
    const caseKey = getScenarioCaseKey({
      title: r.testName,
      expectedStatus: r.expectedStatus,
      expectedStatuses: r.expectedStatuses,
    });
    const existingCaseKeys = new Set(
      (matchedEp.existingScenarios || [])
        .map((existing) => existing.caseKey)
        .filter(Boolean),
    );
    if (suiteWasVerifiedGreen) {
      keptRequests.push(r);
      continue;
    }
    if (existingCaseKeys.has(caseKey)) {
      prunedRequests.push(r);
      continue;
    }
    const usedCases = seenGeneratedCaseKeys.get(epKey) || new Set();
    if (reqCaseSet.has(caseKey) && usedCases.has(caseKey)) {
      prunedRequests.push(r);
      continue;
    }
    if (!reqCaseSet.has(caseKey) && usedCases.size >= reqCaseSet.size) {
      prunedRequests.push(r);
      continue;
    }
    usedCases.add(caseKey);
    seenGeneratedCaseKeys.set(epKey, usedCases);
    keptRequests.push(r);
  }
  if (keptRequests.length > 0 && prunedRequests.length > 0) {
    cleanedCode = pruneScenariosFromCode(
      cleanedCode,
      originalTestRequests,
      prunedRequests,
    );
  }
  // Never re-introduce requests that were deliberately pruned because the
  // project already owns the same required case. Falling back to the raw AI
  // output here was the last path that allowed duplicate scenarios back into
  // the persisted draft.
  const verifiedScenarioByTitle = new Map();
  for (const s of bestScenarios || []) {
    const k = String(s?.title || "")
      .trim()
      .toLowerCase();
    if (k && !verifiedScenarioByTitle.has(k)) {
      verifiedScenarioByTitle.set(k, s);
    }
  }

  let verifiedSummaryMap = null;
  let verifiedEffectiveTotal = null;
  if (
    !fastGeneration &&
    bestCoverage &&
    typeof bestCoverage === "object" &&
    Object.keys(bestCoverage).length > 0 &&
    bestPassed + bestFailed > 0
  ) {
    try {
      const requireCov = createRequire(import.meta.url);
      const { createCoverageMap } = requireCov("istanbul-lib-coverage");
      const covMap = createCoverageMap(bestCoverage);
      const rawSummary = { total: covMap.getCoverageSummary().toJSON() };
      for (const f of covMap.files()) {
        rawSummary[f] = covMap.fileCoverageFor(f).toSummary().toJSON();
      }
      verifiedSummaryMap = rawSummary;
      const filteredCov = computeFilteredIntegrationCoverage(
        rawSummary,
        resolvedSnapshotRoot,
      );
      verifiedEffectiveTotal = filteredCov?.total || rawSummary.total || null;
    } catch (covSumErr) {
      console.warn(
        "[Integration AI] Non-fatal verified coverage summary error:",
        covSumErr?.message || covSumErr,
      );
    }
  }

  const verifiedCoverageObj = verifiedEffectiveTotal
    ? {
        lines: Number(verifiedEffectiveTotal?.lines?.pct ?? 0),
        branches: Number(verifiedEffectiveTotal?.branches?.pct ?? 0),
        functions: Number(verifiedEffectiveTotal?.functions?.pct ?? 0),
        statements: Number(verifiedEffectiveTotal?.statements?.pct ?? 0),
      }
    : null;

  const testRequests = keptRequests;
  const requestsMeta = testRequests.map((r) => {
    const matchedVerified = !fastGeneration
      ? verifiedScenarioByTitle.get(
          String(r.testName || "")
            .trim()
            .toLowerCase(),
        )
      : null;
    return {
      scenarioId: crypto.randomUUID(),
      testName: r.testName,
      enabled: true,
      userEdited: false,
      origin: "AI_GENERATED",
      method: r.method,
      path: r.path,
      ...(matchedVerified?.status
        ? {
            status: matchedVerified.status,
            durationMs: Number(matchedVerified.durationMs || 0),
          }
        : {}),
      ...(r.expectedStatus != null ? { expectedStatus: r.expectedStatus } : {}),
      ...(Array.isArray(r.expectedStatuses) && r.expectedStatuses.length > 0
        ? { expectedStatuses: r.expectedStatuses }
        : {}),
      createdAt: new Date().toISOString(),
      telemetry: {
        durationSeconds: Number(
          (
            telemetry.durationSeconds / Math.max(1, testRequests.length)
          ).toFixed(2),
        ),
        tokens: Math.round(
          telemetry.tokens.total / Math.max(1, testRequests.length),
        ),
      },
    };
  });

  const existingProjectTitles = new Set(
    existingReqs
      .map((r) => String(r.testName || r.title || "").trim())
      .filter(Boolean),
  );
  const staleAiTitles = Array.from(staleTitleSet).filter(
    (t) => t && !existingProjectTitles.has(t),
  );

  if (isTargetedBatch && keptFilePaths.size > 0) {
    await addJobLog(
      jobId,
      "INFO",
      `[Integration AI] Đang sinh theo cụm (${endpointsToGenerate.length} API): giữ nguyên ${keptFilePaths.size} bộ test AI của các cụm trước đó.`,
    ).catch(() => {});
  } else if (previousIdsToDelete.length > 0) {
    await addJobLog(
      jobId,
      "INFO",
      `[Integration AI] Đã xóa ${previousIdsToDelete.length} bộ test AI sinh trước đó, chỉ giữ lại test có sẵn của project để sinh bộ mới.`,
    ).catch(() => {});
  }

  const plannedId = crypto.randomUUID();
  const createdAiTest = await stageArtifact(
    async (tx) => {
      if (previousIdsToDelete.length > 0) {
        await tx.aiTest.deleteMany({
          where: { id: { in: previousIdsToDelete } },
        });
      }
      for (const pruneUpdate of previousRowsToPrune) {
        await tx.aiTest.update({
          where: { id: pruneUpdate.id },
          data: {
            content: pruneUpdate.content,
            metaJson: pruneUpdate.metaJson,
          },
        });
      }
      if (tx.testScenario?.deleteMany) {
        // Delete stale TestScenarios from older runs targeting this regenerated file (or previous AI titles)
        // so historical runs never leave behind ghost "Duplicate" / "Not run" scenarios in the UI.
        const normTargetFile = String(targetFilePath || "")
          .replace(/\\/g, "/")
          .replace(/^\/+/, "");
        const deleteConditions = [];
        if (staleAiTitles.length > 0) {
          deleteConditions.push({ title: { in: staleAiTitles } });
        }
        if (normTargetFile) {
          deleteConditions.push({
            testFile: { endsWith: normTargetFile },
            ...(existingProjectTitles.size > 0
              ? { title: { notIn: Array.from(existingProjectTitles) } }
              : {}),
          });
        }
        if (deleteConditions.length > 0) {
          await tx.testScenario
            .deleteMany({
              where: {
                OR: deleteConditions,
                testRun: { snapshotId, type: "SUPERTEST" },
              },
            })
            .catch(() => {});
        }
      }
      // Clear stale staged deletions targeting the newly generated test file so fresh scenarios are never hidden/skipped.
      if (tx.projectStructureAnalysis?.findUnique) {
        const analysisRow = await tx.projectStructureAnalysis
          .findUnique({
            where: { snapshotId },
            select: { resultJson: true },
          })
          .catch(() => null);
        if (analysisRow?.resultJson) {
          try {
            const parsedAnalysis =
              typeof analysisRow.resultJson === "string"
                ? JSON.parse(analysisRow.resultJson)
                : analysisRow.resultJson;
            let analysisChanged = false;
            if (!isTargetedBatch && parsedAnalysis?.peakIntegrationReport) {
              delete parsedAnalysis.peakIntegrationReport;
              analysisChanged = true;
            }
            if (
              Array.isArray(parsedAnalysis?.deletedIntegrationScenarios) &&
              parsedAnalysis.deletedIntegrationScenarios.length > 0
            ) {
              const normTargetFile = String(targetFilePath || "")
                .replace(/\\/g, "/")
                .replace(/^\/+/, "")
                .toLowerCase();
              const remainingDeletes =
                parsedAnalysis.deletedIntegrationScenarios.filter((d) => {
                  const dFile = String(d?.filePath || "")
                    .replace(/\\/g, "/")
                    .replace(/^\/+/, "")
                    .toLowerCase();
                  return (
                    dFile &&
                    normTargetFile &&
                    dFile !== normTargetFile &&
                    !dFile.endsWith(normTargetFile) &&
                    !normTargetFile.endsWith(dFile)
                  );
                });
              if (
                remainingDeletes.length !==
                parsedAnalysis.deletedIntegrationScenarios.length
              ) {
                parsedAnalysis.deletedIntegrationScenarios = remainingDeletes;
                analysisChanged = true;
              }
            }
            if (analysisChanged) {
              await tx.projectStructureAnalysis.update({
                where: { snapshotId },
                data: { resultJson: JSON.stringify(parsedAnalysis) },
              });
            }
          } catch (_) {}
        }
      }
      if (requestsMeta.length === 0) return null;

      const savedAiTest = await tx.aiTest.create({
        data: {
          id: plannedId,
          projectId,
          snapshotId,
          filePath: targetFilePath,
          mode: "FULL",
          content: cleanedCode,
          metaJson: JSON.stringify({
            framework: normFramework,
            status:
              verificationSummary?.passed || suiteWasVerifiedGreen
                ? "VERIFIED"
                : "DRAFT",
            verificationStatus:
              verificationSummary?.passed || suiteWasVerifiedGreen
                ? "VERIFIED"
                : verificationSummary
                  ? "NEEDS_REVIEW"
                  : "NOT_RUN",
            isValid: true,
            requests: requestsMeta,
            telemetry,
            ...(verificationSummary
              ? { verification: verificationSummary }
              : {}),
            ...(verifiedCoverageObj ? { coverage: verifiedCoverageObj } : {}),
          }),
        },
      });

      if (
        !fastGeneration &&
        verificationSummary &&
        bestPassed + bestFailed > 0 &&
        typeof tx.testRun?.create === "function"
      ) {
        const scenariosForRun = (
          bestScenarios.length > 0
            ? bestScenarios
            : requestsMeta
                .filter(
                  (rm) => rm.status === "passed" || rm.status === "failed",
                )
                .map((rm) => ({
                  title: rm.testName,
                  suiteName: targetFilePath,
                  status: rm.status,
                  durationMs: rm.durationMs || 0,
                  failureMessages: [],
                }))
        ).map((s) => ({
          ...s,
          testFile: targetFilePath,
        }));
        const formattedScenarios = formatScenariosForPrisma(scenariosForRun);
        const passedCount =
          scenariosForRun.filter((s) => s.status === "passed").length ||
          bestPassed;
        const failedCount =
          scenariosForRun.filter((s) => s.status === "failed").length ||
          bestFailed;
        const verifiedRunId = crypto.randomUUID();
        const runPayload = {
          id: verifiedRunId,
          snapshotId,
          type: "SUPERTEST",
          totalTests: passedCount + failedCount,
          passedTests: passedCount,
          failedTests: failedCount,
          skippedTests: scenariosForRun.filter(
            (s) => s.status !== "passed" && s.status !== "failed",
          ).length,
          durationMs: bestDurationMs,
          status: failedCount > 0 ? "FAILED" : "PASSED",
          startedAt: new Date(callStart),
          finishedAt: new Date(),
          coverageLinesPct: verifiedCoverageObj?.lines ?? null,
          coverageBranchesPct: verifiedCoverageObj?.branches ?? null,
          coverageStatementsPct: verifiedCoverageObj?.statements ?? null,
          coverageFunctionsPct: verifiedCoverageObj?.functions ?? null,
        };
        await tx.testRun.create({ data: runPayload, select: { id: true } });
        if (
          formattedScenarios?.create?.length &&
          typeof tx.testScenario?.createMany === "function"
        ) {
          await tx.testScenario.createMany({
            data: formattedScenarios.create.map((row) => ({
              ...row,
              id: row.id || crypto.randomUUID(),
              responseData: row.responseData ?? undefined,
              testRunId: verifiedRunId,
            })),
          });
        }

        if (bestCoverage && Object.keys(bestCoverage).length > 0) {
          try {
            const { parseCoverageFilesForSnapshot } =
              await import("./coverageFileParser.service.js");
            const { parseCoverageFunctionsForSnapshot } =
              await import("./coverageFunctionParser.service.js");
            const existingUnitRun =
              typeof tx.testRun?.findFirst === "function"
                ? await tx.testRun
                    .findFirst({
                      where: { snapshotId, type: { in: ["JEST", "VITEST"] } },
                      select: { id: true },
                    })
                    .catch(() => null)
                : null;
            const preserveUnitRows = Boolean(existingUnitRun);
            await parseCoverageFilesForSnapshot({
              projectId,
              snapshotId,
              coverageReport: bestCoverage,
              userId,
              testType: "INTEGRATION",
              preserveUnitRows,
              db: tx,
            });
            await parseCoverageFunctionsForSnapshot({
              projectId,
              snapshotId,
              coverageReport: bestCoverage,
              userId,
              preserveUnitRows,
              db: tx,
            });
          } catch (persistCovErr) {
            console.warn(
              "[Integration AI] Non-fatal verified coverage DB sync warning:",
              persistCovErr?.message || persistCovErr,
            );
          }
        }
      }

      return savedAiTest;
    },
    { id: plannedId },
  );

  invalidateAfterCommit(snapshotId);
  if (
    !fastGeneration &&
    verifiedEffectiveTotal &&
    bestPassed + bestFailed > 0
  ) {
    const syncAndCapturePeak = async () => {
      try {
        if (resolvedSnapshotRoot && fs.existsSync(resolvedSnapshotRoot)) {
          const destIntCovDir = path.join(
            resolvedSnapshotRoot,
            "coverage",
            "integration",
          );
          fs.mkdirSync(destIntCovDir, { recursive: true });
          if (bestCoverage) {
            fs.writeFileSync(
              path.join(destIntCovDir, "coverage-final.json"),
              JSON.stringify(bestCoverage, null, 2),
              "utf8",
            );
          }
          if (verifiedSummaryMap) {
            fs.writeFileSync(
              path.join(destIntCovDir, "coverage-summary.json"),
              JSON.stringify(verifiedSummaryMap, null, 2),
              "utf8",
            );
          }
        }
      } catch (syncErr) {
        console.warn(
          "[Integration AI] Non-fatal coverage artifact sync warning:",
          syncErr?.message || syncErr,
        );
      }
      try {
        const { capturePeakIntegrationReportIfHigher } =
          await import("./integrationReport.service.js");
        await capturePeakIntegrationReportIfHigher(snapshotId, {
          projectId,
          coverageTotal: verifiedEffectiveTotal,
        });
      } catch (peakErr) {
        console.warn(
          "[Integration AI] Non-fatal peak report capture warning:",
          peakErr?.message || peakErr,
        );
      }
    };
    if (currentProjectOperation()?.preparedPublications) {
      deferPreparedCommit(syncAndCapturePeak);
    } else {
      void syncAndCapturePeak();
    }
  }

  await updateJobStatus({ jobId, progress: 100, status: "SUCCESS" }).catch(
    () => {},
  );
  await addJobLog(
    jobId,
    "INFO",
    `[Integration AI] Hoàn tất! Đã sinh và lưu ${requestsMeta.length} kịch bản test vào Workspace (${telemetry.durationSeconds}s, ${telemetry.tokens.total} tokens).`,
  ).catch(() => {});

  return {
    aiTestId: createdAiTest?.id || null,
    filePath: targetFilePath,
    scenariosCount: requestsMeta.length,
    ...(verifiedCoverageObj ? { coverage: verifiedCoverageObj } : {}),
    ...(verificationSummary ? { verification: verificationSummary } : {}),
    telemetry,
  };
};

/**
 * Task 4.3: Queue scenario regeneration or faulty test fix
 */
export const queueRegenerateScenarioService = async ({
  snapshotId,
  userId,
  scenarioId,
  framework = "supertest",
  failureContext = null,
  expectedVersion,
  model,
  requestId,
}) => {
  const { snapshot } = await verifySnapshotOwnership(snapshotId, userId);
  await resolveProjectAccess({
    projectId: snapshot.projectId,
    userId,
    capability: "ai.use",
  });
  if (!scenarioId) {
    throw new ServiceError("scenarioId is required", 400);
  }

  const decodedScenarioId = decodeURIComponent(scenarioId);
  // Integration Test generation targets Jest + Supertest exclusively (Playwright remains reserved for System/E2E tests)
  void framework;
  const normFramework = "SUPERTEST";

  const tests = await prisma.aiTest.findMany({ where: { snapshotId } });
  const artifact = tests.find((test) => {
    try {
      return (JSON.parse(test.metaJson || "{}").requests || []).some(
        (r) =>
          r.scenarioId === decodedScenarioId ||
          r.testName === decodedScenarioId,
      );
    } catch {
      return false;
    }
  });
  if (!artifact) throw new ServiceError("Editable scenario not found", 404);
  assertScenarioVersion(artifact, expectedVersion);
  const payload = {
    mode: "INTEGRATION_REGENERATE",
    scenarioId: decodedScenarioId,
    framework: normFramework,
    failureContext,
    expectedVersion,
    model,
  };
  const job = await createSnapshotJob({
    projectId: snapshot.projectId,
    snapshotId,
    userId,
    type: "AI_TESTS",
    payloadJson: payload,
    requestId,
  });
  if (!job.reused) await addJobToQueue("AI_TESTS", job.id, payload);

  return {
    job,
    message: "Scenario regeneration job queued successfully.",
  };
};

/**
 * Task 4.3: Pipeline execution for regenerating a single scenario
 */
export const runRegenerateScenarioPipeline = async ({
  jobId,
  snapshotId,
  scenarioId,
  expectedVersion,
  model,
  failureContext,
}) => {
  const context = currentProjectOperation();
  if (!context || context.snapshotId !== snapshotId || context.jobId !== jobId)
    throw new ServiceError("Guarded regeneration context required", 409);
  await updateJobStatus({ jobId, progress: 20, status: "RUNNING" });
  const tests = await prisma.aiTest.findMany({ where: { snapshotId } });
  const artifact = tests.find((test) => {
    try {
      return (JSON.parse(test.metaJson || "{}").requests || []).some(
        (r) => r.scenarioId === scenarioId || r.testName === scenarioId,
      );
    } catch {
      return false;
    }
  });
  if (!artifact) throw new ServiceError("Editable scenario not found", 404);
  await regenerateScenarioService(
    artifact.id,
    scenarioId,
    { model, failureContext },
    { userId: context.userId, snapshotId, expectedVersion },
  );
  await updateJobStatus({ jobId, progress: 100, status: "SUCCESS" });
  return { scenarioId, regenerated: true };
};

/**
 * Task 4.4: Update an integration scenario by scenarioId
 */
export const updateIntegrationScenarioService = async ({
  snapshotId,
  scenarioId,
  userId,
  updates = {},
}) => {
  await verifySnapshotOwnership(snapshotId, userId);
  const tests = await prisma.aiTest.findMany({ where: { snapshotId } });
  const decoded = decodeURIComponent(scenarioId);
  const test = tests.find((test) => {
    try {
      return (JSON.parse(test.metaJson || "{}").requests || []).some(
        (r) => r.scenarioId === decoded || r.testName === decoded,
      );
    } catch {
      return false;
    }
  });
  if (!test)
    throw new ServiceError("Editable scenario not found in snapshot", 404);
  const options = {
    userId,
    snapshotId,
    expectedVersion: updates.expectedVersion,
    updates,
  };
  const code =
    updates.code || (await getScenarioService(test.id, decoded, options)).code;
  const updated = await updateScenarioService(test.id, decoded, code, options);
  return { success: true, updated: true, scenarioId: decoded, aiTest: updated };
};

/**
 * Task 4.4: Apply approved/selected integration tests directly into project source code
 */
const applyIntegrationTestsInWorkspace = async ({
  snapshotId,
  userId,
  testIds = [],
  selectedScenarios = [],
  targetFilePath = null,
  fileName = null,
}) => {
  const { snapshot, project } = await verifySnapshotOwnership(
    snapshotId,
    userId,
  );
  let rootDir = resolveExistingRootDir(snapshot, project);
  if (
    rootDir &&
    /^\/?app\/(?:storage|uploads)\//i.test(
      String(rootDir).replace(/\\/g, "/"),
    ) &&
    !fs.existsSync(rootDir)
  ) {
    rootDir = resolveProjectRoot(rootDir) || rootDir;
  }

  if (!rootDir || !fs.existsSync(rootDir)) {
    throw new ServiceError(
      "Project source directory does not exist on disk",
      404,
    );
  }

  // Normalize composite keys ("aiTestId::scenarioId") and explicit scenario selections
  const explicitAiTestIds = new Set();
  const requestedScenarios = Array.isArray(selectedScenarios)
    ? [...selectedScenarios]
    : [];

  if (Array.isArray(testIds)) {
    for (const rawId of testIds) {
      if (!rawId || typeof rawId !== "string") continue;
      if (rawId.includes("::")) {
        const [aiId, scenPart] = rawId.split("::");
        if (aiId) explicitAiTestIds.add(aiId);
        if (aiId && scenPart) {
          requestedScenarios.push({
            aiTestId: aiId,
            scenarioId: scenPart,
            testName: scenPart,
          });
        }
      } else {
        explicitAiTestIds.add(rawId);
      }
    }
  }

  for (const sc of requestedScenarios) {
    if (sc?.aiTestId) explicitAiTestIds.add(sc.aiTestId);
  }

  let testsToApply = [];
  if (explicitAiTestIds.size > 0) {
    testsToApply = await prisma.aiTest.findMany({
      where: {
        snapshotId,
        id: { in: Array.from(explicitAiTestIds) },
      },
    });
  }

  // Fallback to all integration tests for snapshot if testIds contained only scenario-level IDs or was empty
  if (testsToApply.length === 0) {
    const allTests = await prisma.aiTest.findMany({
      where: { snapshotId },
    });
    testsToApply = allTests.filter((t) => {
      if (!t.metaJson) return false;
      try {
        const meta =
          typeof t.metaJson === "string" ? JSON.parse(t.metaJson) : t.metaJson;
        return (
          meta.framework === "SUPERTEST" || meta.framework === "PLAYWRIGHT_API"
        );
      } catch {
        return false;
      }
    });
  }

  if (testsToApply.length === 0) {
    throw new ServiceError(
      "No integration tests found to apply to source code",
      404,
    );
  }

  const appliedFiles = [];
  let totalScenarios = 0;

  const hasScenarioFilter = requestedScenarios.length > 0;
  const { parseCode, findScenarioPath, getScenarioIdentity } = hasScenarioFilter
    ? await import("./scenarioManager.service.js")
    : {};
  const generateModule = hasScenarioFilter
    ? await import("@babel/generator")
    : null;
  const generate =
    generateModule?.default?.default ||
    generateModule?.default ||
    generateModule;

  for (const test of testsToApply) {
    const meta = test.metaJson
      ? typeof test.metaJson === "string"
        ? JSON.parse(test.metaJson)
        : test.metaJson
      : {};
    const framework = (meta.framework || "SUPERTEST").toLowerCase();
    const requests = Array.isArray(meta.requests) ? meta.requests : [];

    // Determine if only a subset of scenarios from this test file should be written
    let contentToApply = test.content;
    let isPartialApply = false;
    let appliedScenarioIds = requests
      .map((r) => r.scenarioId || r.testName)
      .filter(Boolean);

    if (hasScenarioFilter && requests.length > 0) {
      const forThisTest = requestedScenarios.filter(
        (s) => !s.aiTestId || s.aiTestId === test.id,
      );
      if (forThisTest.length > 0) {
        const selectedSet = new Set();
        for (const s of forThisTest) {
          if (s.scenarioId) selectedSet.add(String(s.scenarioId).trim());
          if (s.testName)
            selectedSet.add(String(s.testName).trim().toLowerCase());
          if (s.title) selectedSet.add(String(s.title).trim().toLowerCase());
        }

        const matchedReqs = requests.filter((r) => {
          const idMatch =
            r.scenarioId && selectedSet.has(String(r.scenarioId).trim());
          const nameMatch =
            r.testName &&
            selectedSet.has(String(r.testName).trim().toLowerCase());
          return idMatch || nameMatch;
        });

        if (matchedReqs.length === 0) {
          continue;
        }

        if (matchedReqs.length < requests.length) {
          isPartialApply = true;
          appliedScenarioIds = matchedReqs
            .map((r) => r.scenarioId || r.testName)
            .filter(Boolean);
          const ast = parseCode(test.content);
          const matchedKeys = new Set(
            matchedReqs.map((r) => r.scenarioId || r.testName),
          );
          for (const r of requests) {
            if (!matchedKeys.has(r.scenarioId || r.testName)) {
              const { testName, nameIndex } = getScenarioIdentity(
                test,
                r.scenarioId,
              );
              const scPath = findScenarioPath(ast, testName, nameIndex);
              if (scPath) scPath.remove();
            }
          }
          contentToApply = generate(ast).code;
        }
      }
    }

    // 1. Validate test code safety
    validateIntegrationTestCode(contentToApply, framework);

    // 2. Resolve target file path securely (no path traversal allowed)
    let relPath = test.filePath;
    if (targetFilePath) {
      relPath = targetFilePath;
    } else if (fileName) {
      const ext =
        fileName.endsWith(".js") || fileName.endsWith(".ts") ? "" : ".test.js";
      relPath = path
        .join("tests", "integration", `${fileName}${ext}`)
        .replace(/\\/g, "/");
    } else if (!relPath) {
      relPath = framework.includes("playwright")
        ? "tests/api/api.spec.js"
        : "tests/integration/api.test.js";
    }

    const fullDestPath = resolveAndValidateAiTestPath(rootDir, relPath);
    const destDir = path.dirname(fullDestPath);

    if (!fs.existsSync(destDir)) {
      fs.mkdirSync(destDir, { recursive: true });
    }

    // 3. Resolve application import statement
    let finalContent = contentToApply;
    try {
      finalContent = resolveAppImportPath(
        contentToApply,
        rootDir,
        fullDestPath,
      );
    } catch (err) {
      console.warn(
        `[applyIntegrationTests] Notice resolving app entry import: ${err.message}`,
      );
    }

    // 4. Write to disk
    fs.writeFileSync(fullDestPath, finalContent, "utf8");

    // 5. Update aiTest record with applied status (keep full content if partial apply)
    meta.appliedScenarios = Array.from(
      new Set([
        ...(Array.isArray(meta.appliedScenarios) ? meta.appliedScenarios : []),
        ...appliedScenarioIds,
      ]),
    );
    meta.status =
      isPartialApply && meta.appliedScenarios.length < requests.length
        ? "PARTIAL_APPLIED"
        : "APPLIED";
    meta.appliedAt = new Date().toISOString();

    await stagePreparedPublication((tx) =>
      tx.aiTest.update({
        where: { id: test.id },
        data: {
          ...(isPartialApply
            ? {}
            : { filePath: relPath, content: finalContent }),
          metaJson: JSON.stringify(meta),
        },
      }),
    );

    const scenariosWritten = isPartialApply
      ? appliedScenarioIds.length
      : requests.length || 1;
    appliedFiles.push({ filePath: relPath, scenariosCount: scenariosWritten });
    totalScenarios += scenariosWritten;
  }

  // Workspace deletions of project-existing scenarios are draft-only so main repository
  // test files stay intact and reappear on Rescan.
  const flushedDeletes = { appliedDeletions: 0, filesUpdated: [] };

  if (
    appliedFiles.length === 0 &&
    (flushedDeletes.appliedDeletions || 0) === 0
  ) {
    throw new ServiceError(
      "No matching test scenarios found to apply to source code",
      404,
    );
  }

  for (const fp of flushedDeletes.filesUpdated || []) {
    appliedFiles.push({
      filePath: fp,
      scenariosCount: 0,
      deletionsApplied: flushedDeletes.appliedDeletions,
    });
  }

  await stagePreparedPublication(async (tx) => {
    const operation = currentProjectOperation();
    if (operation && !operation.publicationMetadata?.changedPaths?.length)
      await tx.project.update({
        where: { id: operation.projectId },
        data: { workspaceRevision: { increment: 1 } },
      });
  });
  invalidateAfterCommit(snapshotId);

  return {
    success: true,
    message: `Successfully applied ${appliedFiles.length} test file(s) into project source code.`,
    appliedFiles,
    totalScenarios,
    suggestRerun: true, // Prompts user to rerun coverage analysis to confirm 100% coverage
  };
};

export const installIntegrationDependenciesService = (args) =>
  guardedWorkspace(
    args,
    "integrations.write",
    installIntegrationDependenciesInWorkspace,
  );
export const applyIntegrationTestsService = (args) =>
  guardedWorkspace(args, "files.write", applyIntegrationTestsInWorkspace);
