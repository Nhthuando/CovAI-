import { validateSelectedAiModel } from '../utils/selectedAiModel.js';
import { AUTO_TRANSITION_DOING_JOB_TYPES } from '../../../shared/portfolioGovernance.js';
/**
 * @file job.service.js
 * @description Core job lifecycle service — create, progress, state transitions,
 *   cancellation, retry, and read operations for all job types.
 */

import prisma from "../config/prisma.js";
import { admitProjectOperation } from "./projectOperation.service.js";
import { operationSnapshot, currentProjectOperation, withOperationPublishGuard, stagePreparedPublication, deferPreparedCommit } from "./projectOperationWorkspace.service.js";
import { resolveProjectAccess, withProjectGuard } from "./projectAccess.service.js";
import * as projectAccessModule from "./projectAccess.service.js";
import { assertEditorSnapshotChangeAllowed } from './projectEditorBridge.service.js';
import { deliverProjectEvent, publishProjectEvent } from "./projectEvent.service.js";
import { ServiceError } from "../utils/serviceError.js";
import { notificationService } from "./notification.service.js";
import { reuseSnapshotHistory } from "./snapshotReuse.service.js";
import { abortJob, isJobCanceled, resetJobCancellation } from "./jobCancellation.service.js";
import {
  emitPortfolioRunStarted,
  emitPortfolioRunProgress,
  emitPortfolioRunCompleted,
} from "../realtime/portfolioSocket.emitter.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Keep in sync with the JobType enum in schema.prisma */
const JOB_TYPES = Object.freeze([
  "AI_EVALUATION",
  "AI_EVALUATION_PREPARE",
  "INGEST",
  "INSTALL_DEPS",
  "RUN_TESTS",
  "SUPERTEST_COVERAGE",
  "PLAYWRIGHT_API_COVERAGE",
  "PARSE_COVERAGE",
  "BUILD_CFG",
  "PERFORMANCE_ANALYSIS",
  "AI_SUGGEST",
  "AI_TESTS",
  "UNIT_TEST_SUGGEST",
  "UNIT_TEST_APPLY",
  "ANALYSIS",
  "QUALITY_ANALYSIS",
  "SECURITY_ANALYSIS",
  "CODE_HYGIENE",
  "RUN_VITEST_TESTS",
  "SYSTEM_TEST_ANALYSIS",
  "SYSTEM_TEST_ASSESSMENT",
  "SYSTEM_TEST_IMPROVEMENT",
  "SYSTEM_TEST_MUTATION",
  "VITEST_COVERAGE",
  "CYPRESS_SYSTEM_TEST",
  "CYPRESS_SYSTEM_COVERAGE",
  "PLAYWRIGHT_SYSTEM_COVERAGE",
  "GIT_PUSH",
  "GIT_PULL",
  "GIT_FETCH",
  "GIT_PUBLISH_REPO",
  "SNAPSHOT_CAS_GC",
]);

/** Terminal statuses — a job in one of these states cannot be mutated. */
const TERMINAL_STATUSES = Object.freeze(["SUCCESS", "FAILED", "CANCELED"]);

// ---------------------------------------------------------------------------
// Assertion helpers
// ---------------------------------------------------------------------------

const assertStringField = (value, fieldName) => {
  if (!value || typeof value !== "string" || value.trim().length === 0) {
    throw new ServiceError(`${fieldName} is required`, 400);
  }
};

const assertNumberField = (value, fieldName) => {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ServiceError(`${fieldName} must be a number`, 400);
  }
};

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

const normalizeJobError = (error) => {
  if (error instanceof Error) return error;
  return new Error(typeof error === "string" ? error : JSON.stringify(error));
};

const emitSharedJobState = async job => {
  if (!job?.projectId || !job.userId) return;
  try {
    const event = await withProjectGuard({projectId:job.projectId,userId:job.userId,capability:'project.read'}, tx =>
      publishProjectEvent({tx,projectId:job.projectId,type:'job.updated',actorId:job.userId,resourceId:job.id,
        payload:{status:job.status,progress:job.progress}}));
    await deliverProjectEvent(event);
  } catch { /* Persisted job status remains authoritative if delivery fails. */ }
};

export const addJobLog = async (jobId, level, message, client = prisma) => {
  return client.jobLog.create({ data: { jobId, level, message } });
};

export const STALE_JOB_TIMEOUT_MS = 25 * 60 * 1000; // 25 minutes for large test suites and AI batch generation
const INACTIVE_HEARTBEAT_TIMEOUT_MS = 6 * 60 * 1000; // 6 minutes of zero logs/activity

const LONG_RUNNING_JOB_TYPES = [
  "AI_TESTS",
  "UNIT_TEST_SUGGEST",
  "UNIT_TEST_APPLY",
  "RUN_TESTS",
  "VITEST_COVERAGE",
  "RUN_VITEST_TESTS",
  "SUPERTEST_COVERAGE",
  "SYSTEM_TEST",
  "CYPRESS_SYSTEM_TEST",
  "CYPRESS_SYSTEM_COVERAGE",
  "PLAYWRIGHT_SYSTEM_TEST",
  "PLAYWRIGHT_SYSTEM_COVERAGE",
  "SYSTEM_TEST_ANALYSIS",
  "SYSTEM_TEST_ASSESSMENT",
  "SYSTEM_TEST_IMPROVEMENT",
  "SYSTEM_TEST_MUTATION",
  "INSTALL_DEPS",
];

export const cleanupStaleJobsForProject = async (projectId, client = prisma) => {
  const activeJobs = await client.job.findMany({
    where: {
      projectId,
      status: { in: ["QUEUED", "RUNNING"] },
    },
    select: { id: true, type: true, status: true, startedAt: true, createdAt: true },
  });

  const now = Date.now();
  for (const job of activeJobs) {
    if (['AI_EVALUATION', 'AI_EVALUATION_PREPARE'].includes(job.type)) continue; // Evaluation uses persisted leases and its own reconciliation.
    const startTime = job.startedAt || job.createdAt;
    const elapsedMs = startTime ? now - new Date(startTime).getTime() : 0;
    const isLongRunning = LONG_RUNNING_JOB_TYPES.includes(job.type);
    const maxLimit = isLongRunning ? STALE_JOB_TIMEOUT_MS : 8 * 60 * 1000;
    // Long-running jobs like RUN_TESTS have 10m runner timeouts, so allow at least 12 minutes of inactivity before cancelling
    const inactiveLimit = isLongRunning ? 12 * 60 * 1000 : INACTIVE_HEARTBEAT_TIMEOUT_MS;

    if (elapsedMs > inactiveLimit) {
      const [latestLog, latestOutput] = await Promise.all([
        client.jobLog.findFirst({
          where: { jobId: job.id },
          orderBy: { createdAt: "desc" },
          select: { createdAt: true },
        }),
        client.jobOutput.findUnique({
          where: { jobId: job.id },
          select: { updatedAt: true },
        }).catch(() => null),
      ]);

      const logTime = latestLog?.createdAt ? new Date(latestLog.createdAt).getTime() : 0;
      const outputTime = latestOutput?.updatedAt ? new Date(latestOutput.updatedAt).getTime() : 0;
      const updateTime = job.updatedAt ? new Date(job.updatedAt).getTime() : 0;
      const startMs = startTime ? new Date(startTime).getTime() : 0;

      const lastActiveMs = Math.max(logTime, outputTime, updateTime, startMs);
      const inactiveMs = now - lastActiveMs;

      const isDead = inactiveMs > inactiveLimit;
      const isHardTimeout = elapsedMs > maxLimit;

      if (isDead || isHardTimeout) {
        const reason = isHardTimeout
          ? `Job execution timed out after ${Math.round(elapsedMs / 1000)}s and was automatically stopped.`
          : `Job became inactive for ${Math.round(inactiveMs / 1000)}s without any progress and was automatically stopped.`;

        await client.job.update({
          where: { id: job.id },
          data: {
            status: "CANCELED",
            finishedAt: new Date(),
            errorMessage: reason,
          },
        });
        await addJobLog(
          job.id,
          "WARN",
          reason,
          client,
        ).catch(() => { });
      }
    }
  }
};

export const cleanupAllStaleJobs = async (userId = null, client = prisma) => {
  const where = {
    status: { in: ["QUEUED", "RUNNING"] },
    ...(userId && { userId }),
  };
  const activeJobs = await client.job.findMany({
    where,
    select: { id: true, type: true, status: true, startedAt: true, createdAt: true },
  });

  const now = Date.now();
  for (const job of activeJobs) {
    if (['AI_EVALUATION', 'AI_EVALUATION_PREPARE'].includes(job.type)) continue;
    const startTime = job.startedAt || job.createdAt;
    const elapsedMs = startTime ? now - new Date(startTime).getTime() : 0;
    const isLongRunning = LONG_RUNNING_JOB_TYPES.includes(job.type);
    const maxLimit = isLongRunning ? STALE_JOB_TIMEOUT_MS : 8 * 60 * 1000;
    // Long-running jobs like RUN_TESTS have 10m runner timeouts, so allow at least 12 minutes of inactivity before cancelling
    const inactiveLimit = isLongRunning ? 12 * 60 * 1000 : INACTIVE_HEARTBEAT_TIMEOUT_MS;

    if (elapsedMs > inactiveLimit) {
      const [latestLog, latestOutput] = await Promise.all([
        client.jobLog.findFirst({
          where: { jobId: job.id },
          orderBy: { createdAt: "desc" },
          select: { createdAt: true },
        }),
        client.jobOutput.findUnique({
          where: { jobId: job.id },
          select: { updatedAt: true },
        }).catch(() => null),
      ]);

      const logTime = latestLog?.createdAt ? new Date(latestLog.createdAt).getTime() : 0;
      const outputTime = latestOutput?.updatedAt ? new Date(latestOutput.updatedAt).getTime() : 0;
      const updateTime = job.updatedAt ? new Date(job.updatedAt).getTime() : 0;
      const startMs = startTime ? new Date(startTime).getTime() : 0;

      const lastActiveMs = Math.max(logTime, outputTime, updateTime, startMs);
      const inactiveMs = now - lastActiveMs;

      const isDead = inactiveMs > inactiveLimit;
      const isHardTimeout = elapsedMs > maxLimit;

      if (isDead || isHardTimeout) {
        const reason = isHardTimeout
          ? `Job execution timed out after ${Math.round(elapsedMs / 1000)}s and was automatically stopped.`
          : `Job became inactive for ${Math.round(inactiveMs / 1000)}s without any progress and was automatically stopped.`;

        await client.job.update({
          where: { id: job.id },
          data: {
            status: "CANCELED",
            finishedAt: new Date(),
            errorMessage: reason,
          },
        });
        await addJobLog(
          job.id,
          "WARN",
          reason,
          client,
        ).catch(() => { });
      }
    }
  }
};

const assertNoActiveJob = async (projectId, type, client = prisma, extraFilters = {}) => {
  await cleanupStaleJobsForProject(projectId, client).catch(() => { });

  const where = { projectId, type, status: { in: ["QUEUED", "RUNNING", "PAUSED"] }, ...extraFilters };
  const running = await client.job.findFirst({
    where,
    select: { id: true },
  });

  if (running) {
    throw new ServiceError(
      `A ${type} job is already queued or running for this project`,
      409,
    );
  }
};

// ---------------------------------------------------------------------------
// Typed convenience creators
// ---------------------------------------------------------------------------

const createTypedJob =
  (type) =>
    ({ projectId, snapshotId, userId, payloadJson, requestId }) =>
      createSnapshotJob({
        projectId,
        snapshotId,
        userId,
        type,
        payloadJson: { snapshotId, ...payloadJson },
        requestId,
      });

export const createInstallDepsJob = createTypedJob("INSTALL_DEPS");

export const createRunTestsJob = ({
  projectId,
  snapshotId,
  userId,
  mode = "FULL",
  testType,
  framework = null,
  requestId,
  chainBuildCfg = false,
  useHermeticMock = true,
  verifyPublishedUnitTests = false,
  knownFailures = [],
  targetFiles = [],
  targetTestNames = [],
  selectedScenarioIds = [],
  selectionMode = "full",
  draftTests = [],
}) => {
  const normalizedFramework =
    typeof framework === "string" &&
    ["auto", "jest", "vitest"].includes(framework.trim().toLowerCase())
      ? framework.trim().toLowerCase()
      : null;
  return createSnapshotJob({
    projectId,
    snapshotId,
    userId,
    type: "RUN_TESTS",
    payloadJson: {
      snapshotId,
      mode,
      ...(testType ? { testType } : {}),
      ...(normalizedFramework ? { framework: normalizedFramework } : {}),
      ...(chainBuildCfg ? { chainBuildCfg: true } : {}),
      ...(verifyPublishedUnitTests ? { verifyPublishedUnitTests: true } : {}),
      ...(Array.isArray(knownFailures) && knownFailures.length > 0 ? { knownFailures } : {}),
      ...(Array.isArray(targetFiles) && targetFiles.length > 0 ? { targetFiles } : {}),
      ...(Array.isArray(targetTestNames) && targetTestNames.length > 0 ? { targetTestNames } : {}),
      ...(Array.isArray(selectedScenarioIds) ? { selectedScenarioIds } : {}),
      ...(selectionMode === "selected" ? { selectionMode: "selected" } : {}),
      ...(Array.isArray(draftTests) && draftTests.length > 0 ? { draftTests } : {}),
      useHermeticMock: useHermeticMock !== false,
    },
    requestId,
  });
};

/** Creates a queued RUN_VITEST_TESTS job for a snapshot. */
export const createVitestJob = createTypedJob("RUN_VITEST_TESTS");

/** Creates a queued browser system-test analysis job for a snapshot. */
export const createSystemTestAnalysisJob = ({
  projectId,
  snapshotId,
  userId,
  runner = null,
  executionMode = "frontend",
  testFile = null,
  selectedFiles = [],
  selectedTitles = [],
  draftId = null,
  expectedCandidateHash = null,
  headed = false,
  watch,
}) => {
  const normalizedMode = String(executionMode || "frontend").toLowerCase().trim();
  if (!["full", "frontend"].includes(normalizedMode)) {
    throw new ServiceError("executionMode must be frontend or full", 400);
  }
  if (runner !== null && !["playwright", "cypress"].includes(String(runner).toLowerCase().trim())) {
    throw new ServiceError("runner must be playwright or cypress", 400);
  }
  const normalizedRunner = runner ? String(runner).toLowerCase().trim() : null;

  return createSnapshotJob({
    projectId,
    snapshotId,
    userId,
    type: "SYSTEM_TEST_ANALYSIS",
    payloadJson: {
      snapshotId,
      runner: normalizedRunner,
      executionMode: normalizedMode,
      testFile: testFile ? String(testFile).trim() : null,
      ...(Array.isArray(selectedFiles) && selectedFiles.length > 0 ? { selectedFiles } : {}),
      ...(Array.isArray(selectedTitles) && selectedTitles.length > 0 ? { selectedTitles } : {}),
      ...(draftId ? { draftId: String(draftId) } : {}),
      ...(expectedCandidateHash ? { expectedCandidateHash: String(expectedCandidateHash) } : {}),
      ...(headed ? { headed: true } : {}),
      ...(watch !== undefined ? { watch } : {}),
    },
  });
};

export const createVitestCoverageJob = createTypedJob("VITEST_COVERAGE");

/** Creates a queued Supertest integration-coverage job for a snapshot. */
export const createSupertestCoverageJob = createTypedJob("SUPERTEST_COVERAGE");
/** @deprecated Use createSystemTestAnalysisJob instead */
export const createCypressSystemCoverageJob = ({ projectId, snapshotId, userId }) =>
  createSystemTestAnalysisJob({ projectId, snapshotId, userId, runner: "cypress" });

/** @deprecated Use createSystemTestAnalysisJob instead */
export const createCypressSystemTestJob = ({ projectId, snapshotId, userId }) =>
  createSystemTestAnalysisJob({ projectId, snapshotId, userId, runner: "cypress" });
export const createBuildCfgJob = createTypedJob("BUILD_CFG");
export const createPerformanceAnalysisJob = createTypedJob("PERFORMANCE_ANALYSIS");
export const createAiSuggestJob = createTypedJob("AI_SUGGEST");
export const createCodeHygieneJob = createTypedJob("CODE_HYGIENE");

export const createAiTestsJob = async ({ projectId, snapshotId, userId, mode = "SKELETON", executionMode = "full", targetEndpoints = null, targetRoutes = null, model, aiTestId, scenarioId, expectedVersion, draftId, systemGenerationDraft = false, requestId }) => {
  validateSelectedAiModel(model);
  if (["PLAYWRIGHT_E2E","PLAYWRIGHT"].includes(mode) && executionMode !== "full") throw new ServiceError("System Test generation requires full-system execution.",400);
  if (systemGenerationDraft && executionMode !== "full") throw new ServiceError("System Test generation requires full-system execution.",400);
  if (!["frontend", "full"].includes(executionMode)) throw new ServiceError("Invalid executionMode", 400);
  return createSnapshotJob({
    projectId,
    snapshotId,
    userId,
    type: "AI_TESTS",
    payloadJson: { snapshotId, mode, executionMode, targetEndpoints, model:model || process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
      ...(Array.isArray(targetRoutes) ? { targetRoutes } : {}),
      ...(systemGenerationDraft ? { systemGenerationDraft: true } : {}),
      ...(aiTestId ? { aiTestId } : {}), ...(draftId ? { draftId } : {}), ...(scenarioId ? { scenarioId } : {}), ...(expectedVersion ? { expectedVersion } : {}) },
    ...(requestId ? { requestId } : {}),
  });
};

export const createAnalysisJob = async ({ projectId, snapshotId, userId, requestId }) => {
  assertStringField(projectId,'projectId');
  assertStringField(snapshotId,'snapshotId');
  assertStringField(userId,'userId');
  const admitted = await admitProjectOperation({projectId,snapshotId,userId,type:'ANALYSIS',input:{snapshotId},requestId});
  return {...admitted.job,reused:admitted.reused,operationId:admitted.operationId};
};

const createWorkspaceScanJob = async ({ projectId, snapshotId, userId, mode }) => {
  assertStringField(projectId, "projectId");
  assertStringField(snapshotId, "snapshotId");
  assertStringField(userId, "userId");
  assertStringField(mode, "mode");

  await resolveProjectAccess({ projectId, userId, capability: "project.read" });

  const [snapshot, user] = await Promise.all([
    prisma.projectSnapshot.findUnique({
      where: { id: snapshotId },
      select: { id: true, projectId: true },
    }),
    prisma.user.findUnique({ where: { id: userId }, select: { id: true } }),
  ]);
  if (!snapshot) throw new ServiceError("Snapshot not found", 404);
  if (snapshot.projectId !== projectId) {
    throw new ServiceError("Snapshot does not belong to project", 400);
  }
  if (!user) throw new ServiceError("User not found", 404);

  const activeCandidates = await prisma.job.findMany({
    where: {
      projectId,
      snapshotId,
      type: "PARSE_COVERAGE",
      status: { in: ["QUEUED", "RUNNING"] },
    },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      projectId: true,
      snapshotId: true,
      userId: true,
      type: true,
      status: true,
      progress: true,
      payloadJson: true,
      createdAt: true,
    },
  });

  const existingSameMode = activeCandidates.find((candidate) => {
    try {
      const parsed = candidate.payloadJson ? JSON.parse(candidate.payloadJson) : {};
      return String(parsed?.mode || "").toUpperCase() === mode;
    } catch {
      return false;
    }
  });
  if (existingSameMode) {
    return { ...existingSameMode, mode, reused: true };
  }

  const job = await prisma.$transaction(async (tx) => {
    const created = await tx.job.create({
      data: {
        projectId,
        snapshotId,
        userId,
        type: "PARSE_COVERAGE",
        status: "QUEUED",
        progress: 0,
        payloadJson: JSON.stringify({ snapshotId, mode }),
      },
    });
    await addJobLog(created.id, "INFO", `Job created (PARSE_COVERAGE:${mode})`, tx);
    return created;
  });

  return { ...job, mode, reused: false };
};

export const createUnitScanJob = ({ projectId, snapshotId, userId }) =>
  createWorkspaceScanJob({ projectId, snapshotId, userId, mode: "UNIT_SCAN_FUNCTIONS" });

export const createIntegrationScanJob = ({ projectId, snapshotId, userId }) =>
  createWorkspaceScanJob({ projectId, snapshotId, userId, mode: "INTEGRATION_SCAN_APIS" });

export const createSystemDiscoveryJob = ({ projectId, snapshotId, userId }) =>
  createWorkspaceScanJob({ projectId, snapshotId, userId, mode: "SYSTEM_SCAN_SCREENS" });

// ---------------------------------------------------------------------------
// Create jobs
// ---------------------------------------------------------------------------

export const createSnapshotIngestJob = async ({
  projectId,
  userId,
  checksum,
  storagePath,
}) => {
  assertStringField(projectId, "projectId");
  assertStringField(userId, "userId");
  assertStringField(checksum, "checksum");
  assertStringField(storagePath, "storagePath");

  const cached = await reuseSnapshotHistory({
    projectId,
    checksum,
    commitSha: null,
  });
  if (cached) {
    return { reused: true, result: cached };
  }

  const created = await withProjectGuard({ projectId, userId, capability: 'integrations.write' }, async (tx) => {
    const [project, user] = await Promise.all([
      tx.project.findUnique({ where: { id: projectId }, select: { id: true } }),
      tx.user.findUnique({ where: { id: userId }, select: { id: true } }),
    ]);

    if (!project) throw new ServiceError("Project not found", 404);
    if (!user) throw new ServiceError("User not found", 404);

    await assertNoActiveJob(projectId, "INGEST", tx);
    await assertEditorSnapshotChangeAllowed(tx, projectId);

    const snapshot = await tx.projectSnapshot.create({
      data: { projectId, source: "ZIP", checksum, storagePath },
    });
    await tx.project.update({ where: { id: projectId }, data: { workspaceRevision: { increment: 1 } } });

    const job = await tx.job.create({
      data: {
        projectId,
        snapshotId: snapshot.id,
        userId,
        type: "INGEST",
        status: "QUEUED",
        progress: 0,
        payloadJson: JSON.stringify({ checksum, storagePath }),
      },
    });

    await addJobLog(job.id, "INFO", "Job created", tx);

    return { reused: false, snapshot, job };
  });
  projectAccessModule.invalidateProjectAccessCache?.(projectId);
  return created;
};

export const createIngestJobForSnapshot = async ({
  projectId,
  snapshotId,
  userId,
  payloadJson = null,
}) => {
  assertStringField(projectId, "projectId");
  assertStringField(snapshotId, "snapshotId");
  assertStringField(userId, "userId");

  const [snapshot, user] = await Promise.all([
    prisma.projectSnapshot.findUnique({
      where: { id: snapshotId },
      select: { id: true, projectId: true },
    }),
    prisma.user.findUnique({ where: { id: userId }, select: { id: true } }),
  ]);

  if (!snapshot) throw new ServiceError("Snapshot not found", 404);
  if (snapshot.projectId !== projectId)
    throw new ServiceError("Snapshot does not belong to project", 400);
  if (!user) throw new ServiceError("User not found", 404);

  await assertNoActiveJob(projectId, "INGEST");

  const job = await prisma.job.create({
    data: {
      projectId,
      snapshotId,
      userId,
      type: "INGEST",
      status: "QUEUED",
      progress: 0,
      payloadJson: payloadJson != null ? JSON.stringify(payloadJson) : null,
    },
  });

  await addJobLog(job.id, "INFO", "Job created");

  return job;
};

/**
 * Creates a queued INGEST job for an asynchronous GitHub repository import.
 * `snapshotId` starts null and is linked once the clone succeeds.
 */
export const createGitHubIngestJob = async ({
  projectId,
  userId,
  payloadJson = {},
}) => {
  assertStringField(projectId, "projectId");
  assertStringField(userId, "userId");

  const job = await withProjectGuard({ projectId, userId, capability: "integrations.write" }, async (tx) => {
    const [project, user] = await Promise.all([
      tx.project.findUnique({ where: { id: projectId }, select: { id: true } }),
      tx.user.findUnique({ where: { id: userId }, select: { id: true } }),
    ]);

    if (!project) throw new ServiceError("Project not found", 404);
    if (!user) throw new ServiceError("User not found", 404);

    await assertNoActiveJob(projectId, "INGEST", tx);
    await assertEditorSnapshotChangeAllowed(tx, projectId);

    const created = await tx.job.create({
      data: {
        projectId,
        snapshotId: null,
        userId,
        type: "INGEST",
        status: "QUEUED",
        progress: 0,
        payloadJson: JSON.stringify({ source: "GITHUB", ...payloadJson }),
      },
    });

    await addJobLog(created.id, "INFO", "GitHub import job created", tx);
    return created;
  });

  projectAccessModule.invalidateProjectAccessCache?.(projectId);
  return job;
};

const TEST_AND_AI_JOB_TYPES = new Set(AUTO_TRANSITION_DOING_JOB_TYPES);

export const autoTransitionProjectToDoingIfNeeded = async (projectId, db = prisma) => {
  if (!projectId) return;
  try {
    const proj = await db.project.findUnique({
      where: { id: projectId },
      select: { id: true, lifecycleStatus: true, ownerId: true },
    });
    if (proj && proj.lifecycleStatus === 'NOT_STARTED') {
      const updateResult = await db.project.updateMany({
        where: { id: projectId, lifecycleStatus: 'NOT_STARTED' },
        data: { lifecycleStatus: 'DOING', lifecycleUpdatedAt: new Date() },
      });
      if (updateResult.count > 0) {
        let memberIds = [];
        try {
          if (typeof db.projectMember?.findMany === 'function') {
            const members = await db.projectMember.findMany({
              where: { projectId },
              select: { userId: true },
            });
            memberIds = members.map((m) => m.userId).filter(Boolean);
          }
        } catch (memberErr) {
          console.warn('[autoTransitionProjectToDoingIfNeeded] Failed to load project members:', memberErr?.message || memberErr);
        }
        const affectedUserIds = [...new Set([proj.ownerId, ...memberIds].filter(Boolean))];
        try {
          const { clearPortfolioCache } = await import('./portfolioDashboard.service.js');
          for (const uid of affectedUserIds) {
            clearPortfolioCache(uid);
          }
        } catch (cacheErr) {
          console.warn('[autoTransitionProjectToDoingIfNeeded] Portfolio cache clear failed:', cacheErr?.message || cacheErr);
        }
        try {
          const { clearUnifiedDashboardCache } = await import('./unifiedQualityDashboard.service.js');
          clearUnifiedDashboardCache();
        } catch (unifiedErr) {
          console.warn('[autoTransitionProjectToDoingIfNeeded] Unified cache clear failed:', unifiedErr?.message || unifiedErr);
        }
        try {
          const { emitPortfolioProjectUpdated } = await import('../realtime/portfolioSocket.emitter.js');
          emitPortfolioProjectUpdated({
            projectId,
            userId: proj.ownerId,
            userIds: affectedUserIds,
            lifecycleStatus: 'DOING',
            action: 'AUTO_TRANSITION',
          });
        } catch (emitErr) {
          console.warn('[autoTransitionProjectToDoingIfNeeded] Portfolio socket emit failed:', emitErr?.message || emitErr);
        }
        try {
          const { emitDashboardMetricsUpdated } = await import('./dashboardEvents.service.js');
          emitDashboardMetricsUpdated(projectId, { reason: 'project-status-updated', lifecycleStatus: 'DOING' }).catch((dashErr) => {
            console.warn('[autoTransitionProjectToDoingIfNeeded] Dashboard metrics emit failed:', dashErr?.message || dashErr);
          });
        } catch (dashImportErr) {
          console.warn('[autoTransitionProjectToDoingIfNeeded] Dashboard events import failed:', dashImportErr?.message || dashImportErr);
        }
      }
    }
  } catch (err) {
    console.warn('[autoTransitionProjectToDoingIfNeeded] Transition check failed:', err?.message || err);
  }
};

export const createSnapshotJob = async ({
  projectId,
  snapshotId,
  userId,
  type,
  payloadJson = null,
  requestId,
}) => {
  assertStringField(projectId, "projectId");
  assertStringField(snapshotId, "snapshotId");
  assertStringField(userId, "userId");
  assertStringField(type, "type");

  if (!JOB_TYPES.includes(type)) {
    throw new ServiceError(
      `Invalid job type. Must be one of: ${JOB_TYPES.join(", ")}`,
      400,
    );
  }

  if (TEST_AND_AI_JOB_TYPES.has(type)) {
    void autoTransitionProjectToDoingIfNeeded(projectId);
  }

  if (['RUN_TESTS','ANALYSIS','AI_TESTS','AI_SUGGEST','SUPERTEST_COVERAGE','INSTALL_DEPS','RUN_VITEST_TESTS','VITEST_COVERAGE','BUILD_CFG','PERFORMANCE_ANALYSIS','CODE_HYGIENE','QUALITY_ANALYSIS','SECURITY_ANALYSIS','SYSTEM_TEST_ANALYSIS','SYSTEM_TEST_ASSESSMENT','SYSTEM_TEST_IMPROVEMENT','SYSTEM_TEST_MUTATION'].includes(type)) {
    const admitted = await admitProjectOperation({projectId,snapshotId,userId,type,input:payloadJson || {},requestId});
    return {...admitted.job,reused:admitted.reused,operationId:admitted.operationId};
  }
  await resolveProjectAccess({projectId,userId,capability:(type.startsWith('AI_') || type === 'UNIT_TEST_SUGGEST') ? 'ai.use' : 'tests.run'});

  const [snapshot, user] = await Promise.all([
    prisma.projectSnapshot.findUnique({
      where: { id: snapshotId },
      select: { id: true, projectId: true },
    }),
    prisma.user.findUnique({ where: { id: userId }, select: { id: true } }),
  ]);

  if (!snapshot) throw new ServiceError("Snapshot not found", 404);
  if (snapshot.projectId !== projectId)
    throw new ServiceError("Snapshot does not belong to project", 400);
  if (!user) throw new ServiceError("User not found", 404);

  await assertNoActiveJob(projectId, type, prisma, { snapshotId });

  let job;
  try {
    job = await prisma.job.create({
      data: {
        projectId,
        snapshotId,
        userId,
        type,
        status: "QUEUED",
        progress: 0,
        payloadJson: payloadJson != null ? JSON.stringify(payloadJson) : null,
      },
    });
  } catch (error) {
    if (error.code === 'P2002') {
      throw new ServiceError(
        `A ${type} job is already queued or running for this project/snapshot`,
        409,
      );
    }
    throw error;
  }

  await addJobLog(job.id, "INFO", `Job created (${type})`);

  return job;
};

// ---------------------------------------------------------------------------
// State transitions
// ---------------------------------------------------------------------------

export const updateJobProgress = async (jobId, progress) => {
  assertStringField(jobId, "jobId");
  assertNumberField(progress, "progress");

  const currentJob = await prisma.job.findUnique({
    where: { id: jobId },
    select: { id: true, status: true },
  });

  if (!currentJob) throw new ServiceError("Job not found", 404);
  if (TERMINAL_STATUSES.includes(currentJob.status)) {
    throw new ServiceError("Cannot update progress for a completed job", 400);
  }

  const clamped = Math.max(0, Math.min(100, progress));

  const job = await prisma.job.update({
    where: { id: jobId },
    data: { progress: clamped },
  });

  await addJobLog(jobId, "INFO", `Progress ${clamped}%`);
  await emitSharedJobState(job);
  try {
    emitPortfolioRunProgress({
      projectId: job.projectId,
      snapshotId: job.snapshotId,
      jobId: job.id,
      jobType: job.type,
      progress: clamped,
      userId: job.userId,
    });
  } catch (_) {}
  return job;
};

export const invalidateAllDashboardCaches = async (snapshotId, userId) => {
  try {
    const { clearUnifiedDashboardCache } = await import("./unifiedQualityDashboard.service.js");
    if (snapshotId) clearUnifiedDashboardCache(snapshotId);
  } catch (_) {}
  try {
    const { clearPortfolioCache } = await import("./portfolioDashboard.service.js");
    clearPortfolioCache(userId || null);
  } catch (_) {}
  try {
    const { invalidateCoverageCache } = await import("../controllers/coverage.controller.js");
    if (snapshotId) invalidateCoverageCache(snapshotId);
  } catch (_) {}
  try {
    const { invalidateEndpointCache } = await import("./integrationWorkspace.service.js");
    if (snapshotId) invalidateEndpointCache(snapshotId);
  } catch (_) {}
};

export const markJobRunning = async (jobId) => {
  assertStringField(jobId, "jobId");

  const currentJob = await prisma.job.findUnique({
    where: { id: jobId },
    select: { id: true, status: true },
  });

  if (!currentJob) throw new ServiceError("Job not found", 404);
  if (currentJob.status === "CANCELED")
    throw new ServiceError("Cannot start a canceled job", 400);
  if (currentJob.status !== "QUEUED")
    throw new ServiceError("Only queued jobs can be started", 400);

  const job = await prisma.job.update({
    where: { id: jobId },
    data: { status: "RUNNING", startedAt: new Date() },
  });

  if (TEST_AND_AI_JOB_TYPES.has(job.type)) {
    void autoTransitionProjectToDoingIfNeeded(job.projectId).catch((err) => {
      console.warn('[markJobRunning] autoTransitionProjectToDoingIfNeeded failed:', err?.message || err);
    });
  }

  try {
    emitPortfolioRunStarted({
      projectId: job.projectId,
      snapshotId: job.snapshotId,
      jobId: job.id,
      jobType: job.type,
      userId: job.userId,
      startedAt: job.startedAt,
    });
  } catch (_) {}

  await addJobLog(jobId, "INFO", "Job started");
  return job;
};

export const markJobSuccess = async (jobId,resultJson) => {
  if (currentProjectOperation()?.preparedPublications) {
    const current = await prisma.job.findUnique({where:{id:jobId}});
    await stagePreparedPublication(async tx => {
      const completed = await markJobSuccessInternal(jobId,resultJson,tx,false);
      deferPreparedCommit(async()=>{
        await invalidateAllDashboardCaches(current?.snapshotId, current?.userId);
        await emitSharedJobState(completed || { ...current, status: 'SUCCESS', progress: 100 });
        try {
          emitPortfolioRunCompleted({
            projectId: current?.projectId,
            snapshotId: current?.snapshotId,
            jobId: current?.id || jobId,
            jobType: current?.type,
            status: "SUCCESS",
            durationMs: completed?.computeTimeMs || 0,
            userId: current?.userId,
          });
        } catch (_) {}
        try {
          await notificationService.createJobFinishedNotification(jobId);
        } catch (error) {
          console.error(`[job.service] Notification failed for job ${jobId}:`, error);
        }
      });
    });
    return {...current,status:'SUCCESS'};
  }
  const job = await withOperationPublishGuard(tx => markJobSuccessInternal(jobId,resultJson,tx,false));
  await invalidateAllDashboardCaches(job?.snapshotId, job?.userId);
  await emitSharedJobState(job);
  try {
    emitPortfolioRunCompleted({
      projectId: job.projectId,
      snapshotId: job.snapshotId,
      jobId: job.id,
      jobType: job.type,
      status: "SUCCESS",
      durationMs: job.computeTimeMs || 0,
      userId: job.userId,
    });
  } catch (_) {}
  try { await notificationService.createJobFinishedNotification(jobId); }
  catch (error) { console.error(`[job.service] Notification failed for job ${jobId}:`,error); }
  return job;
};

const markJobSuccessInternal = async (jobId, resultJson, db = prisma, notify = true) => {
  assertStringField(jobId, "jobId");

  const currentJob = await db.job.findUnique({
    where: { id: jobId },
    select: { id: true, status: true, userId: true, projectId: true, startedAt: true },
  });

  if (!currentJob) throw new ServiceError("Job not found", 404);
  if (isJobCanceled(jobId) || currentJob.status === "CANCELED") {
    throw new ServiceError("Cannot mark a canceled job as succeeded", 400);
  }
  if (currentJob.status !== "RUNNING")
    throw new ServiceError("Only running jobs can be marked as succeeded", 400);

  const resultString = JSON.stringify(resultJson ?? {});

  const finishedAt = new Date();
  const computeTimeMs = currentJob.startedAt
    ? finishedAt.getTime() - currentJob.startedAt.getTime()
    : 0;

  const [job] = await Promise.all([
    db.job.update({
      where: { id: jobId },
      data: {
        status: "SUCCESS",
        progress: 100,
        finishedAt,
        computeTimeMs,
        resultJson: resultString,
      },
    }),
    // Runners stream their output while a job is running. Keep that diagnostic
    // output intact; only use the result JSON as output when nothing was streamed.
    db.jobOutput.upsert({
      where: { jobId },
      create: { jobId, stdout: resultString },
      update: {},
    }),
  ]);

  await addJobLog(jobId, "INFO", "Job succeeded", db);

  try {
    if (notify) await notificationService.createJobFinishedNotification(jobId);
  } catch (err) {
    console.error(`[job.service] Notification failed for job ${jobId}:`, err);
  }

  return job;
};

export const markJobFailed = async (jobId, error) => {
  assertStringField(jobId, "jobId");

  const normalizedError = normalizeJobError(error);

  const currentJob = await prisma.job.findUnique({
    where: { id: jobId },
    select: { id: true, status: true, startedAt: true },
  });

  if (!currentJob) throw new ServiceError("Job not found", 404);
  if (currentJob.status !== "RUNNING")
    throw new ServiceError("Only running jobs can be marked as failed", 400);

  const finishedAt = new Date();
  const computeTimeMs = currentJob.startedAt
    ? finishedAt.getTime() - currentJob.startedAt.getTime()
    : 0;

  const job = await prisma.job.update({
    where: { id: jobId },
    data: {
      status: "FAILED",
      finishedAt,
      computeTimeMs,
      errorMessage: normalizedError.message,
    },
  });

  await addJobLog(job.id, "ERROR", `Job failed: ${normalizedError.message}`);
  await invalidateAllDashboardCaches(job.snapshotId, job.userId);
  await emitSharedJobState(job);
  try {
    emitPortfolioRunCompleted({
      projectId: job.projectId,
      snapshotId: job.snapshotId,
      jobId: job.id,
      jobType: job.type,
      status: "FAILED",
      durationMs: job.computeTimeMs || 0,
      userId: job.userId,
    });
  } catch (_) {}
  return job;
};

export const markQueuedJobFailed = async (jobId, error) => {
  assertStringField(jobId, "jobId");

  const normalizedError = normalizeJobError(error);

  const currentJob = await prisma.job.findUnique({
    where: { id: jobId },
    select: { id: true, status: true },
  });

  if (!currentJob) throw new ServiceError("Job not found", 404);
  if (currentJob.status !== "QUEUED")
    throw new ServiceError(
      "Only queued jobs can be marked as failed via this method",
      400,
    );

  const finishedAt = new Date();

  const job = await prisma.job.update({
    where: { id: jobId },
    data: {
      status: "FAILED",
      finishedAt,
      computeTimeMs: 0,
      errorMessage: normalizedError.message,
    },
  });

  await addJobLog(
    job.id,
    "ERROR",
    `Job failed (from QUEUED): ${normalizedError.message}`,
  );
  return job;
};

export const cancelJob = async (jobId) => {
  assertStringField(jobId, "jobId");

  const currentJob = await prisma.job.findUnique({
    where: { id: jobId },
    select: { id: true, status: true, userId: true, projectId: true, type: true },
  });

  if (!currentJob) throw new ServiceError("Job not found", 404);
  if (currentJob.type === 'AI_EVALUATION') {
    await (await import('./aiEvaluation/runner.service.js')).cancelEvaluationJob(jobId);
    return prisma.job.findUnique({ where: { id: jobId } });
  }

  // Idempotent: repeated cancel requests return the canceled job safely
  if (currentJob.status === "CANCELED") {
    abortJob(jobId);
    return currentJob;
  }

  // Finished jobs cannot be canceled
  if (currentJob.status === "SUCCESS") {
    throw new ServiceError("Cannot cancel a job that has already completed successfully", 400);
  }

  if (!["QUEUED", "RUNNING", "PAUSED"].includes(currentJob.status)) {
    throw new ServiceError("Only queued, running, or paused jobs can be canceled", 400);
  }

  const job = await prisma.job.update({
    where: { id: jobId },
    data: { status: "CANCELED", finishedAt: new Date() },
  });

  await prisma.projectOperation.updateMany({where:{primaryJobId:jobId,status:{in:['ADMITTED','QUEUED','RUNNING','PUBLISHING']}},data:{status:'CANCELED'}});
  await addJobLog(jobId, "INFO", "Job canceled");
  abortJob(jobId);
  return job;
};

export const pauseJob = async (jobId) => {
  assertStringField(jobId, "jobId");
  const currentJob = await prisma.job.findUnique({
    where: { id: jobId },
    select: { id: true, status: true },
  });
  if (!currentJob) throw new ServiceError("Job not found", 404);
  if (currentJob.status === "PAUSED") return currentJob;
  if (!["QUEUED", "RUNNING"].includes(currentJob.status)) {
    throw new ServiceError("Only queued or running jobs can be paused", 400);
  }

  const job = await prisma.$transaction(async (tx) => {
    const updated = await tx.job.update({
      where: { id: jobId },
      data: { status: "PAUSED", finishedAt: null, errorMessage: null },
    });
    await tx.projectOperation.updateMany({
      where: { primaryJobId: jobId, status: { in: ["ADMITTED", "QUEUED", "RUNNING", "PUBLISHING"] } },
      data: { status: "PAUSED" },
    });
    await addJobLog(jobId, "INFO", "Job paused. Resume will continue from the next safe checkpoint.", tx);
    return updated;
  });
  try {
    const { removeQueuedJob } = await import('./queue.service.js');
    await removeQueuedJob(currentJob.type, jobId);
  } catch (error) {
    console.error(`[Job ${jobId}] Could not remove paused BullMQ delivery:`, error);
  }
  abortJob(jobId);
  return job;
};

export const resumeJob = async (jobId) => {
  assertStringField(jobId, "jobId");
  const currentJob = await prisma.job.findUnique({
    where: { id: jobId },
    select: { id: true, status: true, type: true, payloadJson: true },
  });
  if (!currentJob) throw new ServiceError("Job not found", 404);
  if (currentJob.status !== "PAUSED") {
    throw new ServiceError("Only paused jobs can be resumed", 400);
  }

  let payload = {};
  if (currentJob.payloadJson) {
    try {
      payload = typeof currentJob.payloadJson === "string"
        ? JSON.parse(currentJob.payloadJson)
        : currentJob.payloadJson;
    } catch (error) {
      console.warn(`[Job ${jobId}] Could not parse paused job payload before resume:`, error?.message || error);
    }
  }

  try {
    const { waitForJobDeliveryToFinish } = await import('./queue.service.js');
    await waitForJobDeliveryToFinish(currentJob.type, jobId);
  } catch (error) {
    console.error(`[Job ${jobId}] Paused worker has not finished yet:`, error);
    throw error;
  }

  resetJobCancellation(jobId);
  const job = await prisma.$transaction(async (tx) => {
    const updated = await tx.job.update({
      where: { id: jobId },
      data: { status: "QUEUED", startedAt: null, finishedAt: null, errorMessage: null },
    });
    await tx.projectOperation.updateMany({
      where: { primaryJobId: jobId, status: "PAUSED" },
      data: { status: "QUEUED" },
    });
    await addJobLog(jobId, "INFO", "Job resumed and placed back in the queue.", tx);
    return updated;
  });

  try {
    const { addJobToQueue } = await import("./queue.service.js");
    await addJobToQueue(currentJob.type, jobId, payload);
  } catch (error) {
    console.error(`[Job ${jobId}] Could not requeue paused job:`, error);
    await prisma.job.update({
      where: { id: jobId },
      data: { status: "PAUSED", errorMessage: `Unable to requeue job: ${error.message || "queue unavailable"}` },
    }).catch((updateError) => {
      console.error(`[Job ${jobId}] Could not restore PAUSED status after requeue failure:`, updateError);
    });
    throw error;
  }
  return job;
};

export const retryJob = async (jobId) => {
  assertStringField(jobId, "jobId");

  const oldJob = await prisma.job.findUnique({ where: { id: jobId } });

  if (!oldJob) throw new ServiceError("Job not found", 404);
  if (oldJob.status !== "FAILED")
    throw new ServiceError("Only failed jobs can be retried", 400);
  if (!oldJob.userId) throw new ServiceError("Job has no owner", 400);
  if (oldJob.type !== "INGEST")
    throw new ServiceError("Only INGEST jobs can be retried", 400);

  let parsedPayload = null;
  if (oldJob.payloadJson) {
    try {
      parsedPayload = JSON.parse(oldJob.payloadJson);
    } catch {
      parsedPayload = null;
    }
  }

  if (!oldJob.snapshotId) {
    if (parsedPayload?.source === "GITHUB") {
      const newJob = await createGitHubIngestJob({
        projectId: oldJob.projectId,
        userId: oldJob.userId,
        payloadJson: parsedPayload,
      });
      await addJobLog(newJob.id, "INFO", `Retried from failed job ${jobId}`);
      return newJob;
    }
    throw new ServiceError("Job has no associated snapshot", 400);
  }

  const snapshot = await prisma.projectSnapshot.findUnique({
    where: { id: oldJob.snapshotId },
    select: { id: true, projectId: true },
  });

  if (!snapshot) throw new ServiceError("Snapshot not found", 404);
  if (snapshot.projectId !== oldJob.projectId)
    throw new ServiceError("Snapshot does not belong to project", 400);

  await assertNoActiveJob(oldJob.projectId, "INGEST");

  const newJob = await createIngestJobForSnapshot({
    projectId: oldJob.projectId,
    snapshotId: oldJob.snapshotId,
    userId: oldJob.userId,
    payloadJson: parsedPayload,
  });

  await addJobLog(newJob.id, "INFO", `Retried from failed job ${jobId}`);
  return newJob;
};

// ---------------------------------------------------------------------------
// Read operations
// ---------------------------------------------------------------------------

export const getJobById = async (jobId) => {
  assertStringField(jobId, "jobId");

  const job = await prisma.job.findUnique({
    where: { id: jobId },
    include: {
      snapshot: true,
      logs: { orderBy: { createdAt: "asc" } },
      output: true,
    },
  });

  if (!job) throw new ServiceError("Job not found", 404);
  return {...job,snapshot:operationSnapshot(job.snapshot)};
};

export const getProjectJobs = async (projectId) => {
  assertStringField(projectId, "projectId");
  return prisma.job.findMany({
    where: { projectId },
    orderBy: { createdAt: "desc" },
  });
};

export const getRunningJobs = async (projectId) => {
  assertStringField(projectId, "projectId");
  return prisma.job.findMany({
    where: { projectId, status: { in: ["QUEUED", "RUNNING", "PAUSED"] } },
  });
};

export const getJobStats = async (projectId) => {
  assertStringField(projectId, "projectId");

  const [queued, running, success, failed] = await Promise.all([
    prisma.job.count({ where: { projectId, status: "QUEUED" } }),
    prisma.job.count({ where: { projectId, status: "RUNNING" } }),
    prisma.job.count({ where: { projectId, status: "SUCCESS" } }),
    prisma.job.count({ where: { projectId, status: "FAILED" } }),
  ]);

  return { queued, running, success, failed };
};

/**
 * Create a job to run Playwright System Tests
 */
export const createPlaywrightJob = async ({ projectId, snapshotId, userId, testDirectory }) => {
  if (!projectId || !snapshotId) {
    throw new Error("projectId and snapshotId are required");
  }

  void autoTransitionProjectToDoingIfNeeded(projectId);

  const job = await prisma.job.create({
    data: {
      type: "PLAYWRIGHT_SYSTEM_TEST",
      status: "QUEUED",
      projectId,
      snapshotId,
      // Store testDirectory (if any) as a stringified JSON in payloadJson
      payloadJson: testDirectory ? JSON.stringify({ testDirectory }) : null,
      ...(userId ? { userId } : {}),
    },
  });

  return job;
};

/** @deprecated Use createSystemTestAnalysisJob instead */
export const createPlaywrightSystemCoverageJob = async ({ projectId, snapshotId, userId, testDirectory }) => {
  return createSystemTestAnalysisJob({
    projectId,
    snapshotId,
    userId,
    runner: "playwright",
  });
};

