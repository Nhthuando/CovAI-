import prisma from "../../config/prisma.js";
import { ServiceError } from "../../utils/serviceError.js";
import { resolveProjectAccess } from "../projectAccess.service.js";
import { resolveOwnedProjectSnapshot } from "../projectScope.service.js";
import * as jobService from "../job.service.js";
import { getPublicRuleCatalog, normalizeSeverity } from "./rules.js";
import {
  computeSecurityScore,
  enrichFinding,
  parseJobResultJson,
  sortFindings,
} from "./scoring.service.js";
import {
  formatSecurityReportCsv,
  formatSecurityReportJson,
  formatSecurityReportMarkdown,
  sanitizeExportFilename,
} from "./export.service.js";

/**
 * Verified Prisma select fields against `model Vulnerability` in schema.prisma.
 */
export const VULNERABILITY_SELECT = Object.freeze({
  id: true,
  snapshotId: true,
  type: true,
  severity: true,
  file: true,
  line: true,
  description: true,
  createdAt: true,
});

/**
 * Verified Prisma select fields against `model Job` in schema.prisma.
 * Note: `model Job` does NOT have `updatedAt`; use `startedAt`/`finishedAt`/`createdAt`.
 */
export const JOB_SECURITY_SELECT = Object.freeze({
  id: true,
  status: true,
  progress: true,
  errorMessage: true,
  payloadJson: true,
  resultJson: true,
  startedAt: true,
  finishedAt: true,
  createdAt: true,
  computeTimeMs: true,
});

const parseJsonObject = (raw) => {
  if (!raw) return {};
  if (typeof raw === "object") return raw;
  if (typeof raw !== "string") return {};
  try {
    let parsed = JSON.parse(raw);
    if (typeof parsed === "string") {
      parsed = JSON.parse(parsed);
    }
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
};

export const startSecurityScan = async ({
  projectId,
  snapshotId = null,
  userId,
  includeAi = true,
  requestId = undefined,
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

  const normalizedRequestId =
    typeof requestId === "string" && requestId.trim()
      ? requestId.trim()
      : undefined;

  const job = await jobService.createSnapshotJob({
    projectId,
    snapshotId: snapshot.id,
    userId,
    type: "SECURITY_ANALYSIS",
    payloadJson: {
      snapshotId: snapshot.id,
      includeAi: includeAi !== false,
    },
    ...(normalizedRequestId ? { requestId: normalizedRequestId } : {}),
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

  let snapshot = null;
  try {
    const resolved = await resolveOwnedProjectSnapshot({
      projectId,
      snapshotId,
      userId,
    });
    snapshot = resolved.snapshot;
  } catch (error) {
    if (!snapshotId && error?.statusCode === 404) {
      return {
        projectId,
        snapshotId: null,
        hasSnapshot: false,
        latestJob: null,
        aiReview: null,
        summary: {
          total: 0,
          bySeverity: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 },
          byCategory: {},
          byOwasp: {},
          filesAffected: 0,
          filesScanned: null,
          totalEligibleFiles: null,
          filesTruncated: false,
          localCount: 0,
          aiCount: 0,
          score: 100,
          grade: "A",
          scannedAt: null,
        },
        findings: [],
      };
    }
    throw error;
  }

  const [rawFindings, latestJob] = await Promise.all([
    prisma.vulnerability.findMany({
      where: { snapshotId: snapshot.id },
      select: VULNERABILITY_SELECT,
      orderBy: [{ createdAt: "desc" }],
    }),
    prisma.job.findFirst({
      where: {
        projectId,
        snapshotId: snapshot.id,
        type: "SECURITY_ANALYSIS",
      },
      select: JOB_SECURITY_SELECT,
      orderBy: { createdAt: "desc" },
    }),
  ]);

  const resultMeta = parseJobResultJson(latestJob?.resultJson);
  const findingMetaMap =
    resultMeta?.findingMeta && typeof resultMeta.findingMeta === "object"
      ? resultMeta.findingMeta
      : {};

  const findings = sortFindings(
    (rawFindings || []).map((item) =>
      enrichFinding(
        {
          ...item,
          severity: normalizeSeverity(item.severity),
        },
        findingMetaMap,
      ),
    ),
  );

  const metrics = computeSecurityScore(findings);

  return {
    projectId,
    snapshotId: snapshot.id,
    hasSnapshot: true,
    latestJob: latestJob || null,
    aiReview: resultMeta?.aiReview || null,
    summary: {
      total: findings.length,
      bySeverity: metrics.bySeverity,
      byCategory: metrics.byCategory,
      byOwasp: metrics.byOwasp,
      filesAffected: metrics.filesAffected,
      filesScanned:
        typeof resultMeta?.filesScanned === "number" ? resultMeta.filesScanned : null,
      totalEligibleFiles:
        typeof resultMeta?.totalEligibleFiles === "number"
          ? resultMeta.totalEligibleFiles
          : null,
      filesTruncated: resultMeta?.filesTruncated === true,
      localCount:
        typeof resultMeta?.localCount === "number" ? resultMeta.localCount : null,
      aiCount: typeof resultMeta?.aiCount === "number" ? resultMeta.aiCount : null,
      score: metrics.score,
      grade: metrics.grade,
      scannedAt:
        latestJob?.finishedAt ||
        latestJob?.startedAt ||
        latestJob?.createdAt ||
        findings[0]?.createdAt ||
        null,
    },
    findings,
  };
};

export const listSecurityScanHistory = async ({
  projectId,
  snapshotId = null,
  userId,
  limit = 15,
}) => {
  if (!projectId || typeof projectId !== "string") {
    throw new ServiceError("projectId is required", 400);
  }
  if (!userId || typeof userId !== "string") {
    throw new ServiceError("userId is required", 400);
  }

  await resolveProjectAccess({ projectId, userId, capability: "project.read" });

  const safeLimit = Math.min(Math.max(Number(limit) || 15, 1), 50);
  const jobs = await prisma.job.findMany({
    where: {
      projectId,
      type: "SECURITY_ANALYSIS",
      ...(snapshotId ? { snapshotId } : {}),
    },
    select: {
      ...JOB_SECURITY_SELECT,
      snapshotId: true,
    },
    orderBy: { createdAt: "desc" },
    take: safeLimit,
  });

  return (jobs || []).map((job) => {
    const payload = parseJsonObject(job.payloadJson);
    const result = parseJobResultJson(job.resultJson);
    const durationMs =
      typeof job.computeTimeMs === "number"
        ? job.computeTimeMs
        : job.startedAt && job.finishedAt
          ? Math.max(0, new Date(job.finishedAt).getTime() - new Date(job.startedAt).getTime())
          : null;

    return {
      id: job.id,
      snapshotId: job.snapshotId || payload.snapshotId || null,
      status: job.status,
      progress: job.progress ?? 0,
      errorMessage: job.errorMessage || null,
      includeAi: payload.includeAi !== false,
      filesScanned: typeof result.filesScanned === "number" ? result.filesScanned : null,
      totalFindings: typeof result.totalFindings === "number" ? result.totalFindings : null,
      score: typeof result.score === "number" ? result.score : null,
      grade: typeof result.grade === "string" ? result.grade : null,
      aiReview: result.aiReview || null,
      durationMs,
      startedAt: job.startedAt || null,
      finishedAt: job.finishedAt || null,
      createdAt: job.createdAt,
    };
  });
};

export const exportSecurityScanReport = async ({
  projectId,
  snapshotId = null,
  userId,
  format = "json",
}) => {
  await resolveProjectAccess({ projectId, userId, capability: "project.export" });
  const normalizedFormat = String(format || "json").trim().toLowerCase();
  const report = await getSecurityScanReport({ projectId, snapshotId, userId });
  const baseName = `covai-security-${projectId}`;

  if (normalizedFormat === "json") {
    return {
      content: formatSecurityReportJson(report),
      contentType: "application/json; charset=utf-8",
      filename: sanitizeExportFilename(baseName, "json"),
    };
  }
  if (normalizedFormat === "csv") {
    return {
      content: formatSecurityReportCsv(report),
      contentType: "text/csv; charset=utf-8",
      filename: sanitizeExportFilename(baseName, "csv"),
    };
  }
  if (normalizedFormat === "markdown" || normalizedFormat === "md") {
    return {
      content: formatSecurityReportMarkdown(report),
      contentType: "text/markdown; charset=utf-8",
      filename: sanitizeExportFilename(baseName, "md"),
    };
  }

  throw new ServiceError("Unsupported export format. Use json, csv, or markdown.", 400);
};

export const cancelSecurityScanJob = async ({ projectId, jobId, userId }) => {
  if (!projectId || !jobId || !userId) {
    throw new ServiceError("projectId, jobId, and userId are required", 400);
  }
  await resolveProjectAccess({ projectId, userId, capability: "tests.run" });

  const job = await prisma.job.findFirst({
    where: { id: jobId, projectId, type: "SECURITY_ANALYSIS" },
    select: { id: true, status: true },
  });
  if (!job) {
    throw new ServiceError("Security scan job not found", 404);
  }

  return jobService.cancelJob(job.id);
};

export const getSecurityRuleCatalog = async ({ projectId, userId }) => {
  if (!projectId || !userId) {
    throw new ServiceError("projectId and userId are required", 400);
  }
  await resolveProjectAccess({ projectId, userId, capability: "project.read" });
  return getPublicRuleCatalog();
};
