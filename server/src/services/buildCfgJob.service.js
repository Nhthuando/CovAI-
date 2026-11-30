import { buildCfgForSnapshot } from "./buildCfg.service.js";
import { currentProjectOperation, deferPreparedCommit } from './projectOperationWorkspace.service.js';
import {
  markJobRunning,
  markJobSuccess,
  markJobFailed,
  createPerformanceAnalysisJob,
  updateJobProgress,
} from "./job.service.js";
import { registerJobAbortController, unregisterJobAbortController, isJobCanceled } from "./jobCancellation.service.js";

export async function processBuildCfgJob(job) {
  // If job is just an ID (string), we treat it as an object for compatibility
  const jobObj = typeof job === "string" ? { id: job } : job;

  if (!jobObj || !jobObj.id) {
    console.error("Invalid job object passed to processBuildCfgJob:", job);
    return;
  }

  const jobId = jobObj.id;

  // Debug log to inspect the object received
  console.log("Processing job:", JSON.stringify(jobObj, null, 2));

  // If snapshotId is missing, try to parse it from payloadJson if it exists
  let snapshotId = jobObj.snapshotId;
  if (!snapshotId && jobObj.payloadJson) {
    try {
      const payload =
        typeof jobObj.payloadJson === "string"
          ? JSON.parse(jobObj.payloadJson)
          : jobObj.payloadJson;
      snapshotId = payload.snapshotId;
    } catch (e) {
      console.error("Failed to parse payloadJson for job", jobId, e);
    }
  }

  // Fallback: If still missing, attempt to fetch fresh from DB
  if (!snapshotId) {
    const jobFromDb = await import("./job.service.js")
      .then((s) => s.getJobById?.(jobId))
      .catch(() => null);
    if (jobFromDb?.snapshotId) {
      snapshotId = jobFromDb.snapshotId;
    } else if (jobFromDb?.payloadJson) {
      const payload =
        typeof jobFromDb.payloadJson === "string"
          ? JSON.parse(jobFromDb.payloadJson)
          : jobFromDb.payloadJson;
      snapshotId = payload.snapshotId;
    }
  }

  if (!snapshotId) {
    throw new Error(`Missing snapshotId for job ${jobId}`);
  }

  const abortController = new AbortController();
  registerJobAbortController(jobId, abortController);

  try {
    try {
      await markJobRunning(jobId);
    } catch (error) {
      if (
          error.message === "Job not found" ||
          error.message === "Only queued jobs can start" ||
          error.message === "Cannot start a canceled job" ||
          error.message === "Cannot start a paused job"
      ) {
          console.log(`[BuildCfgJob ${jobId}] Skipped because Job does not exist or cannot start.`);
          return;
      }
      throw error;
    }

    await updateJobProgress(jobId, 5);
    let progressWrites = Promise.resolve();
    const result = await buildCfgForSnapshot(snapshotId, {
      shouldStop: () => isJobCanceled(jobId, abortController.signal),
      onProgress: (progress) => {
        progressWrites = progressWrites
          .then(() => updateJobProgress(jobId, 5 + (progress * 0.93)))
          .catch((error) => {
            console.warn(`[BuildCfgJob ${jobId}] Could not persist progress:`, error?.message || error);
          });
      },
    });
    if (isJobCanceled(jobId, abortController.signal)) return;
    await progressWrites;
    await updateJobProgress(jobId, 98);
    await markJobSuccess(jobId, result);

    const startPerformance = async () => {
      const performanceJob = await createPerformanceAnalysisJob({
        projectId: jobObj.projectId,
        snapshotId,
        userId: jobObj.userId,
      });
      const { addJobToQueue } = await import("./queue.service.js");
      await addJobToQueue("PERFORMANCE_ANALYSIS", performanceJob.id);
      console.log(`[BuildCfgJob ${jobId}] Queued PERFORMANCE_ANALYSIS job ${performanceJob.id}.`);
    };
    if (currentProjectOperation()?.preparedPublications) deferPreparedCommit(startPerformance);
    else await startPerformance();
  } catch (error) {
    console.error(`Error processing job ${jobId}:`, error);
    // Only mark failed if we know it's a valid job
    if (isJobCanceled(jobId, abortController.signal)) return;
    await markJobFailed(jobId, error).catch((e) =>
      console.error("Failed to mark job as failed:", e),
    );
  } finally {
    unregisterJobAbortController(jobId);
  }
}
