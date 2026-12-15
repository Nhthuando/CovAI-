import { createHash } from "crypto";
import path from "path";
import { randomUUID } from "crypto";
import { getBucket } from "../config/firebase.js";
import prisma from "../config/prisma.js";
import { resolveProjectAccess, resolveJobAccess, withProjectGuard } from "../services/projectAccess.service.js";
import { registerProjectStream } from "../services/projectStreamRegistry.service.js";
import { scanArchiveBomb } from "../middlewares/upload.middleware.js";
import { addJobToQueue, ensureQueuedJobDelivery } from "../services/queue.service.js";
import { createSnapshotIngestJob, cleanupAllStaleJobs, cancelJob, pauseJob, resumeJob } from "../services/job.service.js";
import { ServiceError } from "../utils/serviceError.js";

const DEFAULT_JOB_ESTIMATES_MS = Object.freeze({
  INGEST: 45_000,
  ANALYSIS: 90_000,
  BUILD_CFG: 120_000,
  PERFORMANCE_ANALYSIS: 60_000,
  RUN_TESTS: 180_000,
  RUN_VITEST_TESTS: 180_000,
  SUPERTEST_COVERAGE: 150_000,
  PLAYWRIGHT_API_COVERAGE: 180_000,
  AI_TESTS: 120_000,
  UNIT_TEST_SUGGEST: 90_000,
  UNIT_TEST_APPLY: 120_000,
  SYSTEM_TEST_ANALYSIS: 180_000,
  SYSTEM_TEST_ASSESSMENT: 240_000,
  SYSTEM_TEST_IMPROVEMENT: 300_000,
  AI_EVALUATION: 240_000,
  PARSE_COVERAGE: 20_000,
});

const payloadFor = (job) => {
  if (!job?.payloadJson) {
    if (
      job?._mode !== undefined ||
      job?._resultStatus !== undefined ||
      job?._fastGeneration !== undefined ||
      job?._systemGenerationDraft !== undefined
    ) {
      return {
        ...(job._mode ? { mode: job._mode } : {}),
        ...(job._resultStatus ? { resultStatus: job._resultStatus } : {}),
        ...(job._fastGeneration ? { fastGeneration: true } : {}),
        ...(job._systemGenerationDraft ? { systemGenerationDraft: true } : {}),
      };
    }
    return {};
  }
  try {
    return typeof job.payloadJson === "string"
      ? JSON.parse(job.payloadJson)
      : job.payloadJson;
  } catch (error) {
    console.warn(`[job.controller] Could not parse job payload for ${job?.id}:`, error?.message || error);
    return {};
  }
};

const attachJobMode = (rows = []) =>
  rows.map(({ payloadJson, _mode, _resultStatus, _fastGeneration, _systemGenerationDraft, ...rest }) => {
    let mode = _mode ? String(_mode) : null;
    let resultStatus = _resultStatus ? String(_resultStatus).toUpperCase() : null;
    let resultSummary = null;
    if (payloadJson) {
      try {
        const parsed =
          typeof payloadJson === "string"
            ? JSON.parse(payloadJson)
            : payloadJson;
        if (parsed?.mode) mode = String(parsed.mode);
        if (parsed?.resultStatus) resultStatus = String(parsed.resultStatus).toUpperCase();
        if (parsed?.resultSummary && typeof parsed.resultSummary === "object") {
          resultSummary = parsed.resultSummary;
        }
      } catch (error) {
        console.warn(`[job.controller] Could not parse job payload for ${rest.id}:`, error?.message || error);
      }
    }
    const decorated = {
      ...rest,
      ...(mode ? { mode } : {}),
      ...(resultStatus ? { resultStatus } : {}),
      ...(resultSummary ? { resultSummary } : {}),
    };
    // JobStatus intentionally remains SUCCESS in Prisma because the shared job
    // state enum is used by all runners. Expose Unit Test partial completion as
    // a read-model status so the queue does not present 30/36 files as complete.
    if (rest.type === "UNIT_TEST_SUGGEST" && resultStatus === "PARTIAL") {
      decorated.status = "PARTIAL";
    }
    return decorated;
  });

const toMs = (value) => {
  const result = value ? new Date(value).getTime() : 0;
  return Number.isFinite(result) ? result : 0;
};

const estimateKeyFor = (job) => {
  if (job?.type !== "AI_TESTS") return job?.type;
  const payload = payloadFor(job);
  if (payload.systemGenerationDraft === true || ["PLAYWRIGHT_E2E", "PLAYWRIGHT", "CYPRESS"].includes(String(payload.mode || "").toUpperCase())) {
    return "AI_TESTS:SYSTEM";
  }
  if (String(payload.mode || "").toUpperCase().startsWith("INTEGRATION")) {
    return "AI_TESTS:INTEGRATION";
  }
  return "AI_TESTS:OTHER";
};

const decorateJobsWithEta = (jobs = []) => {
  const rows = Array.isArray(jobs) ? jobs.map((job) => ({ ...job })) : [];
  const terminal = rows.filter((job) => ["SUCCESS", "FAILED"].includes(job.status) && Number(job.computeTimeMs) > 0);
  const durationByType = new Map();
  for (const job of terminal) {
    const list = durationByType.get(estimateKeyFor(job)) || [];
    list.push(Number(job.computeTimeMs));
    durationByType.set(estimateKeyFor(job), list);
  }
  const estimateFor = (job) => {
    const estimateKey = estimateKeyFor(job);
    if (
      ["AI_TESTS:SYSTEM", "AI_TESTS:INTEGRATION"].includes(estimateKey) &&
      payloadFor(job).fastGeneration === true
    ) {
      return 120_000;
    }
    const samples = durationByType.get(estimateKey) || [];
    if (samples.length > 0) return Math.round(samples.reduce((sum, item) => sum + item, 0) / samples.length);
    return estimateKey === "AI_TESTS:SYSTEM"
      ? 120_000
      : estimateKey === "AI_TESTS:INTEGRATION"
        ? 120_000
        : DEFAULT_JOB_ESTIMATES_MS[job.type] || 60_000;
  };
  const active = rows
    .filter((job) => ["QUEUED", "RUNNING"].includes(job.status))
    .sort((a, b) => toMs(a.createdAt) - toMs(b.createdAt));
  const now = Date.now();
  let waitMs = 0;
  let queuedPosition = 0;
  for (const [index, job] of active.entries()) {
    const estimatedDurationMs = estimateFor(job);
    const progress = Math.max(0, Math.min(100, Number(job.progress || 0)));
    const remainingMs = job.status === "RUNNING"
      ? Math.max(0, Math.round(estimatedDurationMs * (1 - progress / 100)))
      : estimatedDurationMs;
    const startAt = job.status === "RUNNING" ? now : now + waitMs;
    job.queuePosition = index + 1;
    job.estimatedDurationMs = estimatedDurationMs;
    job.estimatedRemainingMs = remainingMs;
    job.estimatedFinishAt = new Date(startAt + remainingMs).toISOString();
    job.etaConfidence = (durationByType.get(estimateKeyFor(job)) || []).length >= 3
      ? "HIGH"
      : (durationByType.get(estimateKeyFor(job)) || []).length > 0 ? "MEDIUM" : "LOW";
    if (job.status === "QUEUED") {
      queuedPosition += 1;
      job.queuePosition = queuedPosition;
    }
    waitMs += remainingMs;
  }
  return rows;
};

const withDbRetry = async (fn, maxRetries = 2, delayMs = 250) => {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      attempt++;
      const isTransient =
        err.message?.includes("Connection terminated") ||
        err.message?.includes("connection timeout") ||
        err.message?.includes("unexpectedly") ||
        err.message?.includes("timeout") ||
        err.code === "P1001" ||
        err.code === "P1017";

      if (isTransient && attempt <= maxRetries) {
        console.warn(`[job.controller] Transient DB connection glitch (${err.message}), retrying ${attempt}/${maxRetries}...`);
        await new Promise((r) => setTimeout(r, delayMs * attempt));
        continue;
      }
      throw err;
    }
  }
};

let lastStaleCleanup = 0;
const STALE_CLEANUP_INTERVAL_MS = 60 * 1000;
const throttledCleanup = async (userId) => {
  const now = Date.now();
  if (now - lastStaleCleanup > STALE_CLEANUP_INTERVAL_MS) {
    lastStaleCleanup = now;
    await cleanupAllStaleJobs(userId).catch(() => {});
  }
};

const JOB_LIST_PAYLOAD_INLINE_LIMIT = 16384;

async function queryCompactJobs({ projectId = null, userId = null, excludeEvaluationTypes = false, includeProjectName = false, take = 50 }) {
  if (typeof prisma.$queryRawUnsafe === "function") {
    const conditions = [];
    const params = [];
    if (projectId) {
      params.push(projectId);
      conditions.push(`j."projectId" = $${params.length}`);
    }
    if (userId) {
      params.push(userId);
      conditions.push(`j."userId" = $${params.length}`);
    }
    if (excludeEvaluationTypes) {
      conditions.push(`j.type NOT IN ('AI_EVALUATION', 'AI_EVALUATION_PREPARE')`);
    }
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const projectJoin = includeProjectName ? `LEFT JOIN "Project" p ON p.id = j."projectId"` : "";
    const projectCol = includeProjectName ? `, p.name AS "_projectName"` : "";
    params.push(take);
    const sql = `
      SELECT j.id, j."projectId", j."snapshotId", j."userId", j.type, j.status, j.progress,
             CASE
               WHEN j.status = 'QUEUED' OR COALESCE(length(j."payloadJson"), 0) <= ${JOB_LIST_PAYLOAD_INLINE_LIMIT}
               THEN j."payloadJson"
               ELSE NULL
             END AS "payloadJson",
             CASE WHEN COALESCE(length(j."payloadJson"), 0) > ${JOB_LIST_PAYLOAD_INLINE_LIMIT} THEN substring(j."payloadJson" from '"mode"\\s*:\\s*"([^"]+)"') ELSE NULL END AS "_mode",
             CASE WHEN COALESCE(length(j."payloadJson"), 0) > ${JOB_LIST_PAYLOAD_INLINE_LIMIT} THEN substring(j."payloadJson" from '"resultStatus"\\s*:\\s*"([^"]+)"') ELSE NULL END AS "_resultStatus",
             CASE WHEN COALESCE(length(j."payloadJson"), 0) > ${JOB_LIST_PAYLOAD_INLINE_LIMIT} THEN (j."payloadJson" ~ '"fastGeneration"\\s*:\\s*true') ELSE FALSE END AS "_fastGeneration",
             CASE WHEN COALESCE(length(j."payloadJson"), 0) > ${JOB_LIST_PAYLOAD_INLINE_LIMIT} THEN (j."payloadJson" ~ '"systemGenerationDraft"\\s*:\\s*true') ELSE FALSE END AS "_systemGenerationDraft",
             j."errorMessage", j."startedAt", j."finishedAt", j."createdAt", j."computeTimeMs"${projectCol}
      FROM "Job" j
      ${projectJoin}
      ${whereClause}
      ORDER BY j."createdAt" DESC
      LIMIT $${params.length}
    `;
    const rows = await prisma.$queryRawUnsafe(sql, ...params);
    if (!includeProjectName) return rows;
    return rows.map(({ _projectName, ...row }) => ({
      ...row,
      project: _projectName != null ? { name: _projectName } : null,
    }));
  }

  return prisma.job.findMany({
    where: {
      ...(projectId ? { projectId } : {}),
      ...(userId ? { userId } : {}),
      ...(excludeEvaluationTypes ? { type: { notIn: ["AI_EVALUATION", "AI_EVALUATION_PREPARE"] } } : {}),
    },
    select: {
      id: true,
      projectId: true,
      snapshotId: true,
      userId: true,
      type: true,
      status: true,
      progress: true,
      payloadJson: true,
      errorMessage: true,
      startedAt: true,
      finishedAt: true,
      createdAt: true,
      computeTimeMs: true,
      ...(includeProjectName ? { project: { select: { name: true } } } : {}),
    },
    orderBy: { createdAt: "desc" },
    take,
  });
}

export const listProjectJobs = async (req, res) => {
  try {
    const userId = req.user.id;
    if (!userId)
      return res.status(401).json({ message: "Unable to retrieve user ID!" });

    const { projectId } = req.params;
    if (!projectId)
      return res.status(400).json({ message: "Missing projectId!" });

    const projectAccess = await resolveProjectAccess({projectId,userId,capability:'project.read'});

    void throttledCleanup(userId).catch(() => {});

    const jobs = await withDbRetry(() =>
      queryCompactJobs({
        projectId,
        excludeEvaluationTypes: projectAccess.role !== "OWNER",
        take: 50,
      })
    );

    // A Redis reconnect can lose a BullMQ delivery while the PostgreSQL row
    // remains QUEUED. Repair that narrow state before returning the queue so
    // the UI never shows a job that cannot actually be consumed, while giving
    // freshly created jobs a 15s grace window so UI polling cannot race enqueue.
    const QUEUED_RECOVERY_GRACE_MS = 15_000;
    const nowMs = Date.now();
    await Promise.all(
      jobs
        .filter((job) => {
          if (job.status !== "QUEUED") return false;
          const createdMs = job.createdAt ? new Date(job.createdAt).getTime() : 0;
          return !createdMs || nowMs - createdMs >= QUEUED_RECOVERY_GRACE_MS;
        })
        .slice(0, 20)
        .map(async (job) => {
          try {
            await ensureQueuedJobDelivery({
              jobId: job.id,
              type: job.type,
              payloadJson: job.payloadJson,
            });
          } catch (error) {
            console.error(`[listProjectJobs] Could not recover delivery for ${job.id}:`, error);
          }
        })
    );

    return res.status(200).json({
      success: true,
      message: "Job retrieved successfully!",
      jobs: attachJobMode(decorateJobsWithEta(jobs)),
    });
  } catch (error) {
    console.error("[listProjectJobs] Error:", error.message || error);
    return res.status(error.statusCode || 500).json({ success:false,code:error.code,message:error.statusCode ? error.message : "Internal server error!" });
  }
};

export const listUserJobs = async (req, res) => {
  try {
    const userId = req.user.id;
    if (!userId)
      return res.status(401).json({ message: "Unable to retrieve user ID!" });

    void throttledCleanup(userId).catch(() => {});

    const jobs = await withDbRetry(() =>
      queryCompactJobs({
        userId,
        includeProjectName: true,
        take: 50,
      })
    );
    return res
      .status(200)
      .json({ message: "All jobs retrieved successfully!", jobs: attachJobMode(decorateJobsWithEta(jobs)) });
  } catch (error) {
    console.error("[listUserJobs] Error:", error.message || error);
    return res.status(500).json({ message: "Internal server error!" });
  }
};

export const getJobDetail = async (req, res) => {
  try {
    const userId = req.user.id;
    if (!userId)
      return res.status(401).json({ message: "Unable to retrieve user ID!" });
    const { jobId } = req.params;
    const isSummaryOnly = req.query?.summary === "1" || req.query?.summary === "true";
    const includeLogs = req.query?.includeLogs === "1" || req.query?.includeLogs === "true";
    const includeOutput = req.query?.includeOutput === "1" || req.query?.includeOutput === "true";

    const job = await withDbRetry(() =>
      prisma.job.findUnique({
        where: { id: jobId },
        select: isSummaryOnly
          ? {
              id: true,
              type: true,
              status: true,
              progress: true,
              errorMessage: true,
              startedAt: true,
              finishedAt: true,
              computeTimeMs: true,
              userId: true,
              projectId: true,
              snapshotId: true,
              ...(includeLogs
                ? {
                    logs: {
                      orderBy: { createdAt: "desc" },
                      take: 50,
                      select: { id: true, level: true, message: true, createdAt: true },
                    },
                  }
                : {}),
              ...(includeOutput
                ? {
                    output: {
                      select: { stdout: true, stderr: true },
                    },
                  }
                : {}),
            }
          : {
              id: true,
              type: true,
              status: true,
              progress: true,
              payloadJson: true,
              resultJson: true,
              errorMessage: true,
              startedAt: true,
              finishedAt: true,
              computeTimeMs: true,
              userId: true,
              projectId: true,
              snapshotId: true,
              logs: true,
              output: true,
            },
      })
    );

    if (!job) return res.status(404).json({ message: "Job does not exist!" });
    const jobAccess = await resolveProjectAccess({projectId:job.projectId,userId,capability:'project.read'});
    if (['AI_EVALUATION', 'AI_EVALUATION_PREPARE'].includes(job.type) && jobAccess.role !== 'OWNER') throw new ServiceError('Only the project owner can access evaluation jobs', 403, 'OWNER_REQUIRED');

    const MAX_DETAIL_OUTPUT_CHARS = 100 * 1024;
    const cappedOutput = job.output
      ? {
          stdout:
            typeof job.output.stdout === "string" && job.output.stdout.length > MAX_DETAIL_OUTPUT_CHARS
              ? job.output.stdout.slice(-MAX_DETAIL_OUTPUT_CHARS)
              : job.output.stdout || "",
          stderr:
            typeof job.output.stderr === "string" && job.output.stderr.length > MAX_DETAIL_OUTPUT_CHARS
              ? job.output.stderr.slice(-MAX_DETAIL_OUTPUT_CHARS)
              : job.output.stderr || "",
        }
      : undefined;

    return res.status(200).json({
      message: "Job details retrieved successfully",
      job: {
        ...job,
        ...(cappedOutput !== undefined ? { output: cappedOutput } : {}),
        payload: job.payloadJson ? JSON.parse(job.payloadJson) : null,
        result: job.resultJson ? JSON.parse(job.resultJson) : null,
        payloadJson: undefined,
        resultJson: undefined,
        userId: undefined,
      },
    });
  } catch (error) {
    console.error("[getJobDetail] Error:", error.message || error);
    return res.status(error.statusCode || 500).json({ code:error.code,message: error.statusCode ? error.message : "Internal server error!" });
  }
};

/**
 * SCRUM-73: Create Ingest Job
 * Receive ZIP, upload to Firebase, create Snapshot + Job QUEUED,
 * then kick off asynchronous processing pipeline (non-blocking).
 *
 * Route: POST /api/job/:projectId/ingest
 * Middleware: authMiddleware, uploadSingleZip
 */
export const ingestJob = async (req, res) => {
  try {
    // ── Validate auth ──────────────────────────────────────────────────
    if (!req.user?.id) {
      return res.status(401).json({ message: "Unauthorized." });
    }

    const userId = req.user.id;
    const { projectId } = req.params;
    const file = req.file;

    // ── Validate input ─────────────────────────────────────────────────
    if (!file) {
      return res.status(400).json({ message: "Please upload a .zip file." });
    }
    if (
      !projectId ||
      typeof projectId !== "string" ||
      projectId.trim().length === 0
    ) {
      return res.status(400).json({ message: "Invalid projectId." });
    }

    // ── Scan archive bomb before processing ───────────────────────────────
    try {
      await scanArchiveBomb(file.buffer, file.originalname);
    } catch (scanError) {
      return res.status(400).json({ message: scanError.message });
    }

    // ── Verify project exists and belongs to user ───────────────────────
    const project = await prisma.project.findFirst({
      where: { id: projectId, ownerId: userId },
    });
    if (!project) {
      return res
        .status(404)
        .json({
          message: "Project not found or you do not have access.",
        });
    }

    // ── Calculate checksum to detect duplicate snapshot ─────────────────
    const checksum = createHash("sha256").update(file.buffer).digest("hex");
    const existingSnapshot = await prisma.projectSnapshot.findFirst({
      where: { projectId, checksum },
    });
    if (existingSnapshot) {
      return res
        .status(409)
        .json({
          message:
            "This source code was imported previously (duplicate snapshot).",
        });
    }

    // ── Upload ZIP file to Firebase Storage ──────────────────────────────
    const safeOriginalName = path
      .basename(file.originalname)
      .replace(/[^a-zA-Z0-9._-]/g, "_");
    const uniqueFileName = `${randomUUID()}-${safeOriginalName}`;
    const storagePath = `projects/${projectId}/${uniqueFileName}`;
    const blob = getBucket().file(storagePath);

    const blobStream = blob.createWriteStream({
      metadata: { contentType: file.mimetype },
    });

    // Upload error handler
    blobStream.on("error", (err) => {
      if (!res.headersSent) {
        res
          .status(500)
          .json({
            message: "Error uploading file to Firebase: " + err.message,
          });
      }
    });

    // Upload finish handler
    blobStream.on("finish", async () => {
      try {
        // ── SCRUM-73: Create ProjectSnapshot + Job QUEUED in 1 transaction ───
        const { snapshot, job } = await createSnapshotIngestJob({
          projectId,
          userId,
          checksum,
          storagePath,
        });

        // ── Kick-off asynchronous pipeline ──────────────────────────────────
        // Non-blocking: API returns immediately, worker processes in background
        addJobToQueue("INGEST", job.id).catch((err) => {
          console.error("Error adding INGEST to queue:", err);
        });

        // ── Return immediate result to Frontend ──────────────────────────────
        return res.status(200).json({
          message:
            "Source code import request received! Job is being processed.",
          snapshotId: snapshot.id,
          jobId: job.id,
          jobStatus: job.status, // "QUEUED"
          progress: job.progress, // 0
          file: {
            originalName: file.originalname,
            mimeType: file.mimetype,
            size: file.size,
            storagePath,
          },
        });
      } catch (dbError) {
        console.error("[IngestJob] Database error after upload:", dbError);
        // Rollback: remove uploaded file if DB fails
        await blob.delete().catch(() => { });
        if (dbError instanceof ServiceError) {
          return res
            .status(dbError.statusCode)
            .json({ message: dbError.message });
        }
        return res
          .status(500)
          .json({ message: "Error saving data, rolled back uploaded file." });
      }
    });

    // Start upload stream
    blobStream.end(file.buffer);
  } catch (error) {
    console.error("[IngestJob] Server error:", error);
    if (error instanceof ServiceError) {
      return res.status(error.statusCode).json({ message: error.message });
    }
    return res.status(500).json({ message: "Internal server error!" });
  }
};

export const cancelJobController = async (req, res) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: "Unauthorized." });
    }
    const { jobId } = req.params;
    const job = await prisma.job.findUnique({
      where: { id: jobId },
      select: { id: true, projectId:true, userId: true, status: true },
    });

    if (!job) {
      return res.status(404).json({ success: false, message: "Job does not exist." });
    }
    const canceled = await withProjectGuard({projectId:job.projectId,userId,capability:'tests.run'}, async (_tx,access) => {
      if (access.role !== 'OWNER' && job.userId !== userId) throw new ServiceError("Only Owner can cancel another member's job",403,'CAPABILITY_DENIED');
      return cancelJob(jobId);
    });
    return res.status(200).json({
      success: true,
      message: "Job was canceled successfully.",
      job: canceled,
    });
  } catch (error) {
    if (error instanceof ServiceError) {
      return res.status(error.statusCode).json({ success: false, message: error.message });
    }
    return res.status(500).json({ success: false, message: error.message || "Error cancelling job." });
  }
};

const mutateJobWithAccess = async ({ req, jobId, mutate, action }) => {
  const userId = req.user?.id;
  if (!userId) throw new ServiceError("Unauthorized.", 401);
  const job = await prisma.job.findUnique({
    where: { id: jobId },
    select: { id: true, projectId: true, userId: true, status: true },
  });
  if (!job) throw new ServiceError("Job does not exist.", 404);
  return withProjectGuard({ projectId: job.projectId, userId, capability: "tests.run" }, async (_tx, access) => {
    if (access.role !== "OWNER" && job.userId !== userId) {
      throw new ServiceError(`Only Owner can ${action} another member's job`, 403, "CAPABILITY_DENIED");
    }
    return mutate(jobId);
  });
};

export const pauseJobController = async (req, res) => {
  try {
    const job = await mutateJobWithAccess({ req, jobId: req.params.jobId, mutate: pauseJob, action: "pause" });
    return res.status(200).json({ success: true, message: "Job paused successfully.", job });
  } catch (error) {
    if (error instanceof ServiceError) return res.status(error.statusCode).json({ success: false, message: error.message });
    console.error("[JobController] Pause job failed:", error);
    return res.status(500).json({ success: false, message: error.message || "Error pausing job." });
  }
};

export const resumeJobController = async (req, res) => {
  try {
    const job = await mutateJobWithAccess({ req, jobId: req.params.jobId, mutate: resumeJob, action: "resume" });
    return res.status(200).json({ success: true, message: "Job resumed successfully.", job });
  } catch (error) {
    if (error instanceof ServiceError) return res.status(error.statusCode).json({ success: false, message: error.message });
    console.error("[JobController] Resume job failed:", error);
    return res.status(503).json({ success: false, message: error.message || "Unable to resume job." });
  }
};

export const streamJobStatus = async (req, res) => {
  const userId = req.user?.id;
  if (!userId) return res.status(401).json({ message: 'Unauthorized' });
  const { jobId } = req.params;
  let access;
  try { access = await resolveJobAccess({jobId,userId,capability:'project.read'}); }
  catch (error) { return res.status(error.statusCode || 500).json({code:error.code,message:error.message}); }
  req.setTimeout?.(0);
  res.setTimeout?.(0);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();
  let ended = false;
  let polling = false;
  let interval;
  let unregister = () => {};
  const close = data => {
    if (ended) return;
    ended = true;
    clearInterval(interval);
    unregister();
    if (data && !res.writableEnded) res.write(`data: ${JSON.stringify(data)}\n\n`);
    res.end();
  };
  unregister = registerProjectStream({projectId:access.project.id,userId,close});
  const poll = async () => {
    if (ended || polling) return;
    polling = true;
    try {
      await withProjectGuard({projectId:access.project.id,userId,capability:'project.read'}, async tx => {
        const job = await tx.job.findUnique({
          where:{id:jobId},
          select:{
            status:true,
            progress:true,
            logs:{orderBy:{createdAt:'asc'}},
            errorMessage:true,
          },
        });
        if (!job) return close({error:'Job not found'});
        if (!ended) res.write(`data: ${JSON.stringify({status:job.status,progress:job.progress ?? 0,logs:job.logs || [],errorMessage:job.errorMessage})}\n\n`);
        if (['SUCCESS','FAILED','CANCELED','PAUSED'].includes(job.status)) close();
      });
    } catch (error) { close({type:'ACCESS_REVOKED',code:error.code || 'STREAM_FAILED'}); }
    finally { polling = false; }
  };
  interval = setInterval(() => { void poll(); },3000);
  req.on('close',() => close());
  void poll();
};
