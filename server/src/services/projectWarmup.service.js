import prisma from "../config/prisma.js";
import { resolveProjectAccess } from "./projectAccess.service.js";
import {
  createAnalysisJob,
  createUnitScanJob,
  createIntegrationScanJob,
  createSystemDiscoveryJob,
} from "./job.service.js";
import { addJobToQueue } from "./queue.service.js";

const SCAN_MODES = Object.freeze({
  unit: "UNIT_SCAN_FUNCTIONS",
  integration: "INTEGRATION_SCAN_APIS",
  system: "SYSTEM_SCAN_SCREENS",
});

const inFlightWarmups = new Map();

const parsePayload = (value) => {
  if (!value) return {};
  if (typeof value === "object") return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (error) {
    console.warn("[ProjectWarmup] Failed to parse job payload:", error?.message || error);
    return {};
  }
};

const latestJobFor = (jobs, predicate) =>
  jobs
    .filter(predicate)
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0] || null;

const phaseFromJob = (job, ready = false) => {
  if (ready) return { status: "READY", jobId: job?.id || null };
  if (!job) return { status: "MISSING", jobId: null };
  if (job.status === "RUNNING") return { status: "RUNNING", jobId: job.id, progress: job.progress };
  if (job.status === "QUEUED") return { status: "QUEUED", jobId: job.id, progress: job.progress };
  return { status: "MISSING", jobId: job.id, previousStatus: job.status };
};

async function enqueueIfNeeded({ phase, current, create, type, projectId, snapshotId, userId }) {
  if (["READY", "QUEUED", "RUNNING"].includes(current.status)) return current;

  try {
    const job = await create({ projectId, snapshotId, userId });
    if (!job?.reused) {
      await addJobToQueue(type, job.id, { projectId, snapshotId, warmup: true });
    }
    return {
      status: job?.status === "RUNNING" ? "RUNNING" : "QUEUED",
      jobId: job?.id || null,
      progress: job?.progress ?? 0,
    };
  } catch (error) {
    console.error("[ProjectWarmup] Failed to enqueue " + phase + " warmup:", error);
    return { status: "FAILED", jobId: null, error: error.message || "Unable to queue warmup job" };
  }
}

/**
 * Ensures the lightweight static indexes needed by the three testing layers
 * exist for a project snapshot. This is intentionally idempotent and never
 * runs tests, installs dependencies, starts Docker, or calls an AI provider.
 */
async function ensureProjectWarmupInternal({ projectId, userId, snapshotId = null }) {
  const { project } = await resolveProjectAccess({
    projectId,
    userId,
    capability: "project.read",
  });

  const snapshotWhere = snapshotId
    ? { projectId, id: snapshotId }
    : project.activeSnapshotId
      ? { projectId, id: project.activeSnapshotId }
      : { projectId };
  const snapshot = await prisma.projectSnapshot.findFirst({
    where: {
      ...snapshotWhere,
    },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      projectId: true,
      rootDir: true,
      contentHash: true,
      createdAt: true,
    },
  });

  if (!snapshot) {
    return {
      projectId,
      snapshotId: null,
      status: "WAITING_FOR_SNAPSHOT",
      phases: {},
    };
  }

  if (!snapshot.rootDir) {
    return {
      projectId,
      snapshotId: snapshot.id,
      status: "WAITING_FOR_INGEST",
      phases: {
        structure: { status: "WAITING" },
        unit: { status: "WAITING" },
        integration: { status: "WAITING" },
        system: { status: "WAITING" },
      },
    };
  }

  const [jobs, structure, unitFunctions, systemScenarios] = await Promise.all([
    prisma.job.findMany({
      where: { projectId, snapshotId: snapshot.id, type: { in: ["ANALYSIS", "PARSE_COVERAGE"] } },
      orderBy: { createdAt: "desc" },
      select: { id: true, type: true, status: true, progress: true, payloadJson: true, createdAt: true },
    }),
    prisma.projectStructureAnalysis.findUnique({
      where: { snapshotId: snapshot.id },
      select: { id: true, updatedAt: true },
    }),
    prisma.coverageFunction.count({ where: { snapshotId: snapshot.id } }),
    prisma.systemScenario.count({ where: { snapshotId: snapshot.id } }),
  ]);

  const analysisJob = latestJobFor(jobs, (job) => job.type === "ANALYSIS");
  const unitJob = latestJobFor(jobs, (job) => job.type === "PARSE_COVERAGE" && parsePayload(job.payloadJson).mode === SCAN_MODES.unit);
  const integrationJob = latestJobFor(jobs, (job) => job.type === "PARSE_COVERAGE" && parsePayload(job.payloadJson).mode === SCAN_MODES.integration);
  const systemJob = latestJobFor(jobs, (job) => job.type === "PARSE_COVERAGE" && parsePayload(job.payloadJson).mode === SCAN_MODES.system);

  const phases = {
    structure: phaseFromJob(analysisJob, Boolean(structure)),
    unit: phaseFromJob(unitJob, Boolean(unitFunctions > 0)),
    integration: phaseFromJob(integrationJob, integrationJob?.status === "SUCCESS"),
    // A finished scan that found no screens (e.g. API-only projects) is still
    // ready; otherwise every page load would queue another discovery job.
    system: phaseFromJob(systemJob, Boolean(systemScenarios > 0) || systemJob?.status === "SUCCESS"),
  };

  phases.structure = await enqueueIfNeeded({
    phase: "structure",
    current: phases.structure,
    create: createAnalysisJob,
    type: "ANALYSIS",
    projectId,
    snapshotId: snapshot.id,
    userId,
  });
  phases.unit = await enqueueIfNeeded({
    phase: "unit",
    current: phases.unit,
    create: createUnitScanJob,
    type: "PARSE_COVERAGE",
    projectId,
    snapshotId: snapshot.id,
    userId,
  });
  phases.integration = await enqueueIfNeeded({
    phase: "integration",
    current: phases.integration,
    create: createIntegrationScanJob,
    type: "PARSE_COVERAGE",
    projectId,
    snapshotId: snapshot.id,
    userId,
  });
  phases.system = await enqueueIfNeeded({
    phase: "system",
    current: phases.system,
    create: createSystemDiscoveryJob,
    type: "PARSE_COVERAGE",
    projectId,
    snapshotId: snapshot.id,
    userId,
  });

  const statuses = Object.values(phases).map((phase) => phase.status);
  return {
    projectId,
    snapshotId: snapshot.id,
    sourceRevision: snapshot.contentHash || snapshot.createdAt,
    status: statuses.every((status) => status === "READY") ? "READY" : "WARMING",
    phases,
  };
}

/**
 * Coalesces simultaneous project-open requests in one server process. The
 * database/job admission checks remain the source of truth across processes.
 */
export function ensureProjectWarmup({ projectId, userId, snapshotId = null }) {
  const key = `${userId}:${projectId}:${snapshotId || "active"}`;
  const existing = inFlightWarmups.get(key);
  if (existing) return existing;

  const request = ensureProjectWarmupInternal({ projectId, userId, snapshotId });
  inFlightWarmups.set(key, request);
  request.finally(() => {
    if (inFlightWarmups.get(key) === request) inFlightWarmups.delete(key);
  }).catch((error) => {
    console.error("[ProjectWarmup] Failed to release in-flight request:", error);
  });
  return request;
}

