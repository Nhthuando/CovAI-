import * as securityScanService from "../services/securityScan.service.js";
import { addJobToQueue } from "../services/queue.service.js";
import { analysisJobResponse } from "../services/analysisResponse.service.js";
import { ServiceError } from "../utils/serviceError.js";

const resolveProjectId = (req) => req.params?.projectId || req.params?.id;

const handleError = (res, error, logLabel, fallbackMessage) => {
  if (error instanceof ServiceError) {
    return res.status(error.statusCode).json({
      success: false,
      code: error.code || "SECURITY_SCAN_ERROR",
      message: error.message,
    });
  }
  console.error(`[SecurityScan] ${logLabel}:`, error);
  return res.status(500).json({
    success: false,
    message: fallbackMessage,
  });
};

/**
 * POST /api/projects/:projectId/security-scan (and /run)
 */
export const runSecurityScan = async (req, res) => {
  try {
    const includeAi = req.body?.includeAi !== false;
    const requestId =
      typeof req.body?.requestId === "string" && req.body.requestId.trim()
        ? req.body.requestId.trim()
        : undefined;
    const { job: queuedJob, snapshotId, reused } =
      await securityScanService.startSecurityScan({
        projectId: resolveProjectId(req),
        snapshotId: req.body?.snapshotId || null,
        userId: req.user.id,
        includeAi,
        requestId,
      });

    const { reused: _reused, existing: _existing, ...job } = queuedJob;
    const safeJob = analysisJobResponse(job);

    if (!reused) {
      addJobToQueue("SECURITY_ANALYSIS", job.id).catch((queueError) => {
        console.error("[SecurityScan] Failed to queue SECURITY_ANALYSIS job:", queueError);
      });
    }

    return res.status(reused ? 200 : 202).json({
      success: true,
      reused,
      snapshotId,
      job: safeJob,
      data: {
        job: safeJob,
        snapshotId,
        reused,
      },
    });
  } catch (error) {
    return handleError(res, error, "Trigger error", "Failed to start security scan");
  }
};

/**
 * GET /api/projects/:projectId/security-scan
 */
export const fetchSecurityReport = async (req, res) => {
  try {
    const report = await securityScanService.getSecurityScanReport({
      projectId: resolveProjectId(req),
      snapshotId:
        typeof req.query?.snapshotId === "string" && req.query.snapshotId.trim()
          ? req.query.snapshotId.trim()
          : null,
      userId: req.user.id,
    });

    return res.json({
      success: true,
      data: report,
    });
  } catch (error) {
    return handleError(res, error, "Fetch report error", "Failed to load security scan report");
  }
};

/**
 * GET /api/projects/:projectId/security-scan/history
 */
export const fetchSecurityHistory = async (req, res) => {
  try {
    const history = await securityScanService.listSecurityScanHistory({
      projectId: resolveProjectId(req),
      snapshotId:
        typeof req.query?.snapshotId === "string" && req.query.snapshotId.trim()
          ? req.query.snapshotId.trim()
          : null,
      userId: req.user.id,
      limit: req.query?.limit,
    });

    return res.json({
      success: true,
      data: history,
    });
  } catch (error) {
    return handleError(res, error, "Fetch history error", "Failed to load security scan history");
  }
};

/**
 * GET /api/projects/:projectId/security-scan/rules
 */
export const fetchSecurityRules = async (req, res) => {
  try {
    const rules = await securityScanService.getSecurityRuleCatalog({
      projectId: resolveProjectId(req),
      userId: req.user.id,
    });

    return res.json({
      success: true,
      data: rules,
    });
  } catch (error) {
    return handleError(res, error, "Fetch rules error", "Failed to load security rule catalog");
  }
};

/**
 * GET /api/projects/:projectId/security-scan/export?format=json|csv|markdown
 */
export const exportSecurityReport = async (req, res) => {
  try {
    const result = await securityScanService.exportSecurityScanReport({
      projectId: resolveProjectId(req),
      snapshotId:
        typeof req.query?.snapshotId === "string" && req.query.snapshotId.trim()
          ? req.query.snapshotId.trim()
          : null,
      userId: req.user.id,
      format: req.query?.format || "json",
    });

    res.setHeader("Content-Type", result.contentType);
    res.setHeader("Content-Disposition", `attachment; filename="${result.filename}"`);
    return res.status(200).send(result.content);
  } catch (error) {
    return handleError(res, error, "Export error", "Failed to export security scan report");
  }
};

/**
 * POST /api/projects/:projectId/security-scan/jobs/:jobId/cancel
 */
export const cancelSecurityScan = async (req, res) => {
  try {
    const canceledJob = await securityScanService.cancelSecurityScanJob({
      projectId: resolveProjectId(req),
      jobId: req.params.jobId,
      userId: req.user.id,
    });

    return res.json({
      success: true,
      data: canceledJob,
    });
  } catch (error) {
    return handleError(res, error, "Cancel scan error", "Failed to cancel security scan");
  }
};
