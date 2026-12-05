import fs from "fs";
import path from "path";
import prisma from "../config/prisma.js";
import {
  getJobById,
  markJobRunning,
  markJobSuccess,
  markJobFailed,
  updateJobProgress,
  addJobLog,
} from "./job.service.js";
import {
  registerJobAbortController,
  unregisterJobAbortController,
  isJobCanceled,
} from "./jobCancellation.service.js";
import { ServiceError } from "../utils/serviceError.js";
import { extractFunctions } from "./cyclomaticFunctionExtractor.service.js";
import {
  isBusinessLogicSourceFile,
  isUnitScanSourceFile,
  extractProjectCoverageExclusions,
} from "../utils/businessLogicFileDetector.js";
import { findLogicSourceFiles } from "./runTestsJob.service.js";
import {
  resolveProjectRelativePath,
  resolveSnapshotRootDir,
} from "./unitCoverageSummary.service.js";

const parseJobPayload = (raw) => {
  if (!raw) return {};
  if (typeof raw === "object") return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
};

/**
 * Runs AST discovery for either Unit functions (`UNIT_SCAN_FUNCTIONS`) or
 * Integration API endpoints (`INTEGRATION_SCAN_APIS`) inside the BullMQ worker
 * so users can track progress from the Job Queue.
 */
export const processParseCoverageJob = async (jobId) => {
  if (!jobId || typeof jobId !== "string") {
    throw new ServiceError("jobId is required", 400);
  }

  const abortController = new AbortController();
  registerJobAbortController(jobId, abortController);

  try {
    if (isJobCanceled(jobId, abortController.signal)) return;

    try {
      await markJobRunning(jobId);
    } catch (err) {
      if (
        err.message === "Job not found" ||
        err.message === "Only queued jobs can start" ||
        err.message === "Cannot start a canceled job" ||
        err.message === "Cannot start a paused job"
      ) {
        console.log(`[ParseCoverageJob ${jobId}] Skipped: ${err.message}`);
        return;
      }
      throw err;
    }

    const job = await getJobById(jobId);
    if (!job?.snapshot) {
      throw new ServiceError("Snapshot not found for scan job", 404);
    }

    const payload = parseJobPayload(job.payloadJson);
    const mode = String(payload.mode || "UNIT_SCAN_FUNCTIONS").toUpperCase();

    if (mode === "INTEGRATION_SCAN_APIS") {
      await updateJobProgress(jobId, 15);
      await addJobLog(jobId, "INFO", "Scanning Express/Node AST to discover API routes and controllers...");

      if (isJobCanceled(jobId, abortController.signal)) return;

      const { buildIntegrationWorkspace } = await import("./integrationWorkspace.service.js");
      const wsData = await buildIntegrationWorkspace(job.snapshotId, {
        scanNow: true,
        bypassCache: true,
      });

      if (isJobCanceled(jobId, abortController.signal)) return;

      const endpointCount = Array.isArray(wsData?.endpoints) ? wsData.endpoints.length : 0;
      const sourceFilesCount = Number(wsData?.generation?.sourceFilesCount ?? 0);

      await updateJobProgress(jobId, 95);
      await addJobLog(
        jobId,
        "INFO",
        `API scan completed: discovered ${endpointCount} API endpoint(s) across ${sourceFilesCount} source file(s).`,
      );
      await markJobSuccess(jobId, {
        mode,
        snapshotId: job.snapshotId,
        endpointCount,
        sourceFilesCount,
      });
      return;
    }

    // UNIT_SCAN_FUNCTIONS
    await updateJobProgress(jobId, 15);
    await addJobLog(jobId, "INFO", "Scanning business logic files and extracting unit functions...");

    const effectiveRoot = job.snapshot.rootDir
      ? resolveSnapshotRootDir(job.snapshot.rootDir) || job.snapshot.rootDir
      : "";

    if (!effectiveRoot || !fs.existsSync(effectiveRoot)) {
      throw new ServiceError(
        "Project source files for this snapshot are missing on disk. Please re-import or re-sync the project.",
        409,
      );
    }

    const configExclusions = extractProjectCoverageExclusions(effectiveRoot);
    const discoveredLogicFiles = findLogicSourceFiles(effectiveRoot, {
      bypassCache: true,
      includeAllAppDirs: true,
    });
    const targetFiles = [];
    const seenPaths = new Set();

    for (const lf of discoveredLogicFiles) {
      const can = resolveProjectRelativePath(lf.relativePath, effectiveRoot);
      if (!can || !isUnitScanSourceFile(can, configExclusions)) continue;
      if (seenPaths.has(can)) continue;
      seenPaths.add(can);
      targetFiles.push({ relativePath: can, absolutePath: lf.absolutePath });
    }

    await updateJobProgress(jobId, 25);

    const filesWithFunctions = [];
    const functionRecords = [];
    const seenFuncKeys = new Set();
    let lastReportedPct = 25;

    for (let i = 0; i < targetFiles.length; i++) {
      if (isJobCanceled(jobId, abortController.signal)) return;
      const item = targetFiles[i];
      let extractedCount = 0;
      try {
        const content = fs.readFileSync(item.absolutePath, "utf8");
        const funcs = extractFunctions(content);
        for (const fn of funcs) {
          const functionName = String(fn.functionName || "").trim() || "anonymous";
          const startLine = Number.isFinite(Number(fn.startLine)) ? Number(fn.startLine) : null;
          const endLine = Number.isFinite(Number(fn.endLine)) ? Number(fn.endLine) : startLine;
          const dedupeKey = `${item.relativePath}::${functionName}::${startLine ?? ""}`;
          if (seenFuncKeys.has(dedupeKey)) continue;
          seenFuncKeys.add(dedupeKey);
          extractedCount += 1;
          functionRecords.push({
            snapshotId: job.snapshotId,
            filePath: item.relativePath,
            functionName,
            startLine,
            endLine,
            hit: 0,
          });
        }
      } catch (parseErr) {
        console.warn(`[ParseCoverageJob ${jobId}] AST parse warning for ${item.relativePath}:`, parseErr?.message || parseErr);
      }
      if (extractedCount > 0 || isBusinessLogicSourceFile(item.relativePath, configExclusions)) {
        filesWithFunctions.push(item);
      }

      const nextPct = targetFiles.length > 0
        ? Math.min(85, 25 + Math.floor(((i + 1) / targetFiles.length) * 60))
        : 85;
      if (nextPct >= lastReportedPct + 10) {
        lastReportedPct = nextPct;
        await updateJobProgress(jobId, nextPct).catch(() => {});
      }
    }

    if (isJobCanceled(jobId, abortController.signal)) return;
    await updateJobProgress(jobId, 90);

    // Persist discovered files and functions without overwriting existing coverage metrics/hits
    await prisma.$transaction(async (tx) => {
      if (filesWithFunctions.length > 0) {
        await tx.coverageFile.createMany({
          data: filesWithFunctions.map((tf) => ({
            snapshotId: job.snapshotId,
            filePath: tf.relativePath,
            linesPct: 0,
            branchesPct: 0,
            funcsPct: 0,
            stmtsPct: 0,
          })),
          skipDuplicates: true,
        });
      }
      if (functionRecords.length > 0) {
        await tx.coverageFunction.createMany({
          data: functionRecords,
          skipDuplicates: true,
        });
      }
    });

    try {
      const { invalidateCoverageCache } = await import("../controllers/coverage.controller.js");
      invalidateCoverageCache?.(job.snapshotId);
    } catch (_) {}

    await updateJobProgress(jobId, 95);
    await addJobLog(
      jobId,
      "INFO",
      `Unit scan completed: discovered ${filesWithFunctions.length} source file(s) and ${functionRecords.length} unit function(s).`,
    );
    await markJobSuccess(jobId, {
      mode,
      snapshotId: job.snapshotId,
      fileCount: filesWithFunctions.length,
      functionCount: functionRecords.length,
    });
  } catch (error) {
    if (isJobCanceled(jobId, abortController.signal)) return;
    console.error(`[ParseCoverageJob ${jobId}] Error:`, error);
    await markJobFailed(jobId, error).catch((markErr) => {
      console.error(`[ParseCoverageJob ${jobId}] Failed marking job as FAILED:`, markErr);
    });
  } finally {
    unregisterJobAbortController(jobId);
  }
};
