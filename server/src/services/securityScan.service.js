import prisma from "../config/prisma.js";
import { ServiceError } from "../utils/serviceError.js";
import { resolveProjectAccess } from "./projectAccess.service.js";
import { resolveOwnedProjectSnapshot } from "./projectScope.service.js";
import { createSnapshotJob } from "./job.service.js";

const SEVERITY_ORDER = {
  CRITICAL: 0,
  HIGH: 1,
  MEDIUM: 2,
  LOW: 3,
};

const normalizeSeverity = (value) => {
  const upper = String(value || "MEDIUM").toUpperCase();
  return Object.prototype.hasOwnProperty.call(SEVERITY_ORDER, upper)
    ? upper
    : "MEDIUM";
};

export const startSecurityScan = async ({
  projectId,
  snapshotId = null,
  userId,
  includeAi = true,
  requestId = null,
}) => {
  if (!projectId || typeof projectId !== "string") {
    throw new ServiceError("projectId is required", 400);
  }
  if (!userId || typeof userId !== "string") {
    throw new ServiceError("userId is required", 400);
  }

  await resolveProjectAccess({ projectId, userId, capability: "tests.run" });
  const { snapshot } = await resolveOwnedProjectSnapshot({
    projectId,
    snapshotId,
    userId,
  });

  const job = await createSnapshotJob({
    projectId,
    snapshotId: snapshot.id,
    userId,
    type: "SECURITY_ANALYSIS",
    payloadJson: JSON.stringify({
      snapshotId: snapshot.id,
      includeAi: includeAi !== false,
    }),
    requestId,
  });

  return {
    job,
    snapshotId: snapshot.id,
    reused: job?.reused === true,
  };
};

export const getSecurityScanReport = async ({
  projectId,
  snapshotId = null,
  userId,
}) => {
  if (!projectId || typeof projectId !== "string") {
    throw new ServiceError("projectId is required", 400);
  }
  if (!userId || typeof userId !== "string") {
    throw new ServiceError("userId is required", 400);
  }

  await resolveProjectAccess({ projectId, userId, capability: "project.read" });
  const { snapshot } = await resolveOwnedProjectSnapshot({
    projectId,
    snapshotId,
    userId,
  });

  const [rawFindings, latestJob] = await Promise.all([
    prisma.vulnerability.findMany({
      where: { snapshotId: snapshot.id },
      select: {
        id: true,
        snapshotId: true,
        type: true,
        severity: true,
        file: true,
        line: true,
        description: true,
        createdAt: true,
      },
      orderBy: [{ createdAt: "desc" }],
    }),
    prisma.job.findFirst({
      where: {
        projectId,
        snapshotId: snapshot.id,
        type: "SECURITY_ANALYSIS",
      },
      select: {
        id: true,
        status: true,
        progress: true,
        errorMessage: true,
        payloadJson: true,
        createdAt: true,
        updatedAt: true,
      },
      orderBy: { createdAt: "desc" },
    }),
  ]);

  const findings = [...rawFindings]
    .map((item) => ({
      ...item,
      severity: normalizeSeverity(item.severity),
    }))
    .sort((a, b) => {
      const sevDiff = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
      if (sevDiff !== 0) return sevDiff;
      const fileDiff = String(a.file || "").localeCompare(String(b.file || ""));
      if (fileDiff !== 0) return fileDiff;
      return (a.line || 0) - (b.line || 0);
    });

  const bySeverity = {
    CRITICAL: 0,
    HIGH: 0,
    MEDIUM: 0,
    LOW: 0,
  };
  const affectedFiles = new Set();

  for (const item of findings) {
    bySeverity[item.severity] = (bySeverity[item.severity] || 0) + 1;
    if (item.file) {
      affectedFiles.add(item.file);
    }
  }

  return {
    projectId,
    snapshotId: snapshot.id,
    latestJob: latestJob || null,
    summary: {
      total: findings.length,
      bySeverity,
      filesAffected: affectedFiles.size,
      scannedAt: latestJob?.updatedAt || findings[0]?.createdAt || null,
    },
    findings,
  };
};
