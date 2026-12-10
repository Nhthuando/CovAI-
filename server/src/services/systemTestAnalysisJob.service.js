import fs from "fs";
import path from "path";
import prisma from "../config/prisma.js";
import { currentProjectOperation,operationSnapshot,stagePreparedPublication,stagePreparedValue } from "./projectOperationWorkspace.service.js";
import { deliverScopedProjectTransport } from "./projectSubscription.service.js";
import { recordSystemLiveFrame } from "./systemLiveEvent.service.js";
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
import { parseSystemTestResult } from "./systemTestResultParser.service.js";
import { mapSystemExecutionCopyPath, storeScenarioScreenshot } from "./systemTestEvidence.service.js";
import { remapExecutionLocations } from "./systemTestExecutionDetails.service.js";
import { calculateSystemCoverage } from "./systemCoverageEngine.service.js";
import { collectSystemGenerationContext } from "./systemGenerationContext.service.js";
import crypto from "node:crypto";
import {prepareFullSystemExecution,resolveSystemTestFile} from './fullSystemExecutionPreparation.service.js';
import { resolveSnapshotRootDir } from "../utils/snapshotWorkspace.js";
import { captureSystemSuiteManifest, suiteDigest } from "./systemSuiteManifest.service.js";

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
    if (progress !== undefined) {
      try {
        const p = updateJobProgress(jobId, progress);
        if (p && typeof p.catch === "function") await p.catch(() => { });
      } catch (_) { }
    }
    if (message) {
      try {
        const l = addJobLog(jobId, "INFO", message);
        if (l && typeof l.catch === "function") await l.catch(() => { });
      } catch (_) { }
    }
    if (global.io) {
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
        import("./dashboardEvents.service.js").then(({ emitDashboardJobProgress, emitDashboardRunStatus }) => {
          if (progress !== undefined) {
            emitDashboardJobProgress(null, { snapshotId, jobId, pillar: "system", progress, stage: stage || message }).catch(() => {});
          }
          if (status) {
            emitDashboardRunStatus(null, { snapshotId, jobId, pillar: "system", status }).catch(() => {});
          }
        }).catch(() => {});
      } catch (_) {}
    }
  } catch (err) {
    console.warn(`[broadcastJobProgress] Error for job ${jobId}:`, err.message);
  }
};

export const processSystemTestAnalysisJob = async (jobId) => {
  let jobOwnerId = null;
  let jobSnapshotId = null;
  let draftCandidate = null;
  let draftCandidateBaseline = null;
  let draftRecord = null;
  try {
    await markJobRunning(jobId);
    const job = await getJobById(jobId);
    if (currentProjectOperation()?.snapshotId === job?.snapshotId) {
      job.snapshot = operationSnapshot(job.snapshot);
    }
    if (job?.snapshot?.rootDir) {
      job.snapshot.rootDir =
        resolveSnapshotRootDir(job.snapshot.rootDir) || job.snapshot.rootDir;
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
    const executionMode =
      payload.executionMode ||
      "frontend";
    if (!["full", "frontend"].includes(executionMode)) {
      throw new ServiceError(
        "System Test supports 'frontend' or 'full' execution mode only",
        400,
      );
    }
    if (payload.draftId) {
      draftRecord = await prisma.aiTest.findFirst({
        where: { id: String(payload.draftId), snapshotId: job.snapshotId, status: "DRAFT" },
        select: { id: true, filePath: true, content: true, metaJson: true },
      });
      if (!draftRecord) {
        throw new ServiceError("The selected System Test draft is no longer available.", 409);
      }
      if (payload.expectedCandidateHash && suiteDigest(draftRecord.content) !== payload.expectedCandidateHash) {
        throw new ServiceError("The selected System Test draft changed. Reload the draft and run it again.", 409);
      }
      let draftMeta;
      try {
        draftMeta = JSON.parse(draftRecord.metaJson || "{}");
      } catch (error) {
        throw new ServiceError("The selected System Test draft metadata is invalid.", 422);
      }
      if (draftMeta.kind !== "SYSTEM_GENERATION_DRAFT") {
        throw new ServiceError("The selected file is not a System Test generation draft.", 409);
      }
      const candidateRoot = path.resolve(job.snapshot.rootDir);
      const candidatePath = path.resolve(candidateRoot, String(draftRecord.filePath || ""));
      const relativeCandidate = path.relative(candidateRoot, candidatePath);
      if (!relativeCandidate || relativeCandidate === ".." || relativeCandidate.startsWith(`..${path.sep}`) || path.isAbsolute(relativeCandidate)) {
        throw new ServiceError("The selected System Test draft path is invalid.", 422);
      }
      draftCandidateBaseline = await captureSystemSuiteManifest({ rootDir: job.snapshot.rootDir });
      draftCandidate = {
        path: candidatePath,
        existed: fs.existsSync(candidatePath),
        originalContent: fs.existsSync(candidatePath) ? fs.readFileSync(candidatePath, "utf8") : null,
        meta: draftMeta,
      };
      fs.mkdirSync(path.dirname(candidatePath), { recursive: true });
      fs.writeFileSync(candidatePath, draftRecord.content, "utf8");
      if (!payload.testFile && (!Array.isArray(payload.selectedFiles) || payload.selectedFiles.length === 0)) {
        payload.selectedFiles = [draftRecord.filePath];
      }
    }
    let execution;
    try {
      execution = resolveSystemTestExecution({rootDir:job.snapshot.rootDir,runner:payload.runner ?? null});
    } catch(error) {
      if(executionMode !== 'full' || (payload.runner && payload.runner !== 'playwright') || !/No executable/.test(error.message)) throw error;
      execution={runner:'playwright',rootDir:job.snapshot.rootDir,testDirectory:'tests/system',coverageDir:path.join(job.snapshot.rootDir,'.covai-system-test/coverage'),reportDirectory:path.join(job.snapshot.rootDir,'.covai-system-test')};
    }

    if (payload.testFile) {
      execution.testFile = resolveSystemTestFile(job.snapshot.rootDir, execution.rootDir || job.snapshot.rootDir, payload.testFile);
      if (execution.runner === "cypress" && !execution.command.includes("--spec")) {
        const redirection = execution.command.indexOf(" > ");
        const specArg = ` --spec "${payload.testFile}"`;
        execution.command = redirection < 0
          ? execution.command + specArg
          : execution.command.slice(0, redirection) + specArg + execution.command.slice(redirection);
      }
    }
    if (Array.isArray(payload.selectedFiles) && payload.selectedFiles.length > 0) {
      execution.selectedFiles = payload.selectedFiles.map((f) =>
        resolveSystemTestFile(job.snapshot.rootDir, execution.rootDir || job.snapshot.rootDir, f),
      );
      if (!execution.testFile && execution.selectedFiles.length === 1) {
        execution.testFile = execution.selectedFiles[0];
      }
    }
    if (Array.isArray(payload.selectedTitles) && payload.selectedTitles.length > 0) {
      execution.selectedTitles = payload.selectedTitles;
    }
    if (payload.headed) {
      execution.headed = true;
    }
    if (payload.watch === true) {
      execution.watch = true;
    }

    await broadcastJobProgress(jobId, {
      progress: 15,
      stage: "Starting AUT server...",
      message: `Selected ${execution.runner} system-test runner. Starting AUT server...`,
      userId: job.userId,
      snapshotId: jobSnapshotId,
      runner: execution.runner,
    });
    const onPreparing = (progress,message) => broadcastJobProgress(jobId,{progress,stage:'Preparing System Test',message,userId:job.userId,snapshotId:jobSnapshotId,runner:execution.runner});
    let skippedFiles = [];
    if(executionMode === 'full' && execution.runner === 'playwright') {
      const { scanSystemTestFiles } = await import('../utils/testFileParser.js');
      const scanResult = scanSystemTestFiles(job.snapshot.rootDir);
      const totalSpecs = (scanResult.playwrightFiles?.length || 0) + (scanResult.cypressFiles?.length || 0);
      if (totalSpecs === 0 && !payload?.allowAutoGenerate) {
        throw new ServiceError("No system E2E test files or approved scenarios found. Please generate scenarios in System Test Workspace first.", 422);
      }
      const prepared=await prepareFullSystemExecution({rootDir:job.snapshot.rootDir,execution,jobId,onProgress:onPreparing});
      execution=prepared.execution;
      skippedFiles = prepared.skippedFiles || [];
      if(prepared.generated) await stagePreparedPublication(tx=>tx.aiTest.create({data:{projectId:job.projectId,snapshotId:job.snapshotId,filePath:prepared.generated.filePath,content:prepared.generated.code,mode:'PLAYWRIGHT_E2E',status:'VERIFIED',metaJson:JSON.stringify({executionMode:'full',verificationRuns:prepared.generated.verificationRuns,attempts:prepared.generated.attempts,contextHash:prepared.generated.contextHash,quality:prepared.generated.quality})}}));
    }

    const startedAt = new Date();
    let completedScenarioCount = 0;
    const totalExpectedScenarios = Math.max(1, (await prisma.systemScenario.count({ where: { snapshotId: jobSnapshotId } }).catch(() => 0)) || 5);

    let liveSequence = 0;
    let liveFrameSeq = 0;
    let lastLiveFrameAt = -Infinity;
    const emitLiveAnalysisEvent = (type, payload = {}) => {
      liveSequence += 1;
      const message = {
        snapshotId: jobSnapshotId,
        assessmentId: null,
        jobId,
        sequence: liveSequence,
        runIndex: 1,
        type,
        payloadJson: payload,
        createdAt: new Date(),
      };
      global.io?.to?.(`user:${job.userId}`)?.emit?.("system-run:event", message);
      if (job.projectId) {
        void deliverScopedProjectTransport({
          projectId: job.projectId,
          event: "system-run:event",
          payload: message,
        });
      }
    };

    emitLiveAnalysisEvent("RUN_STARTED");

    const onLiveEvent = async (safeEvent) => {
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
          assessmentId: null,
          jobId,
          runIndex: 1,
          url: safeEvent.url,
          mime: "image/jpeg",
          frame: Buffer.from(safeEvent.frame, "base64"),
          seq: ++liveFrameSeq,
        };
        global.io?.to?.(`user:${job.userId}`)?.emit?.("system-run:frame", socketPayload);
        if (job.projectId) {
          void deliverScopedProjectTransport({
            projectId: job.projectId,
            event: "system-run:frame",
            payload: socketPayload,
          });
        }
        return;
      }
      if (["SCENARIO_STARTED", "STEP_STARTED", "STEP_ENDED", "SCENARIO_ENDED"].includes(safeEvent.type)) {
        const { screenshotBody: _screenshotBody, frame: _frame, ...eventPayload } = safeEvent;
        emitLiveAnalysisEvent(safeEvent.type, {
          ...eventPayload,
          testFile: eventPayload.testFile || eventPayload.filePath || null,
        });
      }
      if (safeEvent.type === 'SCENARIO_STARTED') {
        const currentPct = Math.min(85, 35 + Math.round((completedScenarioCount / totalExpectedScenarios) * 45));
        await broadcastJobProgress(jobId, {
          progress: currentPct,
          stage: `Running scenario: ${safeEvent.title || 'In progress'}`,
          message: `Executing ${safeEvent.title || 'system scenario'}...`,
          userId: job.userId,
          snapshotId: jobSnapshotId,
          runner: execution.runner,
        });
      } else if (safeEvent.type === 'SCENARIO_ENDED') {
        completedScenarioCount++;
        const currentPct = Math.min(85, 35 + Math.round((completedScenarioCount / totalExpectedScenarios) * 45));
        await broadcastJobProgress(jobId, {
          progress: currentPct,
          stage: `Completed (${completedScenarioCount}/${totalExpectedScenarios}): ${safeEvent.title || 'Scenario'}`,
          message: `${safeEvent.title || 'Scenario'}: ${safeEvent.status || 'finished'}`,
          userId: job.userId,
          snapshotId: jobSnapshotId,
          runner: execution.runner,
        });
      }
    };

    const executionResult = await runSystemTests({
      jobId,
      rootDir: job.snapshot.rootDir,
      execution,
      executionMode,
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
    const finishedAt = new Date();

    await broadcastJobProgress(jobId, {
      progress: 70,
      stage: "Parsing results...",
      message: "Parsing system test execution results and scenarios...",
      userId: job.userId,
      snapshotId: jobSnapshotId,
      runner: execution.runner,
    });

    const reportPath = executionResult.reportPath || execution.reportPath;
    const mappingFile = reportPath && path.join(path.dirname(reportPath), 'source-map.json');
    const runnerPrefix = path.relative(job.snapshot.rootDir, execution.rootDir || job.snapshot.rootDir).replaceAll('\\', '/');
    const sourceMap = mappingFile && fs.existsSync(mappingFile)
      ? Object.fromEntries(Object.entries(JSON.parse(fs.readFileSync(mappingFile, 'utf8')))
        .map(([copy, original]) => [copy, path.posix.join(runnerPrefix, original)]))
      : null;
    const testRun = parseSystemTestResult({
      runner: execution.runner,
      resultPath: reportPath,
      startedAt,
      finishedAt,
      rootDir: job.snapshot.rootDir,
    });
    emitLiveAnalysisEvent("RUN_ENDED", { status: testRun?.status || "COMPLETED" });
    if (sourceMap) {
      for (const scenario of testRun.scenarios || []) {
        scenario.testFile = mapSystemExecutionCopyPath(scenario.testFile, sourceMap);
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
    } catch (_) { }

    const systemCoverage = calculateSystemCoverage({
      rootDir: job.snapshot.rootDir,
      coverageDir: execution.coverageDir,
      scenarios: testRun.scenarios || [],
      testFiles: [execution.testFile].filter(Boolean),
      harvestedContext,
    });

    const { scenarios = [] } = testRun;
    const plannedTestRunId = currentProjectOperation()?.preparedPublications ? crypto.randomUUID() : undefined;
    const createdTestRun = await stagePreparedValue(tx=>tx.testRun.create({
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
        ...(scenarios.length > 0
          ? {
            scenarios: {
              create: scenarios.map((s) => ({
                title: s.title,
                suiteName: s.suiteName || null,
                status: s.status,
                durationMs: s.durationMs ?? null,
                ...(s.executionDetails ? { executionDetails: remapExecutionLocations(s.executionDetails, job.snapshot.rootDir, sourceMap || {}) } : {}),
                failureMessages: s.failureMessages || [],
                testFile: s.testFile || null,
                screenshotPath: storeScenarioScreenshot({
                  rootDir: job.snapshot.rootDir,
                  source: s.screenshotSource,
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
              })),
            },
          }
          : {}),
      },
    }),{id:plannedTestRunId});

    if (
      prisma.systemTestFile &&
      createdTestRun?.id &&
      Array.isArray(systemCoverage.fileBreakdown)
    ) {
      for (const fileItem of systemCoverage.fileBreakdown) {
        try {
          await stagePreparedPublication(tx=>tx.systemTestFile.create({
            data: {
              testRunId: createdTestRun.id,
              filePath: fileItem.filePath,
              suiteCount: fileItem.suiteCount,
              scenarioCount: fileItem.scenarioCount,
              status: fileItem.status,
              durationMs: fileItem.durationMs,
              coverageLinesPct: fileItem.coverageLinesPct,
            },
          }));
        } catch (_) { }
      }
    }

    await broadcastJobProgress(jobId, {
      progress: 85,
      stage: "Finalizing evidence...",
      message: "System results recorded. Source coverage requires run-specific instrumentation.",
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
      const passed = testRun.status === "PASSED" &&
        Number(testRun.failedTests || 0) === 0 &&
        Number(executionResult.exitCode || 0) === 0;
      let draftMeta = {};
      try {
        draftMeta = JSON.parse(draftRecord.metaJson || "{}");
      } catch (error) {
        console.warn(`[SystemTestAnalysisJob ${jobId}] Could not parse draft metadata after run:`, error?.message || error);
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
      await stagePreparedPublication((tx) => tx.aiTest.update({
        where: { id: draftRecord.id },
        data: { metaJson: JSON.stringify(draftMeta) },
      }));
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
        `System tests finished successfully: ${testRun.passedTests} passed, ${testRun.flakyTests || 0} flaky test(s)${skippedFiles.length ? `; skipped ${skippedFiles.length} frontend-only spec${skippedFiles.length === 1 ? '' : 's'}` : ''}.`,
      );
    }

    if (draftCandidate) {
      if (draftCandidate.existed) fs.writeFileSync(draftCandidate.path, draftCandidate.originalContent, "utf8");
      else if (fs.existsSync(draftCandidate.path)) fs.rmSync(draftCandidate.path, { force: true });
      draftCandidate = null;
    }
    await markJobSuccess(jobId, result);
    try {
      const { invalidateCoverageCache } = await import("../controllers/coverage.controller.js");
      invalidateCoverageCache(jobSnapshotId);
    } catch (_) { }
    await broadcastJobProgress(jobId, {
      progress: 100,
      stage: "Completed",
      message: "System test analysis completed successfully.",
      status: "SUCCESS",
      userId: job.userId,
      snapshotId: jobSnapshotId,
      runner: execution.runner,
    });

    return result;
  } catch (error) {
    if (draftCandidate) {
      try {
        if (draftCandidate.existed) fs.writeFileSync(draftCandidate.path, draftCandidate.originalContent, "utf8");
        else if (fs.existsSync(draftCandidate.path)) fs.rmSync(draftCandidate.path, { force: true });
      } catch (cleanupError) {
        console.warn(`[SystemTestAnalysisJob ${jobId}] Failed to clean draft candidate:`, cleanupError?.message || cleanupError);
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
    await broadcastJobProgress(jobId, {
      progress: 100,
      stage: "Failed",
      message: `System test analysis failed: ${error.message}`,
      status: "FAILED",
      userId: jobOwnerId,
      snapshotId: jobSnapshotId,
    });
    await failOnce(jobId, error);
    throw error;
  }
};
