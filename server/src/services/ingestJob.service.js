import fs from "fs";
import path from "path";
import prisma from "../config/prisma.js";
import { extractZipSnapshot } from "./zipExtraction.service.js";
import { getBucket } from "../config/firebase.js";
import { PassThrough } from "stream";
import {
  markJobRunning,
  updateJobProgress,
  markJobSuccess,
  markJobFailed,
  getJobById,
  createAnalysisJob,
  createUnitScanJob,
  createIntegrationScanJob,
  createSystemDiscoveryJob,
} from "./job.service.js";
import { ServiceError } from "../utils/serviceError.js";
import { resolveProjectRoot } from "../utils/projectRootResolver.js";
import { toPortableSnapshotPath } from "../utils/snapshotWorkspace.js";
import { detectLanguageFromDirectory } from "../utils/languageDetector.js";
import { detectJest } from "../utils/jestDetector.js";
import { registerJobAbortController, unregisterJobAbortController, isJobCanceled } from "./jobCancellation.service.js";

const assertStringField = (value, fieldName) => {
  if (!value || typeof value !== "string" || value.trim().length === 0) {
    throw new ServiceError(`${fieldName} is required`, 400);
  }
};

const enqueuePostIngestJobs = async ({ projectId, snapshotId, userId }) => {
  const { addJobToQueue } = await import("./queue.service.js");
  // Keep ingest responsive: all static discovery runs after the snapshot is ready
  // and is independently retryable through the existing Job Queue.
  const postIngestJobs = [
    {
      label: "project structure analysis",
      type: "ANALYSIS",
      create: () => createAnalysisJob({ projectId, snapshotId, userId }),
      queuePayload: undefined,
    },
    {
      label: "unit function discovery",
      type: "PARSE_COVERAGE",
      create: () => createUnitScanJob({ projectId, snapshotId, userId }),
      queuePayload: { projectId, snapshotId },
    },
    {
      label: "API endpoint discovery",
      type: "PARSE_COVERAGE",
      create: () => createIntegrationScanJob({ projectId, snapshotId, userId }),
      queuePayload: { projectId, snapshotId },
    },
    {
      label: "System screen discovery",
      type: "PARSE_COVERAGE",
      create: () => createSystemDiscoveryJob({ projectId, snapshotId, userId }),
      queuePayload: { projectId, snapshotId },
    },
  ];

  for (const task of postIngestJobs) {
    try {
      const job = await task.create();
      if (!job?.reused) {
        await addJobToQueue(task.type, job.id, task.queuePayload);
      }
    } catch (error) {
      // Discovery is best-effort and must not turn a successful ingest into a
      // failed ingest. The dashboard can surface the failed job and retry it.
      console.error(`[Ingest] Could not enqueue automatic ${task.label}:`, error);
    }
  }
};

export const processIngestJob = async (jobId) => {
  assertStringField(jobId, "jobId");
  const abortController = new AbortController();
  registerJobAbortController(jobId, abortController);

  try {
    if (isJobCanceled(jobId, abortController.signal)) {
      unregisterJobAbortController(jobId);
      return;
    }
    await markJobRunning(jobId);
  } catch (error) {
    if (
      error.message === "Job not found" ||
      error.message === "Only queued jobs can start" ||
      error.message === "Cannot start a canceled job"
    ) {
      console.log(
        `[Job ${jobId}] Skipped because Job does not exist or cannot start.`,
      );
      unregisterJobAbortController(jobId);
      return;
    }
    console.error(
      `[Job ${jobId}] Error transitioning job to RUNNING:`,
      error,
    );
    unregisterJobAbortController(jobId);
    return;
  }

  let job;
  try {
    job = await getJobById(jobId);
  } catch (error) {
    console.error(`[Job ${jobId}] Error retrieving Job:`, error);
    unregisterJobAbortController(jobId);
    return;
  }

  if (isJobCanceled(jobId, abortController.signal)) {
    unregisterJobAbortController(jobId);
    return;
  }

  let parsedPayload = null;
  if (job.payloadJson) {
    try {
      parsedPayload = JSON.parse(job.payloadJson);
    } catch {
      parsedPayload = null;
    }
  }

  if (parsedPayload?.source === "GITHUB") {
    try {
      const { processGitHubIngestJob } = await import("./githubImport.service.js");
      await processGitHubIngestJob({
        job,
        signal: abortController.signal,
        onPostIngest: enqueuePostIngestJobs,
      });
    } catch (error) {
      if (!isJobCanceled(jobId, abortController.signal)) {
        console.error(`[Job ${jobId}] GitHub ingest pipeline error:`, error);
        try {
          await markJobFailed(jobId, error);
        } catch (markError) {
          console.error(`[Job ${jobId}] Unable to mark FAILED:`, markError);
        }
      }
    } finally {
      unregisterJobAbortController(jobId);
    }
    return;
  }

  if (!job.snapshot) {
    console.error(
      `[Job ${jobId}] Data error: Associated Snapshot not found.`,
    );
    await markJobFailed(jobId, new ServiceError("Snapshot not found", 400));
    unregisterJobAbortController(jobId);
    return;
  }

  if (!job.snapshot.storagePath) {
    console.error(`[Job ${jobId}] Data error: Snapshot has no storagePath.`);
    await markJobFailed(
      jobId,
      new ServiceError("Snapshot storagePath is missing", 400),
    );
    unregisterJobAbortController(jobId);
    return;
  }

  try {
    if (isJobCanceled(jobId, abortController.signal)) {
      unregisterJobAbortController(jobId);
      return;
    }
    await updateJobProgress(jobId, 10);

    const sourcePath = await extractZipSnapshot(
      job.snapshotId,
      job.snapshot.storagePath,
    );

    if (isJobCanceled(jobId, abortController.signal)) return;

    if (!sourcePath || typeof sourcePath !== "string") {
      throw new Error("Extracted source path is invalid");
    }

    const resolvedRootDir = resolveProjectRoot(sourcePath);
    const packageJsonPath = path.join(resolvedRootDir, "package.json");
    console.log(
      `[Job ${jobId}] Ingest extracted sourcePath=${sourcePath}, resolvedRootDir=${resolvedRootDir}, packageJsonExists=${fs.existsSync(packageJsonPath)}`,
    );

    if (!fs.existsSync(packageJsonPath)) {
      console.warn(
        `[Job ${jobId}] No package.json found under extracted snapshot. rootDir remains=${resolvedRootDir}`,
      );
    }

    const langCheck = detectLanguageFromDirectory(resolvedRootDir);
    if (!langCheck.isSupported) {
      console.error(
        `[Job ${jobId}] Unsupported project: ${langCheck.reason}`,
      );
      throw new ServiceError(langCheck.reason, 400);
    }

    await updateJobProgress(jobId, 50);

    await prisma.projectSnapshot.update({
      where: { id: job.snapshotId },
      data: { rootDir: toPortableSnapshotPath(resolvedRootDir) },
    });

    const detection = detectJest(resolvedRootDir);
    await prisma.projectSnapshot.update({
      where: { id: job.snapshotId },
      data: {
        hasJest: detection.hasJest,
        jestConfigPath: detection.configPath,
        testingFrameworksJson: detection.testingFrameworks
          ? JSON.stringify(detection.testingFrameworks)
          : null,
        jestCommand: detection.jestCommand,
      },
    });
    await prisma.project.update({
      where: { id: job.projectId },
      data: {
        activeSnapshotId: job.snapshotId,
        hasJest: detection.hasJest,
        jestConfigPath: detection.configPath,
        jestCommand: detection.jestCommand,
      },
    });

    await prisma.project.updateMany({
      where: { id: job.projectId, activeSnapshotId: null },
      data: { activeSnapshotId: job.snapshotId },
    }).catch(() => {});

    try {
      const { ensureProjectCasBaseline } = await import("./snapshotCas.service.js");
      await ensureProjectCasBaseline({
        projectId: job.projectId,
        snapshotId: job.snapshotId,
        userId: job.userId || null,
        rootDir: resolvedRootDir,
      });
    } catch (casErr) {
      console.warn(`[Job ${jobId}] CAS baseline warning:`, casErr?.message || casErr);
    }

    await updateJobProgress(jobId, 90);

    if (isJobCanceled(jobId, abortController.signal)) return;
    await markJobSuccess(jobId, { rootDir: resolvedRootDir });
    await enqueuePostIngestJobs({ projectId: job.projectId, snapshotId: job.snapshotId, userId: job.userId });

    console.log(
      `[Job ${jobId}] Ingest pipeline completed: ${resolvedRootDir}`,
    );
  } catch (error) {
    if (isJobCanceled(jobId, abortController.signal)) return;
    console.error(`[Job ${jobId}] Ingest pipeline error:`, error);
    try {
      await markJobFailed(jobId, error);
    } catch (markError) {
      console.error(`[Job ${jobId}] Unable to mark FAILED:`, markError);
    }
  } finally {
    unregisterJobAbortController(jobId);
  }
};

export const processUploadAndIngestJob = async (
  jobId,
  fileBufferOrPath,
  mimeType,
  storagePath,
  options = {},
) => {
  assertStringField(jobId, "jobId");
  const abortController = new AbortController();
  registerJobAbortController(jobId, abortController);

  try {
    if (isJobCanceled(jobId, abortController.signal)) {
      unregisterJobAbortController(jobId);
      return;
    }
    await markJobRunning(jobId);
  } catch (error) {
    console.error(
      `[Job ${jobId}] Error transitioning job to RUNNING:`,
      error,
    );
    unregisterJobAbortController(jobId);
    return;
  }

  let job;
  let fileBuffer;
  const tempFilePath = options.tempFile ? fileBufferOrPath : null;
  try {
    job = await getJobById(jobId);
  } catch (error) {
    console.error(`[Job ${jobId}] Error retrieving Job:`, error);
    unregisterJobAbortController(jobId);
    return;
  }

  try {
    fileBuffer = options.tempFile
      ? await fs.promises.readFile(tempFilePath)
      : fileBufferOrPath;
    if (isJobCanceled(jobId, abortController.signal)) return;
    // Upload to Firebase with progress tracking (0% -> 50%)
    const bucket = getBucket();
    const file = bucket.file(storagePath);
    const totalBytes = fileBuffer.length;
    let lastReportedProgress = 0;
    const uploadOnce = () =>
      new Promise((resolve, reject) => {
        const blobStream = file.createWriteStream({
          metadata: { contentType: mimeType },
          resumable: false,
        });
        const passThrough = new PassThrough();
        let uploadedBytes = 0;
        passThrough.on("data", (chunk) => {
          uploadedBytes += chunk.length;
          const progress = Math.floor((uploadedBytes / totalBytes) * 50);
          if (progress >= lastReportedProgress + 5) {
            lastReportedProgress = progress;
            updateJobProgress(jobId, progress).catch(() => {});
          }
        });
        blobStream.on("error", reject);
        blobStream.on("finish", resolve);
        passThrough.pipe(blobStream);
        passThrough.end(fileBuffer);
      });

    const uploadPromise = (async () => {
      // A dropped connection must not cost the user the whole import.
      for (let attempt = 1; ; attempt++) {
        try {
          await uploadOnce();
          break;
        } catch (error) {
          const dropped =
            /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|socket hang up|network/i.test(
              `${error?.code || ""} ${error?.message || ""}`,
            );
          if (!dropped || attempt === 3 || isJobCanceled(jobId, abortController.signal)) throw error;
          console.warn(
            `[Job ${jobId}] Upload attempt ${attempt} lost its connection (${error.code || error.message}). Trying again.`,
          );
          await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
        }
      }
      updateJobProgress(jobId, 50).catch(() => {});
    })();

    // Extract Zip directly from buffer (50% -> 90%)
    const extractPromise = extractZipSnapshot(
      job.snapshotId,
      storagePath,
      fileBuffer,
    ).then((path) => {
      updateJobProgress(jobId, 90).catch(() => {});
      return path;
    });

    const [_, sourcePath] = await Promise.all([uploadPromise, extractPromise]);

    if (isJobCanceled(jobId, abortController.signal)) return;

    if (!sourcePath || typeof sourcePath !== "string") {
      throw new Error("Extracted source path is invalid");
    }

    const resolvedRootDir = resolveProjectRoot(sourcePath);
    const packageJsonPath = path.join(resolvedRootDir, "package.json");
    console.log(
      `[Job ${jobId}] Upload+ingest extracted sourcePath=${sourcePath}, resolvedRootDir=${resolvedRootDir}, packageJsonExists=${fs.existsSync(packageJsonPath)}`,
    );

    const langCheck = detectLanguageFromDirectory(resolvedRootDir);
    if (!langCheck.isSupported) {
      console.error(
        `[Job ${jobId}] Unsupported project: ${langCheck.reason}`,
      );
      throw new ServiceError(langCheck.reason, 400);
    }

    await prisma.projectSnapshot.update({
      where: { id: job.snapshotId },
      data: { rootDir: toPortableSnapshotPath(resolvedRootDir) },
    });

    const detection = detectJest(resolvedRootDir);
    await prisma.projectSnapshot.update({
      where: { id: job.snapshotId },
      data: {
        hasJest: detection.hasJest,
        jestConfigPath: detection.configPath,
        testingFrameworksJson: detection.testingFrameworks
          ? JSON.stringify(detection.testingFrameworks)
          : null,
        jestCommand: detection.jestCommand,
      },
    });
    await prisma.project.update({
      where: { id: job.projectId },
      data: {
        activeSnapshotId: job.snapshotId,
        hasJest: detection.hasJest,
        jestConfigPath: detection.configPath,
        jestCommand: detection.jestCommand,
      },
    });

    await prisma.project.updateMany({
      where: { id: job.projectId, activeSnapshotId: null },
      data: { activeSnapshotId: job.snapshotId },
    }).catch(() => {});

    try {
      const { ensureProjectCasBaseline } = await import("./snapshotCas.service.js");
      await ensureProjectCasBaseline({
        projectId: job.projectId,
        snapshotId: job.snapshotId,
        userId: job.userId || null,
        rootDir: resolvedRootDir,
      });
    } catch (casErr) {
      console.warn(`[Job ${jobId}] CAS baseline warning:`, casErr?.message || casErr);
    }

    if (isJobCanceled(jobId, abortController.signal)) return;
    await updateJobProgress(jobId, 95);
    await markJobSuccess(jobId, { rootDir: resolvedRootDir });
    await enqueuePostIngestJobs({ projectId: job.projectId, snapshotId: job.snapshotId, userId: job.userId });

    console.log(
      `[Job ${jobId}] Upload & ingest pipeline completed: ${resolvedRootDir}`,
    );
  } catch (error) {
    if (isJobCanceled(jobId, abortController.signal)) return;
    console.error(`[Job ${jobId}] Upload & ingest pipeline error:`, error);
    try {
      await markJobFailed(jobId, error);
    } catch (markError) {
      console.error(`[Job ${jobId}] Unable to mark FAILED:`, markError);
    }
  } finally {
    unregisterJobAbortController(jobId);
    if (tempFilePath) {
      const current = await prisma.job.findUnique({ where: { id: jobId }, select: { status: true } }).catch((error) => {
        console.error(`[Job ${jobId}] Could not read status for temp archive cleanup:`, error);
        return null;
      });
      if (current?.status !== "PAUSED") {
        await fs.promises.rm(tempFilePath, { force: true }).catch((error) => {
          console.error(`[Job ${jobId}] Temp archive cleanup failed:`, error);
        });
      }
    }
  }
};
