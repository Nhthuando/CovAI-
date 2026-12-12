import fs from "fs";
import path from "path";
import prisma from "../config/prisma.js";
<<<<<<< Updated upstream
import { currentProjectOperation,operationSnapshot,stagePreparedPublication,stagePreparedValue,deferPreparedCommit } from "./projectOperationWorkspace.service.js";
=======
import {
  currentProjectOperation,
  deferPreparedCommit,
  operationSnapshot,
  stagePreparedPublication,
  stagePreparedValue,
} from "./projectOperationWorkspace.service.js";
import { deliverScopedProjectTransport } from "./projectSubscription.service.js";
import { recordSystemLiveFrame } from "./systemLiveEvent.service.js";
>>>>>>> Stashed changes
import { ServiceError } from "../utils/serviceError.js";
import {
  addJobLog,
  getJobById,
  markJobFailed,
  markJobRunning,
  markJobSuccess,
  updateJobProgress,
} from "./job.service.js";
import { saveJobOutput } from "./jobOutput.service.js";
import { storeCoverageOutputs } from "./coverageStorage.service.js";
import { resolveSystemTestExecution } from "./systemTestDetection.service.js";
import { runSystemTests } from "./systemTestRunner.service.js";
import { startFullSystem } from "./fullSystemLifecycle.service.js";
import { parseSystemTestResult } from "./systemTestResultParser.service.js";
import {
  mapSystemExecutionCopyPath,
  storeScenarioScreenshot,
} from "./systemTestEvidence.service.js";
import { remapExecutionLocations } from "./systemTestExecutionDetails.service.js";
import { calculateSystemCoverage } from "./systemCoverageEngine.service.js";
import {
  collectSystemCoverage,
  readRuntimeCoverage,
} from "./systemCoverageCollector.service.js";
import { prepareSystemCoverage } from "./systemCoverageInstrumentation.service.js";
import { createAssessmentWorkspace } from "./systemAssessmentWorkspace.service.js";
import { discoverSystemAssessment } from "./systemAssessmentDiscovery.service.js";
import { withProjectDependencyCache } from "./projectDependencyCache.service.js";
import { redactDeep } from "./systemTestSecrets.service.js";
import { collectSystemGenerationContext } from "./systemGenerationContext.service.js";
import crypto from "node:crypto";
<<<<<<< Updated upstream
import {prepareFullSystemExecution,resolveSystemTestFile} from './fullSystemExecutionPreparation.service.js';
import { resolveSnapshotRootDir, snapshotWorkspaceRoot } from "../utils/snapshotWorkspace.js";
import { containedPath, resolveSystemRepositoryRoot } from "./fullSystemConfig.service.js";
import { captureSystemSuiteManifest, suiteDigest } from "./systemSuiteManifest.service.js";
import { deliverScopedProjectTransport } from "./projectSubscription.service.js";
import { repairFailedSystemDraft, withholdUnreachedScenarios } from "./systemDraftRepair.service.js";
import { recordSystemLiveFrame } from "./systemLiveEvent.service.js";
=======
import {
  prepareFullSystemExecution,
  resolveSystemTestFile,
} from "./fullSystemExecutionPreparation.service.js";
import { resolveSnapshotRootDir } from "../utils/snapshotWorkspace.js";
import {
  captureSystemSuiteManifest,
  suiteDigest,
} from "./systemSuiteManifest.service.js";
import {
  composeAddedSystemSpecContent,
  composeUpdatedSystemSpecContent,
} from "./systemTestCaseOperations.service.js";

const normalizeRelSpec = (value = "") =>
  String(value || "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .trim();

export function materializeSystemDraftTestsForRun(
  rootDir,
  { entries = [], setupChanges = [], defaultRunner = "playwright" } = {},
) {
  const backups = [];
  const createdDirs = [];
  const backedUpPaths = new Set();
  const createdDirSet = new Set();
  const materializedFiles = new Set();

  if (!rootDir) {
    return { backups, createdDirs, materializedFiles };
  }

  const resolvedRoot = path.resolve(rootDir);

  const ensureParentDirs = (absTarget) => {
    const dirStack = [];
    let cursor = path.dirname(absTarget);
    while (
      cursor &&
      cursor !== resolvedRoot &&
      cursor.startsWith(resolvedRoot + path.sep)
    ) {
      if (!fs.existsSync(cursor) && !createdDirSet.has(cursor)) {
        dirStack.unshift(cursor);
      }
      cursor = path.dirname(cursor);
    }
    for (const dir of dirStack) {
      fs.mkdirSync(dir, { recursive: true });
      createdDirSet.add(dir);
      createdDirs.push(dir);
    }
  };

  const writeSafeTempFile = (relPath, content) => {
    const cleanRel = normalizeRelSpec(relPath);
    if (!cleanRel || cleanRel.includes("..") || path.isAbsolute(cleanRel)) {
      throw new ServiceError(
        "The selected System Test draft path is invalid.",
        422,
      );
    }
    const absPath = path.resolve(resolvedRoot, cleanRel);
    if (
      absPath !== resolvedRoot &&
      !absPath.startsWith(resolvedRoot + path.sep)
    ) {
      throw new ServiceError(
        "The selected System Test draft path is invalid.",
        422,
      );
    }
    ensureParentDirs(absPath);
    if (!backedUpPaths.has(absPath)) {
      const existed = fs.existsSync(absPath);
      const prevContent = existed ? fs.readFileSync(absPath, "utf8") : null;
      backups.push({ absPath, existed, prevContent });
      backedUpPaths.add(absPath);
    }
    fs.writeFileSync(absPath, content, "utf8");
    return { cleanRel, absPath };
  };

  for (const setupChange of Array.isArray(setupChanges) ? setupChanges : []) {
    const cleanRel = normalizeRelSpec(setupChange?.path);
    if (!cleanRel || typeof setupChange?.content !== "string") continue;
    const absPath = path.resolve(resolvedRoot, cleanRel);
    if (
      absPath !== resolvedRoot &&
      !absPath.startsWith(resolvedRoot + path.sep)
    )
      continue;
    if (!fs.existsSync(absPath)) {
      writeSafeTempFile(cleanRel, setupChange.content);
    }
  }

  for (const entry of Array.isArray(entries) ? entries : []) {
    const cleanRel = normalizeRelSpec(entry?.testFile || entry?.filePath);
    const rawCode = typeof entry?.code === "string" ? entry.code : "";
    if (!cleanRel || !rawCode.trim()) continue;
    const absTarget = path.resolve(resolvedRoot, cleanRel);
    if (
      absTarget !== resolvedRoot &&
      !absTarget.startsWith(resolvedRoot + path.sep)
    ) {
      throw new ServiceError(
        "The selected System Test draft path is invalid.",
        422,
      );
    }
    const entryRunner = entry?.runner === "cypress" ? "cypress" : defaultRunner;
    const existingContent = fs.existsSync(absTarget)
      ? fs.readFileSync(absTarget, "utf8")
      : "";
    let nextContent = rawCode;

    if (entry?.mode === "update") {
      nextContent = composeUpdatedSystemSpecContent({
        relPath: cleanRel,
        originalContent: existingContent,
        testName: entry.originalTestName || entry.testName || "",
        code: rawCode,
      });
    } else if (entry?.mode === "add") {
      nextContent = composeAddedSystemSpecContent({
        relPath: cleanRel,
        originalContent: existingContent,
        code: rawCode,
        runner: entryRunner,
      });
    } else if (
      !/\b(?:import|require|test\.describe|describe)\b/.test(rawCode)
    ) {
      nextContent = composeAddedSystemSpecContent({
        relPath: cleanRel,
        originalContent: "",
        code: rawCode,
        runner: entryRunner,
      });
    }

    const written = writeSafeTempFile(cleanRel, nextContent);
    materializedFiles.add(written.cleanRel.toLowerCase());
  }

  return { backups, createdDirs, materializedFiles };
}

export function restoreSystemDraftTestsForRun(draftState) {
  if (!draftState) return;
  const { backups = [], createdDirs = [] } = draftState;
  for (let i = backups.length - 1; i >= 0; i -= 1) {
    const item = backups[i];
    if (item.existed) {
      fs.writeFileSync(item.absPath, item.prevContent ?? "", "utf8");
    } else if (fs.existsSync(item.absPath)) {
      fs.rmSync(item.absPath, { force: true });
    }
  }
  for (let i = createdDirs.length - 1; i >= 0; i -= 1) {
    const dir = createdDirs[i];
    try {
      if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) {
        fs.rmdirSync(dir);
      }
    } catch {
      // Directory not empty; leave untouched
    }
  }
}
>>>>>>> Stashed changes

const readPayload = (payloadJson) => {
  if (!payloadJson) return {};
  try {
    const payload = JSON.parse(payloadJson);
    return payload && typeof payload === "object" ? payload : {};
  } catch {
    throw new ServiceError("System test job payload is invalid", 422);
  }
};

const testTypeFor = (runner) =>
  runner === "playwright" ? "PLAYWRIGHT" : "CYPRESS";

export const preloadScenarioScreenshotSource = (screenshotSource) => {
  if (!screenshotSource) return null;
  if (
    typeof screenshotSource === "object" &&
    typeof screenshotSource.body === "string"
  ) {
    return screenshotSource;
  }
  if (typeof screenshotSource === "string") {
    try {
      if (fs.existsSync(screenshotSource)) {
        return {
          body: fs.readFileSync(screenshotSource).toString("base64"),
        };
      }
    } catch (err) {
      console.warn(
        `[SystemTestAnalysisJob] Could not read scenario screenshot ${screenshotSource}:`,
        err?.message || err,
      );
    }
  }
  return null;
};

const persistCoverageIfPresent = async ({
  job,
  coverageDir,
  jobId,
  startedAt,
}) => {
  const summaryPath = path.join(coverageDir, "coverage-summary.json");
  const finalPath = path.join(coverageDir, "coverage-final.json");
  // Never feed E2E artifacts into the shared Unit/Integration coverage tables.
  if (
    [summaryPath, finalPath].every(
      (file) =>
        fs.existsSync(file) && fs.statSync(file).mtimeMs >= startedAt.getTime(),
    )
  ) {
    try {
      let coverageStorage = null;
      try {
        coverageStorage = await storeCoverageOutputs(
          job.snapshotId,
          job.projectId,
          coverageDir,
        );
      } catch (error) {
        await addJobLog(
          jobId,
          "WARN",
          `E2E coverage upload failed: ${error.message}`,
        );
      }
      await addJobLog(
        jobId,
        "INFO",
        "Fresh E2E coverage artifacts preserved separately from Unit test metrics.",
      );
      return { coverageAvailable: false, coverageStorage };
    } catch (error) {
      await addJobLog(
        jobId,
        "WARN",
        `E2E coverage processing failed: ${error.message}`,
      );
    }
  }
  await addJobLog(
    jobId,
    "INFO",
    "Black-box E2E: scenario results are available; source coverage is not measured.",
  );
  return { coverageAvailable: false, coverageStorage: null };
};

const failOnce = async (jobId, error) => {
  try {
    const job = await getJobById(jobId);
    if (job.status === "RUNNING") await markJobFailed(jobId, error);
  } catch (finalizationError) {
    console.error(
      `[SystemTestAnalysisJob ${jobId}] Failed to record failure:`,
      finalizationError,
    );
  }
};

const broadcastJobProgress = async (
  jobId,
  {
    progress,
    stage,
    message,
    status = "RUNNING",
    userId = null,
    snapshotId = null,
    runner = null,
  },
) => {
  try {
<<<<<<< Updated upstream
    const dbUpdates = [];
    if (progress !== undefined) {
      try {
        const p = updateJobProgress(jobId, progress);
        if (p && typeof p.catch === "function") dbUpdates.push(p.catch(() => { }));
      } catch (_) { }
=======
    const isTerminal = ["SUCCESS", "FAILED", "CANCELED", "CANCELLED"].includes(
      String(status || "").toUpperCase(),
    );
    if (progress !== undefined && !isTerminal) {
      try {
        const p = updateJobProgress(jobId, progress);
        if (p && typeof p.catch === "function") await p.catch(() => {});
      } catch (_) {}
>>>>>>> Stashed changes
    }
    if (message && !isTerminal) {
      try {
        const l = addJobLog(jobId, "INFO", message);
<<<<<<< Updated upstream
        if (l && typeof l.catch === "function") dbUpdates.push(l.catch(() => { }));
      } catch (_) { }
=======
        if (l && typeof l.catch === "function") await l.catch(() => {});
      } catch (_) {}
>>>>>>> Stashed changes
    }
    if (dbUpdates.length > 0) await Promise.all(dbUpdates);
    const emitProgress = () => {
      if (!global.io) return;
      const payload = {
        jobId,
        snapshotId,
        progress,
        stage: stage || message,
        message,
        status,
        runner,
        updatedAt: new Date().toISOString(),
      };
      if (userId) {
        global.io.to(`user:${userId}`).emit("job:progress", payload);
      }
      if (snapshotId) {
        global.io.to(`snapshot:${snapshotId}`).emit("job:progress", payload);
      }
      global.io.to(`job:${jobId}`).emit("job:progress", payload);
      try {
        import("./dashboardEvents.service.js")
          .then(({ emitDashboardJobProgress, emitDashboardRunStatus }) => {
            if (progress !== undefined) {
              emitDashboardJobProgress(null, {
                snapshotId,
                jobId,
                pillar: "system",
                progress,
                stage: stage || message,
              }).catch(() => {});
            }
            if (status) {
              emitDashboardRunStatus(null, {
                snapshotId,
                jobId,
                pillar: "system",
                status,
              }).catch(() => {});
            }
          })
          .catch(() => {});
      } catch (_) {}
    };
    // Results are stored when the operation commits. Announcing SUCCESS earlier makes
    // the client reload and read the state from before this run.
    if (status === "SUCCESS" && currentProjectOperation()?.preparedPublications) {
      deferPreparedCommit(emitProgress);
    } else {
      emitProgress();
    }
  } catch (err) {
    console.warn(`[broadcastJobProgress] Error for job ${jobId}:`, err.message);
  }
};

export const processSystemTestAnalysisJob = async (jobId) => {
  let jobOwnerId = null;
  let jobSnapshotId = null;
  let systemDraftState = null;
  let measurementWorkspace = null;
  let draftCandidateBaseline = null;
  let draftRecord = null;
  try {
    await markJobRunning(jobId);
    const job = await getJobById(jobId);
    const activeOp = currentProjectOperation();
    if (activeOp?.snapshotId === job?.snapshotId) {
      job.snapshot = operationSnapshot(job.snapshot);
      if (activeOp.workspaceRoot && fs.existsSync(activeOp.workspaceRoot)) {
        job.snapshot.rootDir = activeOp.workspaceRoot;
      }
    } else if (job?.snapshot?.rootDir) {
      job.snapshot.rootDir =
        snapshotWorkspaceRoot(job.snapshot) ||
        resolveSnapshotRootDir(job.snapshot.rootDir) ||
        job.snapshot.rootDir;
    }
    // The snapshot root can be the backend package alone. A System Test needs the repository that also holds
    // the frontend, the same root that generation and assessment use.
    if (job?.snapshot?.rootDir) {
      job.snapshot.rootDir = resolveSystemRepositoryRoot(job.snapshot.rootDir);
    }
    if (!job.snapshotId || !job.snapshot?.rootDir || !job.userId) {
      throw new ServiceError(
        "System test job requires a ready snapshot and owner.",
        422,
      );
    }
    jobOwnerId = job.userId;
    jobSnapshotId = job.snapshotId;

    await saveJobOutput(jobId, { stdout: "", stderr: "" });
    const payload = readPayload(job.payloadJson);
    const executionMode = payload.executionMode || "frontend";
    if (!["full", "frontend"].includes(executionMode)) {
      throw new ServiceError(
        "System Test supports 'frontend' or 'full' execution mode only",
        400,
      );
    }

    const draftEntries = [];
    const draftSetupChanges = [];
    const fullDraftFilesCovered = new Set();

    if (payload.draftId) {
      draftRecord = await prisma.aiTest.findFirst({
        where: {
          id: String(payload.draftId),
          snapshotId: job.snapshotId,
          status: "DRAFT",
        },
        select: { id: true, filePath: true, content: true, metaJson: true },
      });
      if (!draftRecord) {
        throw new ServiceError(
          "The selected System Test draft is no longer available.",
          409,
        );
      }
      if (
        payload.expectedCandidateHash &&
        suiteDigest(draftRecord.content) !== payload.expectedCandidateHash
      ) {
        throw new ServiceError(
          "The selected System Test draft changed. Reload the draft and run it again.",
          409,
        );
      }
      let draftMeta;
      try {
        draftMeta = JSON.parse(draftRecord.metaJson || "{}");
      } catch (error) {
        throw new ServiceError(
          "The selected System Test draft metadata is invalid.",
          422,
        );
      }
      if (draftMeta.kind !== "SYSTEM_GENERATION_DRAFT") {
        throw new ServiceError(
          "The selected file is not a System Test generation draft.",
          409,
        );
      }
      const normDraftPath = normalizeRelSpec(draftRecord.filePath);
      draftCandidateBaseline = await captureSystemSuiteManifest({
        rootDir: job.snapshot.rootDir,
      });
      draftEntries.push({
        testFile: normDraftPath,
        code: draftRecord.content,
        runner:
          draftMeta.framework === "cypress"
            ? "cypress"
            : payload.runner || "playwright",
      });
      fullDraftFilesCovered.add(normDraftPath.toLowerCase());
      if (Array.isArray(draftMeta.setupChanges)) {
        draftSetupChanges.push(...draftMeta.setupChanges);
      }
<<<<<<< Updated upstream
      draftCandidateBaseline = await captureSystemSuiteManifest({ rootDir: job.snapshot.rootDir });
      draftCandidate = {
        path: candidatePath,
        existed: fs.existsSync(candidatePath),
        originalContent: fs.existsSync(candidatePath) ? fs.readFileSync(candidatePath, "utf8") : null,
        meta: draftMeta,
      };
      fs.mkdirSync(path.dirname(candidatePath), { recursive: true });
      fs.writeFileSync(candidatePath, draftRecord.content, "utf8");
      // The client may still reference a spec from an older, replaced draft.
      // Running a draft always includes the draft file; drop paths that no longer exist.
      const existsInProject = (file) => {
        try {
          return fs.existsSync(path.resolve(candidateRoot, String(file)));
        } catch (error) {
          console.warn("[systemTestAnalysisJob] Could not check selected spec path:", error.message);
          return false;
        }
      };
      if (payload.testFile && !existsInProject(payload.testFile)) {
        console.warn(`[systemTestAnalysisJob] Selected spec ${payload.testFile} no longer exists; running draft ${draftRecord.filePath} instead.`);
        payload.testFile = undefined;
      }
      if (Array.isArray(payload.selectedFiles)) {
        payload.selectedFiles = payload.selectedFiles.filter(existsInProject);
        if (payload.selectedFiles.length > 0 && !payload.selectedFiles.includes(draftRecord.filePath)) {
          payload.selectedFiles.push(draftRecord.filePath);
        }
      }
      if (!payload.testFile && (!Array.isArray(payload.selectedFiles) || payload.selectedFiles.length === 0)) {
=======
      if (
        !payload.testFile &&
        (!Array.isArray(payload.selectedFiles) ||
          payload.selectedFiles.length === 0)
      ) {
>>>>>>> Stashed changes
        payload.selectedFiles = [draftRecord.filePath];
      }
    }

    // Fallback lookup for any unapplied/superseded draft file still shown in Matrix UI
    // (e.g. a previously run draft whose scenarios appear in Executed History)
    const explicitDraftTests = Array.isArray(payload.draftTests)
      ? payload.draftTests
      : [];
    for (const dt of explicitDraftTests) {
      const rel = normalizeRelSpec(dt?.testFile || dt?.filePath);
      if (rel && dt?.mode !== "add" && dt?.mode !== "update") {
        fullDraftFilesCovered.add(rel.toLowerCase());
      }
    }

    const requestedFiles = [
      ...(payload.testFile ? [payload.testFile] : []),
      ...(Array.isArray(payload.selectedFiles) ? payload.selectedFiles : []),
    ]
      .map(normalizeRelSpec)
      .filter(Boolean);

    const missingRequestedFiles = [...new Set(requestedFiles)].filter((rel) => {
      if (fullDraftFilesCovered.has(rel.toLowerCase())) return false;
      const absCandidate = path.resolve(job.snapshot.rootDir, rel);
      return !fs.existsSync(absCandidate);
    });

    if (missingRequestedFiles.length > 0) {
      const aiFallbacks = await prisma.aiTest.findMany({
        where: {
          snapshotId: job.snapshotId,
          filePath: { in: missingRequestedFiles },
        },
        orderBy: { createdAt: "desc" },
        select: { id: true, filePath: true, content: true, metaJson: true },
      });
      const fallbackByPath = new Map();
      for (const row of aiFallbacks) {
        const key = normalizeRelSpec(row.filePath).toLowerCase();
        if (key && row.content && !fallbackByPath.has(key)) {
          fallbackByPath.set(key, row);
        }
      }
      for (const rel of missingRequestedFiles) {
        const matchedRow = fallbackByPath.get(rel.toLowerCase());
        if (!matchedRow) continue;
        let meta = {};
        try {
          meta = JSON.parse(matchedRow.metaJson || "{}");
        } catch {
          meta = {};
        }
        draftEntries.push({
          testFile: normalizeRelSpec(matchedRow.filePath),
          code: matchedRow.content,
          runner:
            meta.framework === "cypress"
              ? "cypress"
              : payload.runner || "playwright",
        });
        fullDraftFilesCovered.add(rel.toLowerCase());
        if (Array.isArray(meta.setupChanges)) {
          draftSetupChanges.push(...meta.setupChanges);
        }
      }
    }

    if (explicitDraftTests.length > 0) {
      draftEntries.push(...explicitDraftTests);
    }

    if (draftEntries.length > 0 || draftSetupChanges.length > 0) {
      systemDraftState = materializeSystemDraftTestsForRun(
        job.snapshot.rootDir,
        {
          entries: draftEntries,
          setupChanges: draftSetupChanges,
          defaultRunner:
            payload.runner === "cypress" ? "cypress" : "playwright",
        },
      );
    }
    let execution;
    try {
      execution = resolveSystemTestExecution({
        rootDir: job.snapshot.rootDir,
        runner: payload.runner ?? null,
      });
    } catch (error) {
      if (
        executionMode !== "full" ||
        (payload.runner && payload.runner !== "playwright") ||
        !/No executable/.test(error.message)
      )
        throw error;
      execution = {
        runner: "playwright",
        rootDir: job.snapshot.rootDir,
        testDirectory: "tests/system",
        coverageDir: path.join(
          job.snapshot.rootDir,
          ".covai-system-test/coverage",
        ),
        reportDirectory: path.join(job.snapshot.rootDir, ".covai-system-test"),
      };
    }

    if (payload.testFile) {
      execution.testFile = resolveSystemTestFile(
        job.snapshot.rootDir,
        execution.rootDir || job.snapshot.rootDir,
        payload.testFile,
      );
      if (
        execution.runner === "cypress" &&
        !execution.command.includes("--spec")
      ) {
        const redirection = execution.command.indexOf(" > ");
        const specArg = ` --spec "${payload.testFile}"`;
        execution.command =
          redirection < 0
            ? execution.command + specArg
            : execution.command.slice(0, redirection) +
              specArg +
              execution.command.slice(redirection);
      }
    }
<<<<<<< Updated upstream
    if (Array.isArray(payload.selectedFiles) && payload.selectedFiles.length > 0) {
      execution.selectedFiles = payload.selectedFiles.map((f) => {
        try {
          return resolveSystemTestFile(job.snapshot.rootDir, execution.rootDir || job.snapshot.rootDir, f);
        } catch (err) {
          if (executionMode === "full" && execution.runner === "playwright" && err?.statusCode === 422) {
            return String(f);
          }
          throw err;
        }
      });
      if (!execution.testFile && execution.selectedFiles.length === 1 && path.isAbsolute(execution.selectedFiles[0])) {
=======
    if (
      Array.isArray(payload.selectedFiles) &&
      payload.selectedFiles.length > 0
    ) {
      execution.selectedFiles = payload.selectedFiles.map((f) =>
        resolveSystemTestFile(
          job.snapshot.rootDir,
          execution.rootDir || job.snapshot.rootDir,
          f,
        ),
      );
      if (!execution.testFile && execution.selectedFiles.length === 1) {
>>>>>>> Stashed changes
        execution.testFile = execution.selectedFiles[0];
      }
    }
    if (
      Array.isArray(payload.selectedTitles) &&
      payload.selectedTitles.length > 0
    ) {
      execution.selectedTitles = payload.selectedTitles;
    }
    if (payload.headed) {
      execution.headed = true;
    }
<<<<<<< Updated upstream
    execution.watch = payload.watch === true;
    execution.trace = false;
=======
    if (payload.watch === true) {
      execution.watch = true;
    } else if (payload.watch === false) {
      execution.watch = false;
    }
>>>>>>> Stashed changes

    await broadcastJobProgress(jobId, {
      progress: 15,
      stage: "Starting AUT server...",
      message: `Selected ${execution.runner} system-test runner. Starting AUT server...`,
      userId: job.userId,
      snapshotId: jobSnapshotId,
      runner: execution.runner,
    });
    const onPreparing = (progress, message) =>
      broadcastJobProgress(jobId, {
        progress,
        stage: "Preparing System Test",
        message,
        userId: job.userId,
        snapshotId: jobSnapshotId,
        runner: execution.runner,
      });
    let skippedFiles = [];
    if (executionMode === "full" && execution.runner === "playwright") {
      const { scanSystemTestFiles } =
        await import("../utils/testFileParser.js");
      const scanResult = scanSystemTestFiles(job.snapshot.rootDir);
      const totalSpecs =
        (scanResult.playwrightFiles?.length || 0) +
        (scanResult.cypressFiles?.length || 0);
      if (totalSpecs === 0 && !payload?.allowAutoGenerate) {
        throw new ServiceError(
          "No system E2E test files or approved scenarios found. Please generate scenarios in System Test Workspace first.",
          422,
        );
      }
      const prepared = await prepareFullSystemExecution({
        rootDir: job.snapshot.rootDir,
        execution,
        jobId,
        onProgress: onPreparing,
      });
      execution = prepared.execution;
      skippedFiles = prepared.skippedFiles || [];
      if (prepared.generated)
        await stagePreparedPublication((tx) =>
          tx.aiTest.create({
            data: {
              projectId: job.projectId,
              snapshotId: job.snapshotId,
              filePath: prepared.generated.filePath,
              content: prepared.generated.code,
              mode: "PLAYWRIGHT_E2E",
              status: "VERIFIED",
              metaJson: JSON.stringify({
                executionMode: "full",
                verificationRuns: prepared.generated.verificationRuns,
                attempts: prepared.generated.attempts,
                contextHash: prepared.generated.contextHash,
                quality: prepared.generated.quality,
              }),
            },
          }),
        );
    }

    const startedAt = new Date();
    let completedScenarioCount = 0;
<<<<<<< Updated upstream
    const countScenariosFromSpecs = () => {
      try {
        const filesToScan = [];
        if (Array.isArray(execution.selectedFiles) && execution.selectedFiles.length > 0) {
          filesToScan.push(...execution.selectedFiles);
        } else if (execution.testFile) {
          filesToScan.push(execution.testFile);
        } else {
          const dir = path.join(execution.rootDir || job.snapshot.rootDir, execution.testDirectory || "tests/system");
          if (fs.existsSync(dir)) {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
              if (entry.isFile() && /\.(spec|test)\.[cm]?[jt]s$/i.test(entry.name)) {
                filesToScan.push(path.join(dir, entry.name));
              }
            }
          }
        }
        let count = 0;
        for (const f of filesToScan) {
          const abs = path.isAbsolute(f) ? f : path.join(job.snapshot.rootDir, f);
          if (!fs.existsSync(abs)) continue;
          const matches = fs.readFileSync(abs, "utf8").match(/\b(?:test|it)\s*\(/g);
          if (matches) count += matches.length;
        }
        return count;
      } catch (err) {
        console.warn("[SystemTestAnalysis] Could not count spec scenarios:", err?.message || err);
        return 0;
      }
    };
    const specScenarioCount = countScenariosFromSpecs();
    const totalExpectedScenarios = Math.max(
      1,
      specScenarioCount || (await prisma.systemScenario.count({ where: { snapshotId: jobSnapshotId } }).catch(() => 0)) || 5,
=======
    const totalExpectedScenarios = Math.max(
      1,
      (await prisma.systemScenario
        .count({ where: { snapshotId: jobSnapshotId } })
        .catch(() => 0)) || 5,
>>>>>>> Stashed changes
    );

    const pendingScenarioLogs = [];
    let lastProgressBroadcastAt = 0;
    let lastProgressBroadcastPct = 35;
    let inFlightProgressPromise = Promise.resolve();
    const PROGRESS_THROTTLE_MS = 5_000;
    let liveFrameSeq = 0;
    let lastLiveFrameAt = -Infinity;
    let liveEventSeq = 0;

    const emitLiveRunEvent = (type, payload = {}) => {
      const eventMsg = {
        snapshotId: jobSnapshotId,
        jobId,
        assessmentId: null,
        sequence: ++liveEventSeq,
        runIndex: 1,
        scenarioKey: null,
        type,
        createdAt: new Date().toISOString(),
        payloadJson: payload,
      };
<<<<<<< Updated upstream
      global.io?.to?.(`user:${job.userId}`)?.emit?.("system-run:event", eventMsg);
=======
      global.io
        ?.to?.(`user:${job.userId}`)
        ?.emit?.("system-run:event", message);
>>>>>>> Stashed changes
      if (job.projectId) {
        void deliverScopedProjectTransport({
          projectId: job.projectId,
          event: "system-run:event",
          payload: eventMsg,
        });
      }
    };

    const onLiveEvent = (safeEvent) => {
      if (!safeEvent) return;
      if (safeEvent.type === "LIVE_FRAME" && safeEvent.frame) {
        recordSystemLiveFrame({
          assessmentId: jobId,
          snapshotId: jobSnapshotId,
          runIndex: 1,
          frame: safeEvent.frame,
          url: safeEvent.url,
        });
        const now = Date.now();
        if (now - lastLiveFrameAt < 40) return;
        lastLiveFrameAt = now;
        const socketPayload = {
          snapshotId: jobSnapshotId,
          jobId,
          assessmentId: null,
          runIndex: 1,
          url: safeEvent.url,
          mime: "image/jpeg",
          frame: Buffer.from(safeEvent.frame, "base64"),
          seq: ++liveFrameSeq,
        };
        global.io
          ?.to?.(`user:${job.userId}`)
          ?.emit?.("system-run:frame", socketPayload);
        if (job.projectId) {
          void deliverScopedProjectTransport({
            projectId: job.projectId,
            event: "system-run:frame",
            payload: socketPayload,
          });
        }
        return;
      }
<<<<<<< Updated upstream
      if (["SCENARIO_STARTED", "STEP_STARTED", "STEP_ENDED", "SCENARIO_ENDED"].includes(safeEvent.type)) {
        emitLiveRunEvent(safeEvent.type, {
          testId: safeEvent.testId || null,
          title: safeEvent.title || null,
          filePath: safeEvent.filePath || null,
          testFile: safeEvent.filePath || null,
          stepTitle: safeEvent.stepTitle || null,
          stepCategory: safeEvent.stepCategory || null,
          status: safeEvent.status || null,
          durationMs: safeEvent.durationMs ?? null,
        });
      }
      if (safeEvent.type === 'SCENARIO_STARTED') {
        pendingScenarioLogs.push({
          jobId,
          level: "INFO",
          message: `Executing ${safeEvent.title || 'system scenario'}...`,
=======
      if (
        [
          "SCENARIO_STARTED",
          "STEP_STARTED",
          "STEP_ENDED",
          "SCENARIO_ENDED",
        ].includes(safeEvent.type)
      ) {
        const {
          screenshotBody: _screenshotBody,
          frame: _frame,
          ...eventPayload
        } = safeEvent;
        emitLiveAnalysisEvent(safeEvent.type, {
          ...eventPayload,
          testFile: eventPayload.testFile || eventPayload.filePath || null,
        });
      }
      if (safeEvent.type === "SCENARIO_STARTED") {
        const currentPct = Math.min(
          85,
          35 +
            Math.round((completedScenarioCount / totalExpectedScenarios) * 45),
        );
        await broadcastJobProgress(jobId, {
          progress: currentPct,
          stage: `Running scenario: ${safeEvent.title || "In progress"}`,
          message: `Executing ${safeEvent.title || "system scenario"}...`,
          userId: job.userId,
          snapshotId: jobSnapshotId,
          runner: execution.runner,
>>>>>>> Stashed changes
        });
      } else if (safeEvent.type === "SCENARIO_ENDED") {
        completedScenarioCount++;
<<<<<<< Updated upstream
        pendingScenarioLogs.push({
          jobId,
          level: "INFO",
          message: `${safeEvent.title || 'Scenario'}: ${safeEvent.status || 'finished'}`,
=======
        const currentPct = Math.min(
          85,
          35 +
            Math.round((completedScenarioCount / totalExpectedScenarios) * 45),
        );
        await broadcastJobProgress(jobId, {
          progress: currentPct,
          stage: `Completed (${completedScenarioCount}/${totalExpectedScenarios}): ${safeEvent.title || "Scenario"}`,
          message: `${safeEvent.title || "Scenario"}: ${safeEvent.status || "finished"}`,
          userId: job.userId,
          snapshotId: jobSnapshotId,
          runner: execution.runner,
>>>>>>> Stashed changes
        });
        const currentPct = Math.min(85, 35 + Math.round((completedScenarioCount / totalExpectedScenarios) * 45));
        const nowMs = Date.now();
        if (
          nowMs - lastProgressBroadcastAt >= PROGRESS_THROTTLE_MS &&
          currentPct - lastProgressBroadcastPct >= 5
        ) {
          lastProgressBroadcastAt = nowMs;
          lastProgressBroadcastPct = currentPct;
          const stageText = `Completed (${completedScenarioCount}/${totalExpectedScenarios}): ${safeEvent.title || 'Scenario'}`;
          inFlightProgressPromise = inFlightProgressPromise.then(() =>
            broadcastJobProgress(jobId, {
              progress: currentPct,
              stage: stageText,
              message: stageText,
              userId: job.userId,
              snapshotId: jobSnapshotId,
              runner: execution.runner,
            }).catch((err) => {
              console.warn("[SystemTestAnalysis] Throttled progress broadcast failed:", err?.message || err);
            }),
          );
        }
      }
    };

<<<<<<< Updated upstream
    const originalRootDir = currentProjectOperation()?.originalRootDir || job.snapshot.rootDir;
    const warmPoolKey =
      executionMode === "full" && jobSnapshotId
        ? crypto
            .createHash("sha256")
            .update(
              JSON.stringify({
                snapshotId: jobSnapshotId,
                originalRootDir,
                useDockerDb: process.env.COVAI_USE_DOCKER_DB === "true",
              }),
            )
            .digest("hex")
            .slice(0, 24)
        : undefined;

    emitLiveRunEvent("RUN_STARTED", { totalScenarios: totalExpectedScenarios });
    // A draft is run again after its failing scenarios were corrected. Starting the whole application a second time
    // takes longer than running the tests, so both runs use the same one.
    const runsTwice = Boolean(draftCandidate) && executionMode === "full" && execution.runner === "playwright" &&
      !execution.selectedTitles && !execution.headed;
    let sharedStack = null;
    const runSuite = () => runSystemTests({
      jobId,
      ...(sharedStack ? { stack: sharedStack } : {}),
      rootDir: job.snapshot.rootDir,
      execution,
      executionMode,
      warmPoolKey,
      environmentRoot: originalRootDir,
      onPreparing,
      onEvent: onLiveEvent,
      onReady: () =>
        broadcastJobProgress(jobId, {
          progress: 35,
          stage: `Executing ${execution.runner === "playwright" ? "Playwright" : "Cypress"} tests...`,
          message: `Executing ${execution.runner} tests in ${executionMode} mode...`,
          userId: job.userId,
          snapshotId: jobSnapshotId,
          runner: execution.runner,
        }),
    });
    const countPassed = (result) =>
      parseSystemTestResult({
        runner: execution.runner,
        resultPath: result.reportPath || execution.reportPath,
        startedAt,
        finishedAt: new Date(),
        rootDir: job.snapshot.rootDir,
      }).passedTests;
    let executionResult;
    try {
    if (runsTwice) {
      sharedStack = await startFullSystem({
        rootDir: job.snapshot.rootDir,
        jobId,
        onProgress: onPreparing,
        environmentRoot: originalRootDir,
        warmPoolKey,
      });
    }
    executionResult = await runSuite();
    // A generated draft can open the wrong page or use an ambiguous locator. Its first run shows
    // what is really on screen, so correct those steps once and keep the version that passes more.
    if (runsTwice && executionResult.exitCode !== 0) {
      let repaired = null;
      try {
        const passedBefore = countPassed(executionResult);
        await onPreparing(72, "Correcting scenarios that could not reach their screen");
        repaired = await repairFailedSystemDraft({
          code: draftRecord.content,
          reportPath: executionResult.reportPath,
          egressLogPath: executionResult.egressLogPath,
          context: collectSystemGenerationContext(job.snapshot.rootDir),
          model: draftCandidate.meta.model,
        });
        if (repaired) {
          fs.writeFileSync(draftCandidate.path, repaired.code, "utf8");
          completedScenarioCount = 0;
          await sharedStack.resetData?.();
          const secondResult = await runSuite();
          const passedAfter = countPassed(secondResult);
          await addJobLog(jobId, "INFO", `Corrected draft scenarios: ${passedBefore} passed before, ${passedAfter} passed after.`);
          if (passedAfter > passedBefore) {
            executionResult = secondResult;
            draftRecord.content = repaired.code;
            await stagePreparedPublication((tx) => tx.aiTest.update({
              where: { id: draftRecord.id },
              data: { content: repaired.code },
            }));
          } else {
            fs.writeFileSync(draftCandidate.path, draftRecord.content, "utf8");
          }
        }
      } catch (error) {
        // The first run is a complete result on its own.
        if (repaired) fs.writeFileSync(draftCandidate.path, draftRecord.content, "utf8");
        await addJobLog(jobId, "WARN", `Draft scenarios were not corrected: ${error.message}`);
      }
    }
    } finally {
      await sharedStack?.cleanup();
=======
    let measurementPreparation = null;
    let runRootDir = job.snapshot.rootDir;
    let runExecution = execution;
    if (executionMode === "full" && execution.runner === "playwright") {
      try {
        const sourceRoot = execution.rootDir || job.snapshot.rootDir;
        measurementWorkspace = createAssessmentWorkspace({
          rootDir: sourceRoot,
        });
        measurementWorkspace.originalRoot = sourceRoot;
        let discoveredScope = null;
        try {
          discoveredScope = discoverSystemAssessment({
            rootDir: sourceRoot,
            runner: execution.runner,
            executionMode,
          })?.coverageScope;
        } catch {
          discoveredScope = {
            frontend: {
              root: ".",
              sourceDirectory: fs.existsSync(path.join(sourceRoot, "src"))
                ? "src"
                : ".",
            },
            backend: {
              root: ".",
              sourceDirectory: fs.existsSync(path.join(sourceRoot, "src"))
                ? "src"
                : ".",
            },
          };
        }
        measurementPreparation = prepareSystemCoverage({
          workspace: measurementWorkspace,
          coverageScope: discoveredScope,
          measurementId: crypto.randomUUID(),
        });
        runRootDir = measurementWorkspace.rootDir;
        const remapPath = (p) => {
          if (!p) return p;
          const rel = path.relative(sourceRoot, p);
          return path.resolve(measurementWorkspace.rootDir, rel);
        };
        runExecution = {
          ...execution,
          rootDir: measurementWorkspace.rootDir,
          testFile: execution.testFile
            ? remapPath(execution.testFile)
            : execution.testFile,
          selectedFiles: Array.isArray(execution.selectedFiles)
            ? execution.selectedFiles.map(remapPath)
            : execution.selectedFiles,
        };
        if (systemDraftState) {
          restoreSystemDraftTestsForRun(systemDraftState);
          systemDraftState = null;
        }
      } catch (prepErr) {
        console.warn(
          `[SystemTestAnalysisJob ${jobId}] Coverage instrumentation skipped:`,
          prepErr?.message || prepErr,
        );
        try {
          measurementWorkspace?.release?.();
        } catch {}
        measurementWorkspace = null;
        measurementPreparation = null;
        runRootDir = job.snapshot.rootDir;
        runExecution = execution;
      }
    }

    let executionResult;
    let measuredSystemCoverage = null;
    executionResult = await withProjectDependencyCache(() =>
      runSystemTests({
        jobId,
        rootDir: runRootDir,
        execution: runExecution,
        executionMode,
        measurementPreparation,
        onPreparing,
        onEvent: onLiveEvent,
        onReady: () =>
          broadcastJobProgress(jobId, {
            progress: 35,
            stage: `Executing ${execution.runner === "playwright" ? "Playwright" : "Cypress"} tests...`,
            message: `Executing ${execution.runner} tests in ${executionMode} mode...`,
            userId: job.userId,
            snapshotId: jobSnapshotId,
            runner: execution.runner,
          }),
      }),
    );
    if (measurementPreparation) {
      try {
        const runtimeArtifacts = readRuntimeCoverage(measurementPreparation);
        measuredSystemCoverage = collectSystemCoverage({
          preparation: measurementPreparation,
          runtimeArtifacts,
        });
      } catch (collectErr) {
        console.warn(
          `[SystemTestAnalysisJob ${jobId}] Runtime coverage collect skipped:`,
          collectErr?.message || collectErr,
        );
      }
>>>>>>> Stashed changes
    }
    const finishedAt = new Date();
    await inFlightProgressPromise;
    if (pendingScenarioLogs.length > 0 && typeof prisma.jobLog?.createMany === "function") {
      await prisma.jobLog.createMany({ data: pendingScenarioLogs }).catch((err) => {
        console.warn("[SystemTestAnalysis] Batched scenario log write failed:", err?.message || err);
      });
    }

    await broadcastJobProgress(jobId, {
      progress: 70,
      stage: "Parsing results...",
      message: "Parsing system test execution results and scenarios...",
      userId: job.userId,
      snapshotId: jobSnapshotId,
      runner: execution.runner,
    });

    const reportPath =
      executionResult.reportPath ||
      runExecution.reportPath ||
      execution.reportPath;
    const mappingFile =
      reportPath && path.join(path.dirname(reportPath), "source-map.json");
    const runnerPrefix = path
      .relative(job.snapshot.rootDir, execution.rootDir || job.snapshot.rootDir)
      .replaceAll("\\", "/");
    const sourceMap =
      mappingFile && fs.existsSync(mappingFile)
        ? Object.fromEntries(
            Object.entries(
              JSON.parse(fs.readFileSync(mappingFile, "utf8")),
            ).map(([copy, original]) => [
              copy,
              path.posix.join(runnerPrefix, original),
            ]),
          )
        : null;
    const testRun = parseSystemTestResult({
      runner: execution.runner,
      resultPath: reportPath,
      startedAt,
      finishedAt,
      rootDir: runRootDir,
    });
    emitLiveAnalysisEvent("RUN_ENDED", {
      status: testRun?.status || "COMPLETED",
    });
<<<<<<< Updated upstream
    emitLiveRunEvent("RUN_ENDED", {
      status: testRun.status,
      totalScenarios: testRun.totalTests,
    });
=======
>>>>>>> Stashed changes
    if (sourceMap) {
      for (const scenario of testRun.scenarios || []) {
        scenario.testFile = mapSystemExecutionCopyPath(
          scenario.testFile,
          sourceMap,
        );
      }
    }
    if (executionResult.exitCode !== 0 && testRun.status === "PASSED") {
      throw new ServiceError(
        `System test runner exited with code ${executionResult.exitCode} despite a passing report`,
        422,
      );
    }

    let harvestedContext = {};
    try {
      harvestedContext = collectSystemGenerationContext(job.snapshot.rootDir);
    } catch (_) {}

    const systemCoverage = calculateSystemCoverage({
      rootDir: job.snapshot.rootDir,
      coverageDir: execution.coverageDir,
      scenarios: testRun.scenarios || [],
      testFiles: [execution.testFile].filter(Boolean),
      harvestedContext,
      measurement: measuredSystemCoverage,
    });

    const { scenarios = [] } = testRun;
<<<<<<< Updated upstream
    // Prepare scenario rows and store screenshots outside the DB transaction.
    const preparedScenarioRows = scenarios.map((s) => ({
      title: s.title,
      suiteName: s.suiteName || null,
      status: s.status,
      durationMs: s.durationMs ?? null,
      ...(s.executionDetails ? { executionDetails: remapExecutionLocations(s.executionDetails, job.snapshot.rootDir, sourceMap || {}) } : {}),
      failureMessages: s.failureMessages || [],
      testFile: s.testFile || null,
      screenshotPath: storeScenarioScreenshot({
        rootDir: originalRootDir,
        source:
          typeof s.screenshotSource === "string" && fs.existsSync(s.screenshotSource)
            ? {
                body: fs
                  .readFileSync(
                    containedPath(
                      job.snapshot.rootDir,
                      path.relative(job.snapshot.rootDir, s.screenshotSource),
                    ),
                  )
                  .toString("base64"),
              }
            : s.screenshotSource,
        runKey: crypto.randomUUID(),
      }),
      failureStep: s.failureStep || null,
      failureCategory: s.failureCategory || null,
      failureCodeSnippet: s.failureCodeSnippet || null,
      domSnapshot: s.domSnapshot || null,
      coverageLinesPct:
        systemCoverage.scenarioContributions?.[s.title]?.linesPct ||
        null,
      coverageBranchesPct:
        systemCoverage.scenarioContributions?.[s.title]
          ?.branchesPct || null,
    }));

    const plannedTestRunId = currentProjectOperation()?.preparedPublications ? crypto.randomUUID() : undefined;
    const createdTestRun = await stagePreparedValue(async (tx) => {
      const canBatchScenarios = typeof tx.testScenario?.createMany === "function";
      const runRecord = await tx.testRun.create({
        data: {
          ...(plannedTestRunId ? {id:plannedTestRunId} : {}),
          snapshotId: job.snapshotId,
          type: testTypeFor(execution.runner),
          executionMode,
          // Persist schema fields explicitly; parser metrics also include derived UI values.
          totalTests: testRun.totalTests,
          passedTests: testRun.passedTests,
          failedTests: testRun.failedTests,
          flakyTests: testRun.flakyTests,
          skippedTests: testRun.skippedTests,
          durationMs: testRun.durationMs,
          status: testRun.status,
          startedAt: testRun.startedAt,
          finishedAt: testRun.finishedAt,
          coverageLinesPct: systemCoverage.summary.linesPct,
          coverageBranchesPct: systemCoverage.summary.branchesPct,
          coverageStatementsPct: systemCoverage.summary.statementsPct,
          coverageFunctionsPct: systemCoverage.summary.functionsPct,
          ...(!canBatchScenarios && preparedScenarioRows.length > 0
            ? { scenarios: { create: preparedScenarioRows } }
            : {}),
        },
        ...(canBatchScenarios ? { select: { id: true } } : {}),
      });
      if (canBatchScenarios && preparedScenarioRows.length > 0 && runRecord?.id) {
        await tx.testScenario.createMany({
          data: preparedScenarioRows.map((row) => ({ ...row, testRunId: runRecord.id })),
        });
      }
      return runRecord;
    }, { id: plannedTestRunId });
=======
    // Preload screenshots eagerly while measurementWorkspace is still mounted;
    // finally { measurementWorkspace.release() } deletes temp paths before flushPreparedPublications runs.
    const preparedScenarios = scenarios.map((s) => ({
      ...s,
      preloadedScreenshot: preloadScenarioScreenshotSource(s.screenshotSource),
      screenshotRunKey: crypto.randomUUID(),
    }));
    const plannedTestRunId = currentProjectOperation()?.preparedPublications
      ? crypto.randomUUID()
      : undefined;
    const createdTestRun = await stagePreparedValue(
      (tx) =>
        tx.testRun.create({
          data: {
            ...(plannedTestRunId ? { id: plannedTestRunId } : {}),
            snapshotId: job.snapshotId,
            type: testTypeFor(execution.runner),
            executionMode,
            // Persist schema fields explicitly; parser metrics also include derived UI values.
            totalTests: testRun.totalTests,
            passedTests: testRun.passedTests,
            failedTests: testRun.failedTests,
            flakyTests: testRun.flakyTests,
            skippedTests: testRun.skippedTests,
            durationMs: testRun.durationMs,
            status: testRun.status,
            startedAt: testRun.startedAt,
            finishedAt: testRun.finishedAt,
            coverageLinesPct: systemCoverage.summary.linesPct,
            coverageBranchesPct: systemCoverage.summary.branchesPct,
            coverageStatementsPct: systemCoverage.summary.statementsPct,
            coverageFunctionsPct: systemCoverage.summary.functionsPct,
            ...(measuredSystemCoverage
              ? { systemMeasurement: redactDeep(measuredSystemCoverage) }
              : {}),
            ...(preparedScenarios.length > 0
              ? {
                  scenarios: {
                    create: preparedScenarios.map((s) => ({
                      title: s.title,
                      suiteName: s.suiteName || null,
                      status: s.status,
                      durationMs: s.durationMs ?? null,
                      ...(s.executionDetails
                        ? {
                            executionDetails: remapExecutionLocations(
                              s.executionDetails,
                              runRootDir,
                              sourceMap || {},
                            ),
                          }
                        : {}),
                      failureMessages: s.failureMessages || [],
                      testFile: s.testFile || null,
                      screenshotPath: storeScenarioScreenshot({
                        rootDir: job.snapshot.rootDir,
                        source: s.preloadedScreenshot,
                        runKey: s.screenshotRunKey,
                      }),
                      failureStep: s.failureStep || null,
                      failureCategory: s.failureCategory || null,
                      failureCodeSnippet: s.failureCodeSnippet || null,
                      domSnapshot: s.domSnapshot || null,
                      coverageLinesPct:
                        systemCoverage.scenarioContributions?.[s.title]
                          ?.linesPct || null,
                      coverageBranchesPct:
                        systemCoverage.scenarioContributions?.[s.title]
                          ?.branchesPct || null,
                    })),
                  },
                }
              : {}),
          },
        }),
      { id: plannedTestRunId },
    );
>>>>>>> Stashed changes

    if (
      prisma.systemTestFile &&
      createdTestRun?.id &&
      Array.isArray(systemCoverage.fileBreakdown) &&
      systemCoverage.fileBreakdown.length > 0
    ) {
<<<<<<< Updated upstream
      const fileRows = systemCoverage.fileBreakdown.map((fileItem) => ({
        testRunId: createdTestRun.id,
        filePath: fileItem.filePath,
        suiteCount: fileItem.suiteCount,
        scenarioCount: fileItem.scenarioCount,
        status: fileItem.status,
        durationMs: fileItem.durationMs,
        coverageLinesPct: fileItem.coverageLinesPct,
      }));
      try {
        await stagePreparedPublication(async (tx) => {
          if (typeof tx.systemTestFile?.createMany === "function") {
            await tx.systemTestFile.createMany({ data: fileRows });
          } else {
            for (const row of fileRows) {
              await tx.systemTestFile.create({ data: row });
            }
          }
        });
      } catch (err) {
        console.warn("[SystemTestAnalysis] systemTestFile persistence warning:", err?.message || err);
=======
      for (const fileItem of systemCoverage.fileBreakdown) {
        try {
          await stagePreparedPublication((tx) =>
            tx.systemTestFile.create({
              data: {
                testRunId: createdTestRun.id,
                filePath: fileItem.filePath,
                suiteCount: fileItem.suiteCount,
                scenarioCount: fileItem.scenarioCount,
                status: fileItem.status,
                durationMs: fileItem.durationMs,
                coverageLinesPct: fileItem.coverageLinesPct,
              },
            }),
          );
        } catch (_) {}
>>>>>>> Stashed changes
      }
    }

    await broadcastJobProgress(jobId, {
      progress: 85,
      stage: "Finalizing evidence...",
      message:
        "System results recorded. Source coverage requires run-specific instrumentation.",
      userId: job.userId,
      snapshotId: jobSnapshotId,
      runner: execution.runner,
    });

    const coverage = await persistCoverageIfPresent({
      job,
      coverageDir: execution.coverageDir,
      startedAt,
      rootDir: job.snapshot.rootDir,
      jobId,
    });
    const result = {
      runner: execution.runner,
      exitCode: executionResult.exitCode,
      skippedFiles,
      testRun: {
        ...testRun,
        coverage: systemCoverage.summary,
      },
      coverage: systemCoverage.summary,
      ...coverage,
    };

    if (draftRecord) {
      const projectState = await prisma.project.findUnique({
        where: { id: job.projectId },
        select: { workspaceRevision: true },
      });
      const requirement = await prisma.systemRequirementRevision.findFirst({
        where: { snapshotId: job.snapshotId, status: "CONFIRMED" },
        orderBy: { revisionNumber: "desc" },
        select: { id: true },
      });
      const passed =
        testRun.status === "PASSED" &&
        Number(testRun.failedTests || 0) === 0 &&
        Number(executionResult.exitCode || 0) === 0;
      let draftMeta = {};
      try {
        draftMeta = JSON.parse(draftRecord.metaJson || "{}");
      } catch (error) {
        console.warn(
          `[SystemTestAnalysisJob ${jobId}] Could not parse draft metadata after run:`,
          error?.message || error,
        );
      }
      let draftContent = draftRecord.content;
      if (testRun.failedTests > 0 && execution.runner === "playwright" && executionMode === "full" && !execution.selectedTitles) {
        try {
          const kept = withholdUnreachedScenarios({
            code: draftContent,
            meta: draftMeta,
            reportPath,
            egressLogPath: executionResult.egressLogPath,
          });
          draftMeta = kept.meta;
          draftContent = kept.code;
          for (const { title, error } of kept.withheld) {
            await addJobLog(jobId, "WARN", `Left out of the draft, it never reached its screen: ${title} (${error})`);
          }
        } catch (error) {
          await addJobLog(jobId, "WARN", `Could not separate the scenarios that never reached their screen: ${error.message}`);
        }
      }
      draftMeta.runtimeVerification = {
        status: passed ? "PASSED" : "FAILED",
        jobId,
        sourceHash: draftCandidateBaseline?.sourceHash || null,
        suiteHash: draftCandidateBaseline?.suiteHash || null,
        workspaceRevision: projectState?.workspaceRevision ?? null,
        requirementRevisionId: requirement?.id || null,
        passedTests: testRun.passedTests,
        failedTests: testRun.failedTests,
        coverage: systemCoverage.summary,
        completedAt: new Date().toISOString(),
      };
<<<<<<< Updated upstream
      await stagePreparedPublication((tx) => tx.aiTest.update({
        where: { id: draftRecord.id },
        data: { content: draftContent, metaJson: JSON.stringify(draftMeta) },
      }));
=======
      await stagePreparedPublication((tx) =>
        tx.aiTest.update({
          where: { id: draftRecord.id },
          data: { metaJson: JSON.stringify(draftMeta) },
        }),
      );
>>>>>>> Stashed changes
    }

    if (testRun.status === "FAILED") {
      await addJobLog(
        jobId,
        "WARN",
        `System tests finished with ${testRun.failedTests} failed, ${testRun.flakyTests || 0} flaky, ${testRun.passedTests} passed test(s).`,
      );
    } else {
      await addJobLog(
        jobId,
        "INFO",
        `System tests finished successfully: ${testRun.passedTests} passed, ${testRun.flakyTests || 0} flaky test(s)${skippedFiles.length ? `; skipped ${skippedFiles.length} frontend-only spec${skippedFiles.length === 1 ? "" : "s"}` : ""}.`,
      );
    }

    if (systemDraftState) {
      restoreSystemDraftTestsForRun(systemDraftState);
      systemDraftState = null;
    }
    await addJobLog(
      jobId,
      "INFO",
      "System test analysis completed successfully.",
    );
    await markJobSuccess(jobId, result);
    const notifyCompletion = async () => {
      try {
        const { invalidateCoverageCache } =
          await import("../controllers/coverage.controller.js");
        invalidateCoverageCache(jobSnapshotId);
      } catch (_) {}
      try {
        const { clearUnifiedDashboardCache } =
          await import("./unifiedQualityDashboard.service.js");
        clearUnifiedDashboardCache(jobSnapshotId);
      } catch (_) {}
      try {
        const { invalidatePortfolioCache } =
          await import("./portfolioDashboard.service.js");
        invalidatePortfolioCache(job.userId);
      } catch (_) {}
      // Broadcast terminal completion only after preparedPublications commit TestRun to Postgres
      // so client refetches never observe an empty summary right after receiving SUCCESS.
      await broadcastJobProgress(jobId, {
        progress: 100,
        stage: "Completed",
        message: "System test analysis completed successfully.",
        status: "SUCCESS",
        userId: job.userId,
        snapshotId: jobSnapshotId,
        runner: execution.runner,
      });
    };
    if (currentProjectOperation()?.preparedPublications) {
      deferPreparedCommit(notifyCompletion);
    } else {
      await notifyCompletion();
    }

    return result;
  } catch (error) {
    if (systemDraftState) {
      try {
        restoreSystemDraftTestsForRun(systemDraftState);
        systemDraftState = null;
      } catch (cleanupError) {
        console.warn(
          `[SystemTestAnalysisJob ${jobId}] Failed to clean draft candidate:`,
          cleanupError?.message || cleanupError,
        );
      }
    }
    try {
      await addJobLog(
        jobId,
        "ERROR",
        `System test analysis failed: ${error.message}`,
      );
    } catch {
      // Preserve the original execution error when log persistence is unavailable.
    }
    await failOnce(jobId, error);
    await broadcastJobProgress(jobId, {
      progress: 100,
      stage: "Failed",
      message: `System test analysis failed: ${error.message}`,
      status: "FAILED",
      userId: jobOwnerId,
      snapshotId: jobSnapshotId,
    });
    throw error;
  } finally {
    if (systemDraftState) {
      try {
        restoreSystemDraftTestsForRun(systemDraftState);
        systemDraftState = null;
      } catch (cleanupError) {
        console.warn(
          `[SystemTestAnalysisJob ${jobId}] Failed to clean draft candidate:`,
          cleanupError?.message || cleanupError,
        );
      }
    }
    try {
      measurementWorkspace?.release?.();
    } catch {}
  }
};
