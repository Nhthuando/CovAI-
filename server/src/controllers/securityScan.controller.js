import {
  startSecurityScan,
  getSecurityScanReport,
} from "../services/securityScan.service.js";
import { addJobToQueue } from "../services/queue.service.js";
import { analysisJobResponse } from "../services/analysisResponse.service.js";
import { ServiceError } from "../utils/serviceError.js";

/**
 * POST /api/projects/:id/security-scan
 * Triggers a security scan (static + optional AI) job for the active or requested snapshot.
 */
export const runSecurityScan = async (req, res) => {
  try {
    const includeAi = req.body?.includeAi !== false;
    const { job: queuedJob, snapshotId, reused } = await startSecurityScan({
      projectId: req.params.id,
      snapshotId: req.body?.snapshotId || null,
      userId: req.user.id,
      includeAi,
      requestId: req.body?.requestId || null,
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
    if (error instanceof ServiceError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("[SecurityScan] Trigger error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to start security scan",
    });
  }
};

/**
 * GET /api/projects/:id/security-scan
 * Returns persisted vulnerabilities and latest scan job status for the snapshot.
 */
export const fetchSecurityReport = async (req, res) => {
  try {
    const report = await getSecurityScanReport({
      projectId: req.params.id,
      snapshotId:
        typeof req.query?.snapshotId === "string" ? req.query.snapshotId : null,
      userId: req.user.id,
    });

    return res.json({
      success: true,
      data: report,
    });
  } catch (error) {
    if (error instanceof ServiceError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error("[SecurityScan] Fetch report error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to load security scan report",
    });
  }
};
