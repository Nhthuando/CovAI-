import fs from "fs";
import path from "path";
import prisma from "../config/prisma.js";
import { ServiceError } from "../utils/serviceError.js";
import { getJobById, addJobLog } from "./job.service.js";
import { updateJobStatus } from "./jobUpdate.service.js";
import { buildAiPayload } from "./aiContextBuilder.service.js";
import { buildFinalPrompt, buildPlaywrightPrompt } from "./aiPromptBuilder.service.js";
import { buildCypressPrompt } from "./cypressPromptBuilder.service.js";
import { buildSupertestPrompt, detectBackendSubdir } from "./supertestPromptBuilder.service.js";
import { generateText } from "./gemini.service.js";
import { withGeminiFeature } from './geminiRouting.service.js';
import { createThrottledBusyNotifier, withAiBusyNotifier } from './geminiPool.service.js';
import { processAiSuggestions } from "./aiSuggestionParser.service.js";
import { processSkeletonTests } from "./skeletonPostProcessor.service.js";
import { processFullTests } from "./fullTestsPostProcessor.service.js";
import { processCypressTests } from "./cypressPostProcessor.service.js";
import { processSupertestTests } from "./supertestPostProcessor.service.js";
import { notificationService } from "./notification.service.js";
import { invalidateEndpointCache, discoverProjectIntegrationTests } from "./integrationWorkspace.service.js";
import { extractTestRequests } from "./testSourceParser.service.js";
import { saveAiTestsToFilesystem, removeAiTestsFromFilesystem } from "./aiTestStorage.service.js";
import crypto from "crypto";
import { validateGeneratedTestCode } from "../validators/aiTestCode.validator.js";
import { formatSystemTestFailure } from "../utils/systemTestFailure.js";
import { dockerRunner } from "./dockerRunner.service.js";
import { ensurePlaywrightPrerequisites, resolvePlaywrightCommand, runSystemTests } from "./systemTestRunner.service.js";
import { validateFullSystemTest } from "./systemTestEvidence.service.js";
import { generateVerifiedSystemTests } from './verifiedSystemGeneration.service.js';
import { ensurePlaywrightExecutionSteps } from './playwrightExecutionSteps.service.js';
import { validateSystemTestQuality } from './systemTestQuality.service.js';
import { withPreparedProjectWorkspace } from './projectWorkspacePreparation.service.js';
import { processSystemGenerationJob } from './systemGenerationTask.service.js';
import {
    getEndpointRequiredCases,
    getScenarioCaseKey,
} from '../../../shared/integrationCaseCoverage.js';
import { currentProjectOperation, operationSnapshot, stagePreparedPublication, assertProjectOperationActive, runJobInOperationWorkspace } from './projectOperationWorkspace.service.js';
import { resolveProjectAccess } from './projectAccess.service.js';
import { resolveContainedProjectPath } from './projectFileVersion.service.js';
import {
    resolveAvailableAutPort,
    prepareAutEnvironment,
    startAutServer,
    stopAutServer,
} from "./autLifecycle.service.js";
import {
    registerJobAbortController,
    unregisterJobAbortController,
    isJobCanceled,
} from "./jobCancellation.service.js";

const broadcastAiJobProgress = (jobId, { progress, stage, message, status = "RUNNING", userId = null }) => {
    // A terminal success must not reach sockets before files and metadata commit.
    if (currentProjectOperation()?.preparedPublications && status === "SUCCESS") return;
    try {
        if (global.io) {
            const payload = {
                jobId,
                progress,
                stage: stage || message,
                message,
                status,
                updatedAt: new Date().toISOString(),
            };
            if (userId) {
                global.io.to(`user:${userId}`).emit("job:progress", payload);
            }
        }
    } catch (err) {
        console.warn(`[broadcastAiJobProgress] Error for job ${jobId}:`, err.message);
    }
};

const updateGenerationJobStatus = async input => {
    const operation = currentProjectOperation();
    if (operation?.preparedPublications && ["SUCCESS", "FAILED"].includes(input.status)) {
        return stagePreparedPublication(tx => updateJobStatus(input, tx));
    }
    if (operation) await assertProjectOperationActive(operation);
    return updateJobStatus(input);
};

/**
 * Orchestrates the full Skeleton Test Generation Pipeline
 */
const processAiTestsJobInWorkspace = async (jobId) => {
    const abortController = new AbortController();
    registerJobAbortController(jobId, abortController);
    try {
        const storedJob = await getJobById(jobId);
        const job = storedJob && { ...storedJob, snapshot: operationSnapshot(storedJob.snapshot && { ...storedJob.snapshot, id: storedJob.snapshot.id || storedJob.snapshotId }) };

        if (isJobCanceled(jobId, abortController.signal)) return { success: false, canceled: true };

        if (!job) return { success: false, error: "Job not found" };

        if (["CANCELED", "SUCCESS", "FAILED"].includes(job.status) || isJobCanceled(jobId, abortController.signal)) {
            return { success: false, canceled: job.status === "CANCELED" };
        }

        // Only transition status to RUNNING if it is currently QUEUED
        if (job.status === "QUEUED") {
            try {
                await updateGenerationJobStatus({
                    jobId,
                    status: "RUNNING",
                    progress: 5,
                });
            } catch (err) {
                if (["Only queued jobs can start", "Cannot start a canceled job", "Job not found"].includes(err.message)) {
                    console.warn(`[AiTestsJob ${jobId}] Job status transition skipped: ${err.message}`);
                    return { success: false, skipped: true };
                }
                throw err;
            }
        }

        const { snapshotId, projectId } = job;

        const project = await prisma.project.findUnique({
            where: { id: projectId },
            select: { hasJest: true, hasVitest: true }
        });
        const hasJest = project ? project.hasJest : false;
        const hasVitest = project ? project.hasVitest : false;

        const payloadJsonObj = JSON.parse(job.payloadJson || "{}");
        const selectedAiModel=payloadJsonObj.model || null;
        await addJobLog(jobId,'INFO',`Using Gemini model: ${selectedAiModel || 'feature default'}`);
        const mode = payloadJsonObj.mode || "SKELETON";
        const executionMode = payloadJsonObj.executionMode || "frontend";

        if ((mode === 'PLAYWRIGHT_E2E' || mode === 'PLAYWRIGHT') && payloadJsonObj.executionMode === 'full') {
            const rootDir=job.snapshot?.rootDir || operationSnapshot(await prisma.projectSnapshot.findUnique({where:{id:snapshotId},select:{id:true,rootDir:true}}))?.rootDir;
            const result=await generateVerifiedSystemTests({rootDir,jobId,model:selectedAiModel,onProgress:async(progress,message)=>{
                await updateGenerationJobStatus({jobId,progress});
                await addJobLog(jobId,'INFO',message);
                broadcastAiJobProgress(jobId,{progress,stage:message,message,userId:job.userId});
            }});
            const filePath='tests/system/ai-generated.spec.js';
            if(!result.failed) {
                const target=path.join(rootDir,filePath);
                fs.mkdirSync(path.dirname(target),{recursive:true});
                fs.writeFileSync(target,result.code,'utf8');
            }
            // Keep previous verified generations; a failed candidate must not erase them.
            await stagePreparedPublication(tx => tx.aiTest.create({data:{
                projectId,snapshotId,mode:'PLAYWRIGHT_E2E',status:result.failed?'FAILED':'VERIFIED',filePath,content:result.code,
                metaJson:JSON.stringify({framework:'PLAYWRIGHT',executionMode:'full',dryRun:result.failed?'FAILED':'PASSED',attempts:result.attempts,verificationRuns:result.verificationRuns,contextHash:result.contextHash,quality:result.quality,scenarioCount:result.scenarioCount,contextComplete:result.contextComplete,omittedFiles:result.omittedFiles,error:result.error,verifiedAt:result.failed?undefined:new Date().toISOString()}),
            }}));
            await updateGenerationJobStatus({jobId,status:result.failed?'FAILED':'SUCCESS',progress:100,...(result.failed?{errorMessage:result.error}:{})});
            // Completion notification is sent only after the prepared workspace commits.
            return {success:!result.failed,dryRunPassed:!result.failed,filePath,error:result.error};
        }

        if (mode === "INTEGRATION_GENERATION") {
            const { runIntegrationGenerationPipeline } = await import("./integrationApiService.service.js");
            const result = await runIntegrationGenerationPipeline({
                jobId,
                snapshotId,
                projectId,
                framework: payloadJsonObj.framework || "SUPERTEST",
                targetEndpoints: payloadJsonObj.targetEndpoints || [],
                validationMode: payloadJsonObj.validationMode || "fast",
                model:selectedAiModel,
                abortSignal: abortController.signal
            });
            return { success: true, ...result };
        }

        if (mode === "INTEGRATION_REGENERATE") {
            const { runRegenerateScenarioPipeline } = await import("./integrationApiService.service.js");
            const result = await runRegenerateScenarioPipeline({
                jobId,
                snapshotId,
                scenarioId: payloadJsonObj.scenarioId,
                framework: payloadJsonObj.framework || "SUPERTEST",
                failureContext: payloadJsonObj.failureContext || null,
                expectedVersion:payloadJsonObj.expectedVersion,
                model:selectedAiModel,
                abortSignal: abortController.signal
            });
            return { success: true, ...result };
        }

        // SCRUM-393: Send AI context (lightweight for Supertest/Integration modes)
        await addJobLog(jobId, "INFO", `Building AI Context Payload for ${mode} Tests...`);
        let payload;
        if (mode === "SUPERTEST" || mode === "SUPERTEST_REGENERATE") {
            const { loadSourceCode, loadTestFiles } = await import("./aiContextBuilder.service.js");
            const [sourceCode, testFiles] = await Promise.all([
                loadSourceCode(snapshotId, job.snapshot?.rootDir).catch(() => []),
                loadTestFiles(snapshotId).catch(() => []),
            ]);
            payload = { snapshotId, sourceCode, testFiles };
        } else {
            const aiPayloadResult = await buildAiPayload(snapshotId);
            payload = aiPayloadResult.payload;
        }

        await updateGenerationJobStatus({ jobId, progress: 30 });

        await addJobLog(jobId, "INFO", `Constructing final prompt for ${mode} mode...`);

        // ── Playwright E2E Generation & Dry-Run Branch (Phase 5) ─────────────
        if (mode === "PLAYWRIGHT_E2E" || mode === "PLAYWRIGHT") {
            const playwrightPrompt = buildPlaywrightPrompt(payload, {executionMode});

            await updateGenerationJobStatus({ jobId, progress: 40 });
            await addJobLog(jobId, "INFO", "Calling Gemini AI model to generate Playwright E2E tests...");
            broadcastAiJobProgress(jobId, {
                progress: 40,
                stage: "Generating Playwright E2E tests with AI...",
                message: "Calling Gemini AI model to generate Playwright E2E tests...",
                userId: job.userId,
            });

            const aiResponseText = await withGeminiFeature('system-test', () => generateText(playwrightPrompt, selectedAiModel));
            if (!aiResponseText || !aiResponseText.trim()) {
                throw new ServiceError("Gemini returned an empty response for Playwright test generation.", 500);
            }

            await updateGenerationJobStatus({ jobId, progress: 65 });
            await addJobLog(jobId, "INFO", "Validating generated Playwright test syntax and safety via Babel AST...");
            broadcastAiJobProgress(jobId, {
                progress: 65,
                stage: "Validating AST syntax & safety...",
                message: "Validating generated Playwright test syntax and safety via Babel AST...",
                userId: job.userId,
            });

            // Parse response: extract code from JSON or markdown block
            let generatedCode = "";
            let targetFilePath = executionMode === "full" ? "tests/system/ai-generated.spec.js" : "tests/e2e/ai-generated.spec.js";

            try {
                const cleaned = aiResponseText.replace(/^```json\s*/i, "").replace(/```\s*$/i, "").trim();
                const parsed = JSON.parse(cleaned);
                if (Array.isArray(parsed.tests) && parsed.tests.length > 0) {
                    generatedCode = parsed.tests[0].content || "";
                } else if (parsed.content) {
                    generatedCode = parsed.content;
                }
            } catch {
                const codeMatch = aiResponseText.match(/```(?:javascript|js|typescript|ts)?\s*([\s\S]*?)```/i);
                if (codeMatch && codeMatch[1]) {
                    generatedCode = codeMatch[1].trim();
                } else {
                    generatedCode = aiResponseText.trim();
                }
            }

            if (!generatedCode) {
                throw new ServiceError("Failed to extract valid test code from Gemini response.", 422);
            }

            // 1. AST Syntax & Security Validation
            try {
                validateGeneratedTestCode(generatedCode);
                generatedCode = ensurePlaywrightExecutionSteps(generatedCode);
                validateSystemTestQuality(validateGeneratedTestCode(generatedCode).ast);
                if (executionMode === "full") validateFullSystemTest(generatedCode);
                await addJobLog(jobId, "INFO", "AST Validation passed: Syntax is valid and no forbidden APIs detected.");
            } catch (astError) {
                await addJobLog(jobId, "WARN", `AST Validation failed: ${astError.message}`);

                await stagePreparedPublication(tx => tx.aiTest.create({
                    data: {
                        projectId,
                        snapshotId,
                        mode: "PLAYWRIGHT_E2E",
                        status: "FAILED",
                        filePath: targetFilePath,
                        content: generatedCode,
                        metaJson: JSON.stringify({
                            framework: "PLAYWRIGHT",
                            executionMode,
                            dryRun: "FAILED",
                            error: `Syntax/Security check failed: ${astError.message}`,
                        }),
                    },
                }));

                await updateGenerationJobStatus({
                    jobId,
                    status: "FAILED",
                    errorMessage: `AST Validation failed: ${astError.message}`,
                });
                return { success: false, dryRunPassed: false, error: astError.message };
            }

            // 2. Isolated Dry-Run Gate
            await updateGenerationJobStatus({ jobId, progress: 75 });
            await addJobLog(jobId, "INFO", "Starting isolated Dry-Run gate to verify test executability...");
            broadcastAiJobProgress(jobId, {
                progress: 75,
                stage: "Verifying test syntax in isolated Dry-Run...",
                message: "Starting isolated Dry-Run gate to verify test executability...",
                userId: job.userId,
            });

            const snapshotRecord = operationSnapshot(await prisma.projectSnapshot.findUnique({
                where: { id: snapshotId },
                select: { id: true, rootDir: true }
            }));
            const rootDir = snapshotRecord?.rootDir || job.snapshot?.rootDir;

            if (!rootDir || !fs.existsSync(rootDir)) {
                throw new ServiceError("Snapshot root directory not found for dry-run", 404);
            }

            const tempDir = path.join(rootDir, ".covai-temp");
            fs.mkdirSync(tempDir, { recursive: true });
            const dryRunFile = path.join(tempDir, "dryrun.spec.js");
            fs.writeFileSync(dryRunFile, generatedCode, "utf8");

            let dryRunSuccess = false;
            let dryRunError = "";
            let autHandle = null;
            let autPort = 4173;

            try {
                if (executionMode === "full") {
                    const runRes = await runSystemTests({jobId, rootDir, executionMode, execution: {runner:"playwright", rootDir, testDirectory:"tests/system", testFile:dryRunFile}});
                    dryRunSuccess = runRes.success;
                    if (!runRes.success) dryRunError = formatSystemTestFailure({...runRes,stdout:fs.existsSync(runRes.reportPath) ? fs.readFileSync(runRes.reportPath,"utf8") : runRes.stdout});
                } else {
                try {
                    autPort = await resolveAvailableAutPort(rootDir, 4173);
                    await prepareAutEnvironment(rootDir, autPort, jobId);
                    autHandle = await startAutServer({
                        snapshotDir: rootDir,
                        port: autPort,
                        jobId,
                        healthTimeoutMs: 15000,
                    }).catch((err) => {
                        console.warn(`[Dry-Run] AUT server auto-start skipped: ${err.message}`);
                        return null;
                    });
                } catch (envErr) {
                    console.warn(`[Dry-Run] Environment setup skipped: ${envErr.message}`);
                }

                const relativeDryRunPath = path.relative(rootDir, dryRunFile).replace(/\\/g, "/");
                ensurePlaywrightPrerequisites(rootDir, autPort);
                const dryConfig = path.join(tempDir, "playwright.config.mjs");
                fs.writeFileSync(dryConfig, `export default { testDir: '.', testMatch: 'dryrun.spec.js', retries: 0, use: { headless: true, baseURL: process.env.PLAYWRIGHT_BASE_URL } };`, "utf8");
                const dryRunCmd = `npx --yes playwright test "${relativeDryRunPath}" --config=.covai-temp/playwright.config.mjs --timeout=15000 --reporter=json`;
                const runRes = await dockerRunner.run({
                    snapshotPath: rootDir,
                      command: resolvePlaywrightCommand(rootDir, dryRunCmd),
                      timeoutMs: 120000,
                    jobId,
                      forceHost: true,
                    env: {
                        PLAYWRIGHT_BASE_URL: `http://localhost:${autPort}`,
                    },
                });
                dryRunSuccess = runRes.success;
                if (!runRes.success) {
                    dryRunError = formatSystemTestFailure(runRes);
                }
                }
            } catch (err) {
                dryRunSuccess = false;
                dryRunError = err.message;
            } finally {
                if (autHandle?.started && autHandle?.pid) {
                    try {
                        await stopAutServer(autHandle.pid, autHandle.port, jobId);
                    } catch (_) {}
                }
                try {
                    if (fs.existsSync(dryRunFile)) fs.unlinkSync(dryRunFile);
                    const dryConfig = path.join(tempDir, "playwright.config.mjs");
                    if (fs.existsSync(dryConfig)) fs.unlinkSync(dryConfig);
                } catch (_) {}
            }

            await updateGenerationJobStatus({ jobId, progress: 90 });
            broadcastAiJobProgress(jobId, {
                progress: 90,
                stage: "Persisting verified tests...",
                message: "Saving verified tests to test suite...",
                userId: job.userId,
            });

            // 3. Persist based on Dry-Run Result
            if (dryRunSuccess) {
                await stagePreparedPublication(tx => tx.aiTest.deleteMany({
                    where: { snapshotId, mode: "PLAYWRIGHT_E2E" }
                }));
                // Dry-Run PASS: Save officially into tests/e2e/ai-generated.spec.js
                const fullTargetPath = path.join(rootDir, targetFilePath);
                fs.mkdirSync(path.dirname(fullTargetPath), { recursive: true });
                fs.writeFileSync(fullTargetPath, generatedCode, "utf8");

                await stagePreparedPublication(tx => tx.aiTest.create({
                    data: {
                        projectId,
                        snapshotId,
                        mode: "PLAYWRIGHT_E2E",
                        status: "VERIFIED",
                        filePath: targetFilePath,
                        content: generatedCode,
                        metaJson: JSON.stringify({
                            framework: "PLAYWRIGHT",
                            executionMode,
                            dryRun: "PASSED",
                            quality: validateSystemTestQuality(validateGeneratedTestCode(generatedCode).ast),
                            verifiedAt: new Date().toISOString(),
                        }),
                    },
                }));

                await addJobLog(jobId, "INFO", `Dry-run passed! Saved verified test to ${targetFilePath}.`);
                await updateGenerationJobStatus({ jobId, status: "SUCCESS", progress: 100 });
                broadcastAiJobProgress(jobId, {
                    progress: 100,
                    stage: "Completed",
                    message: `Dry-run passed! Saved verified test to ${targetFilePath}.`,
                    status: "SUCCESS",
                    userId: job.userId,
                });
                // Completion notification is sent only after the prepared workspace commits.
                return { success: true, dryRunPassed: true, filePath: targetFilePath };
            } else {
                // Dry-Run FAIL: Do NOT save to main test suite. Save AiTest as FAILED for UI feedback.
                await stagePreparedPublication(tx => tx.aiTest.create({
                    data: {
                        projectId,
                        snapshotId,
                        mode: "PLAYWRIGHT_E2E",
                        status: "FAILED",
                        filePath: targetFilePath,
                        content: generatedCode,
                        metaJson: JSON.stringify({
                            framework: "PLAYWRIGHT",
                            executionMode,
                            dryRun: "FAILED",
                            error: dryRunError.slice(0, 1500),
                            failedAt: new Date().toISOString(),
                        }),
                    },
                }));

                await addJobLog(
                    jobId,
                    "WARN",
                    `Dry-run failed: ${dryRunError.slice(0, 300)}. Test was not saved to project test suite.`,
                );
                await updateGenerationJobStatus({
                    jobId,
                    status: "FAILED",
                    progress: 100,
                    errorMessage: `Dry-run failed: ${dryRunError.slice(0, 300)}. Test was not saved to project test suite.`,
                });
                broadcastAiJobProgress(jobId, {
                    progress: 100,
                    stage: "Dry-Run Failed",
                    message: `Dry-run failed: ${dryRunError.slice(0, 300)}`,
                    status: "FAILED",
                    userId: job.userId,
                });
                // Completion notification is sent only after the prepared workspace commits.
                return { success: false, dryRunPassed: false, error: dryRunError };
            }
        }

        // ── Supertest Integration Generation Branch ────────────────────────
        if (mode === "SUPERTEST_REGENERATE") {
            const { aiTestId, scenarioId } = payloadJsonObj;
            
            await updateGenerationJobStatus({ jobId, progress: 40 });
            await addJobLog(jobId, "INFO", JSON.stringify({ stage: 'GENERATE_AI_TESTS', label: "Regenerating scenario using AI...", progress: 40 }));
            
            const { resolvePathConstraintsForProject } = await import("./integrationGuidance.service.js");
            const diagnostics = [];
            const pathConstraints = await resolvePathConstraintsForProject(
                { snapshotId, projectId },
                { sourceFiles: payload.sourceCode, diagnostics }
            ).catch(err => {
                console.warn("[BackwardPathSlicing] Unexpected failure during constraint resolution in regenerate:", err.message);
                diagnostics.push({ type: 'INTERNAL_ERROR', error: err.message });
                return [];
            });
            payload.pathConstraints = pathConstraints;

            const realIssues = diagnostics.filter(d => d.type !== 'FIRST_RUN_NO_COVERAGE');
            if (realIssues.length > 0) {
                const issueSummary = realIssues.map(d => `${d.type}: ${d.error || d.filePath || d.path}`).join("; ");
                await addJobLog(jobId, "WARN", `[Backward Path Slicing] Diagnostics encountered during regenerate: ${issueSummary}`);
            } else if (pathConstraints.length > 0) {
                await addJobLog(jobId, "INFO", `[Backward Path Slicing] Loaded ${pathConstraints.length} uncovered branch path constraint(s) to guide scenario regeneration.`);
            }

            const { regenerateScenarioService } = await import("./scenarioManager.service.js");
            const artifact = await prisma.aiTest.findUnique({where:{id:aiTestId}});
            if (!artifact || artifact.projectId !== job.projectId || artifact.snapshotId !== job.snapshotId) throw new ServiceError('AiTest does not belong to this job snapshot',404);
            const options = {userId:job.userId,snapshotId:job.snapshotId,expectedVersion:payloadJsonObj.expectedVersion};
            const candidate = await regenerateScenarioService(aiTestId, scenarioId, {...payload,model:payloadJsonObj.model}, options);
            const resolved = await resolveContainedProjectPath(job.snapshot,artifact.filePath);
            options.metadataOnly = fs.existsSync(resolved.target) && fs.readFileSync(resolved.target,'utf8') === candidate.content;
            fs.mkdirSync(path.dirname(resolved.target),{recursive:true});
            fs.writeFileSync(resolved.target,candidate.content,'utf8');
            
            await updateGenerationJobStatus({ jobId, progress: 100, status: "SUCCESS" });
            return;
        }

        if (mode === "SUPERTEST") {
            const { extractValidEndpoints } = await import("./apiEndpointParser.service.js");
            const allEndpoints = extractValidEndpoints(payload.sourceCode || []);
            const CHUNK_SIZE = 8;
            const allTestsCombined = [];
            const suggestionsCombined = [];
            let summaryCombined = { message: "" };

            // Load Backward Path Slicing constraints for uncovered branches in the snapshot
            const { resolvePathConstraintsForProject } = await import("./integrationGuidance.service.js");
            const diagnostics = [];
            const pathConstraints = await resolvePathConstraintsForProject(
                { snapshotId, projectId },
                { sourceFiles: payload.sourceCode, diagnostics }
            ).catch(err => {
                console.warn("[BackwardPathSlicing] Unexpected failure during constraint resolution:", err.message);
                return [];
            });
            payload.pathConstraints = pathConstraints;

            // Expose actionable diagnostics for unexpected issues without failing graceful first-runs
            const realIssues = diagnostics.filter(d => d.type !== 'FIRST_RUN_NO_COVERAGE');
            if (realIssues.length > 0) {
                const issueSummary = realIssues.map(d => `${d.type}: ${d.error || d.filePath || d.path}`).join("; ");
                await addJobLog(jobId, "WARN", `[Backward Path Slicing] Diagnostics encountered: ${issueSummary}`);
            } else if (pathConstraints.length > 0) {
                await addJobLog(jobId, "INFO", `[Backward Path Slicing] Loaded ${pathConstraints.length} uncovered branch path constraint(s) to guide scenario generation.`);
            }

            // Selective Generation: filter to targetEndpoints if specified
            let targetEndpoints = allEndpoints;
            const requestedTargets = payloadJsonObj?.targetEndpoints || payload?.targetEndpoints;
            if (requestedTargets && Array.isArray(requestedTargets) && requestedTargets.length > 0) {
                const targetSet = new Set(
                    requestedTargets.map(t => typeof t === 'string' ? t.trim().toUpperCase() : `${t.method} ${t.path || t.fullPath || t.route}`.trim().toUpperCase())
                );
                targetEndpoints = allEndpoints.filter(ep => {
                    const key = `${ep.method} ${ep.fullPath}`.toUpperCase();
                    const altKey = `${ep.method} ${ep.path || ep.route}`.toUpperCase();
                    return targetSet.has(key) || targetSet.has(altKey);
                });
                await addJobLog(jobId, "INFO", `Selective generation active: ${targetEndpoints.length} of ${allEndpoints.length} endpoints selected.`);
            } else {
                await addJobLog(jobId, "INFO", `Found ${allEndpoints.length} endpoints to generate tests for. Batching in chunks of ${CHUNK_SIZE}...`);
            }

            // Initialize tracker for target endpoints using shared required-case contract
            const endpointTracker = new Map();
            targetEndpoints.forEach(ep => {
                const requiredCases = getEndpointRequiredCases(ep);
                endpointTracker.set(`${ep.method} ${ep.fullPath}`, {
                    endpoint: ep,
                    requiredCases,
                    coveredCaseKeys: new Set(),
                    preExistingCaseKeys: new Set(),
                    existingScenarios: [],
                    generatedCount: 0,
                    happy: false,
                    error: false,
                    negativeNotApplicable: false,
                    negativeNotApplicableReason: null,
                    generationCompleted: false,
                    scenarios: [],
                    failed: false,
                    retries: 0
                });
            });

            // Shared helper to match request method+path to tracked endpoints
            const matchEndpoint = (requestPath, requestMethod, validKeys) => {
                const normMethod = String(requestMethod || "GET").toUpperCase();
                const cleanPath = String(requestPath || "/").split("?")[0].replace(/\/+$/, "") || "/";
                for (const key of validKeys) {
                    const [method, epRoutePath] = key.split(" ");
                    if (method.toUpperCase() !== normMethod) continue;

                    const cleanRoute = (epRoutePath || "/").replace(/\/+$/, "") || "/";

                    // 1. Exact or parameterized match: e.g. /api/users/:id matches /api/users/123
                    const regexStr = "^" + cleanRoute.replace(/:[^\/]+/g, "[^/]+") + "$";
                    if (new RegExp(regexStr).test(cleanPath)) {
                        return key;
                    }

                    // 2. Subpath suffix match
                    if (cleanRoute !== "/" && cleanRoute !== "") {
                        const suffixRegexStr = cleanRoute.replace(/:[^\/]+/g, "[^/]+") + "$";
                        if (new RegExp(suffixRegexStr).test(cleanPath)) {
                            return key;
                        }
                    }

                    // 3. Fallback: root "/" mapped to source file resource name
                    const epData = endpointTracker.get(key);
                    if (cleanRoute === "/" && epData?.endpoint?.sourceFile) {
                        const srcBase = epData.endpoint.sourceFile.split("/").pop().replace(/\.(js|ts)$/, "").replace(/[.\-_]/g, "").toLowerCase();
                        const pathCleaned = cleanPath.replace(/[.\-_/]/g, "").toLowerCase();
                        if (pathCleaned.includes(srcBase.replace("routes", "").replace("route", ""))) {
                            return key;
                        }
                    }
                }
                return null;
            };

            if (targetEndpoints.length === 0) {
                await addJobLog(jobId, "WARN", "No matching API endpoints detected for generation. Aborting.");
                await updateGenerationJobStatus({ jobId, status: "SUCCESS", progress: 100 });
                return { success: true, count: 0, summary: summaryCombined };
            }

            // Pre-seed tracker with preserved user/project existing scenarios so AI only generates missing cases
            const existingDbTests = await prisma.aiTest.findMany({
                where: { snapshotId }
            });
            const dbAiTestPaths = new Set(
                existingDbTests.map((t) => String(t.filePath || "").replace(/\\/g, "/").toLowerCase())
            );
            const preservedScenarioCandidates = [];

            const projectExistingSuites = job.snapshot?.rootDir
                ? await discoverProjectIntegrationTests(job.snapshot.rootDir).catch(() => [])
                : [];
            const seenProjectPaths = new Set();
            for (const suite of projectExistingSuites) {
                const normPath = String(suite.filePath || "").replace(/\\/g, "/").toLowerCase();
                if (!normPath || dbAiTestPaths.has(normPath) || String(suite.content || "").includes("[AI GENERATED]")) {
                    continue;
                }
                seenProjectPaths.add(normPath);
                for (const req of suite.requests || []) {
                    preservedScenarioCandidates.push({
                        ...req,
                        origin: req.origin || "PROJECT_EXISTING",
                        filePath: suite.filePath,
                    });
                }
            }

            for (const tf of payload.testFiles || []) {
                const normPath = String(tf.path || "").replace(/\\/g, "/").toLowerCase();
                const content = String(tf.content || "");
                if (
                    !normPath ||
                    seenProjectPaths.has(normPath) ||
                    dbAiTestPaths.has(normPath) ||
                    content.includes("[AI GENERATED]") ||
                    !/supertest|request\s*\(|superagent|chai-http/i.test(content)
                ) {
                    continue;
                }
                for (const req of extractTestRequests(content, tf.path)) {
                    preservedScenarioCandidates.push({
                        ...req,
                        origin: "PROJECT_EXISTING",
                        filePath: tf.path,
                    });
                }
            }

            for (const aiRow of existingDbTests) {
                if (!aiRow.metaJson) continue;
                try {
                    const meta = JSON.parse(aiRow.metaJson);
                    if (meta.framework !== "SUPERTEST") continue;
                    for (const req of meta.requests || []) {
                        if (req.userEdited || req.origin === "USER_ADDED" || req.origin === "USER_MODIFIED" || req.origin === "PROJECT_EXISTING") {
                            preservedScenarioCandidates.push({
                                ...req,
                                origin: req.origin || "USER_MODIFIED",
                                filePath: aiRow.filePath,
                            });
                        }
                    }
                } catch {}
            }

            let stagedDeletedSet = new Set();
            if (typeof prisma?.projectStructureAnalysis?.findUnique === "function") {
                try {
                    const saRow = await prisma.projectStructureAnalysis.findUnique({
                        where: { snapshotId },
                        select: { resultJson: true },
                    });
                    if (saRow?.resultJson) {
                        const saParsed = typeof saRow.resultJson === "string"
                            ? JSON.parse(saRow.resultJson)
                            : saRow.resultJson || {};
                        for (const d of saParsed?.deletedIntegrationScenarios || []) {
                            if (d?.testName) stagedDeletedSet.add(String(d.testName).trim().toLowerCase());
                            if (d?.scenarioId) stagedDeletedSet.add(String(d.scenarioId).trim());
                        }
                    }
                } catch (_) {}
            }

            const allTrackerKeys = Array.from(endpointTracker.keys());
            for (const sc of preservedScenarioCandidates) {
                const scTitleLower = String(sc.testName || "").trim().toLowerCase();
                if ((scTitleLower && stagedDeletedSet.has(scTitleLower)) || (sc.scenarioId && stagedDeletedSet.has(String(sc.scenarioId).trim()))) {
                    continue;
                }
                const matchedKey = matchEndpoint(sc.path, sc.method, allTrackerKeys);
                if (!matchedKey) continue;
                const tr = endpointTracker.get(matchedKey);
                const caseKey = getScenarioCaseKey({
                    title: sc.testName,
                    expectedStatus: sc.expectedStatus,
                    expectedStatuses: sc.expectedStatuses,
                    category: sc.category,
                });
                const matchedDef = tr.requiredCases.find((rc) => rc.key === caseKey);
                tr.preExistingCaseKeys.add(caseKey);
                tr.coveredCaseKeys.add(caseKey);
                if (caseKey === "HAPPY") tr.happy = true;
                else tr.error = true;
                tr.existingScenarios.push({
                    testName: sc.testName,
                    expectedStatus: sc.expectedStatus,
                    expectedStatuses: sc.expectedStatuses,
                    caseKey,
                    caseLabel: matchedDef?.label || caseKey,
                    origin: sc.origin,
                    filePath: sc.filePath,
                });
            }

            const MAX_RETRIES = 1;
            let currentQueue = [];
            for (const key of allTrackerKeys) {
                const tr = endpointTracker.get(key);
                const fullRequiredCases = tr.requiredCases.filter(
                    (rc) => !tr.preExistingCaseKeys.has(rc.key) && !(tr.negativeNotApplicable && rc.key !== "HAPPY"),
                );
                if (tr.existingScenarios.length > 0) {
                    const existingLabels = tr.requiredCases
                        .filter((rc) => tr.preExistingCaseKeys.has(rc.key))
                        .map((rc) => rc.label)
                        .join(", ") || `${tr.existingScenarios.length} scenario(s)`;
                    await addJobLog(jobId, "INFO", `Endpoint ${key} preserves ${tr.existingScenarios.length} existing user/project scenario(s) [${existingLabels}] while generating the full proposed case suite ([${fullRequiredCases.map((c) => c.label).join(", ")}]).`);
                }
                if (fullRequiredCases.length > 0) {
                    currentQueue.push(key);
                }
            }
            let generationCycles = 0;

            while (currentQueue.length > 0 && generationCycles < 2) {
                if (isJobCanceled(jobId, abortController.signal)) {
                    await addJobLog(jobId, "INFO", "Generation loop stopped due to job cancellation.");
                    break;
                }
                generationCycles++;
                await addJobLog(jobId, "INFO", `Generation Cycle ${generationCycles}. Endpoints in queue: ${currentQueue.length}`);
                
                let nextQueue = [];
                for (let i = 0; i < currentQueue.length; i += CHUNK_SIZE) {
                    if (isJobCanceled(jobId, abortController.signal)) break;
                    if (i > 0) {
                        // Brief rate-limit spacing between batches
                        await new Promise(r => setTimeout(r, 500));
                    }
                    if (isJobCanceled(jobId, abortController.signal)) break;
                    const chunkKeys = currentQueue.slice(i, i + CHUNK_SIZE);
                    const chunkEndpoints = chunkKeys.map(k => endpointTracker.get(k).endpoint);
                    
                    const chunkProgress = Math.min(80, Math.floor(40 + ((i / currentQueue.length) * 40 / generationCycles)));
                    await updateGenerationJobStatus({ jobId, progress: chunkProgress });
                    
                    const batchId = `cycle-${generationCycles}-batch-${Math.floor(i / CHUNK_SIZE) + 1}`;
                    await addJobLog(jobId, "INFO", JSON.stringify({ 
                        stage: 'BUILD_CONTEXT', 
                        label: `Built context & calling Gemini for batch ${batchId} (${chunkEndpoints.length} endpoints)...`, 
                        progress: chunkProgress 
                    }));

                    // Request only the required cases not already covered by a
                    // project/user scenario. Existing tests remain preserved;
                    // generating their case again only creates duplicate noise
                    // and lowers the scenario pass rate.
                    const batchNeededCases = new Map();
                    const promptChunk = chunkEndpoints.map(ep => {
                        const key = `${ep.method} ${ep.fullPath}`;
                        const tr = endpointTracker.get(key);
                        const generatedSoFar = tr.generatedCaseKeys || (tr.generatedCaseKeys = new Set());
                        const neededCases = tr.requiredCases.filter(
                            (rc) => !tr.preExistingCaseKeys.has(rc.key) && !generatedSoFar.has(rc.key) && !(tr.negativeNotApplicable && rc.key !== "HAPPY"),
                        );
                        batchNeededCases.set(key, new Set(neededCases.map((rc) => rc.key)));
                        return {
                            ...ep,
                            missingCoverageRequested: neededCases.map((rc) => rc.promptHint),
                            existingScenarios: tr.existingScenarios,
                        };
                    });

                    // Correlate constraints relevant to the current batch endpoints
                    const chunkFiles = new Set();
                    chunkEndpoints.forEach(ep => {
                        if (ep.controllerFile) chunkFiles.add(ep.controllerFile.replace(/\\/g, '/').toLowerCase());
                        if (ep.routeFile) chunkFiles.add(ep.routeFile.replace(/\\/g, '/').toLowerCase());
                        if (ep.serviceLayer?.file) chunkFiles.add(ep.serviceLayer.file.replace(/\\/g, '/').toLowerCase());
                    });

                    let chunkConstraints = [];
                    if (Array.isArray(pathConstraints) && pathConstraints.length > 0) {
                        if (chunkFiles.size > 0) {
                            chunkConstraints = pathConstraints.filter(c => {
                                const cPath = (c.filePath || "").replace(/\\/g, '/').toLowerCase();
                                for (const cf of chunkFiles) {
                                    if (cPath.includes(cf) || cf.includes(cPath)) return true;
                                }
                                return false;
                            });
                        }
                        if (chunkConstraints.length === 0) {
                            chunkConstraints = pathConstraints.slice(0, 5);
                        }
                    }

                    const detectSupertestModuleType = () => {
                        const root = job.snapshot?.rootDir;
                        if (root) {
                            const pkgCandidates = [
                                path.join(root, "package.json"),
                                path.join(root, "server", "package.json"),
                                path.join(root, "backend", "package.json"),
                            ];
                            for (const p of pkgCandidates) {
                                if (fs.existsSync(p)) {
                                    try {
                                        const pkg = JSON.parse(fs.readFileSync(p, "utf8"));
                                        if (pkg?.type === "module") return "esm";
                                        if (pkg?.dependencies?.express || pkg?.devDependencies?.jest) {
                                            // Found backend/root package without "type": "module" -> check existing tests or source
                                            const existingTestStr = (payload?.testFiles || []).map(f => f.content || "").join("\n");
                                            if (/\brequire\s*\(/.test(existingTestStr)) return "commonjs";
                                            if (/^\s*import\s+.+\s+from\s+/m.test(existingTestStr)) return "esm";
                                            return "commonjs";
                                        }
                                    } catch (_) {}
                                }
                            }
                        }
                        const sample = (payload?.testFiles || []).concat(payload?.sourceCode || []).map(f => f.content || "").join("\n");
                        if (/\bmodule\.exports\b|\brequire\s*\(\s*['"]supertest['"]\s*\)/.test(sample)) return "commonjs";
                        return /^\s*import\s+.+\s+from\s+/m.test(sample) ? "esm" : "commonjs";
                    };
                    const projectModuleType = detectSupertestModuleType();

                    const supertestPrompt = buildSupertestPrompt(payload, promptChunk, chunkConstraints, { moduleType: projectModuleType });
                    
                    let batchStatus = "SUCCESS";
                    let acceptedScenarios = 0;
                    let rejectedScenarios = 0;
                    
                    try {
                        // The model name is hardcoded here but gemini.service resolves fallbacks internally
                        const supertestResponseText = await withGeminiFeature('integration-test', () => generateText(
                            supertestPrompt,
                            selectedAiModel || "gemini-3.5-flash-lite",
                            {
                                taskType: "integration",
                                temperature: 0.2,
                                maxOutputTokens: 3500,
                                requestTimeoutMs: 45000,
                                totalTimeoutMs: 90000,
                                maxAttempts: 2,
                            }
                        ));
                        
                        if (supertestResponseText) {
                            await addJobLog(jobId, "INFO", JSON.stringify({
                                stage: 'VALIDATE_SCENARIOS',
                                label: `Validating syntax & assertions for batch ${batchId}...`,
                                progress: Math.min(84, chunkProgress + 5),
                            }));
                            try {
                                const backendSubdir = detectBackendSubdir(payload?.sourceCode || [], payload?.testFiles || []);
                                const { allTests, suggestions, summary } = processSupertestTests(supertestResponseText, {
                                    projectId,
                                    snapshotId,
                                    moduleType: projectModuleType,
                                    sourceCode: payload?.sourceCode || [],
                                    rootDir: job.snapshot?.rootDir || null,
                                    backendSubdir,
                                });

                                // VALIDATION: Strict per-endpoint output validation
                                const validTestsForBatch = [];
                                for (const testFile of allTests) {
                                    const meta = JSON.parse(testFile.metaJson);
                                    const originalRequests = Array.isArray(meta.requests) ? [...meta.requests] : [];
                                    const validRequests = [];
                                    const rejectedRequests = [];
                                    
                                    for (const req of meta.requests) {
                                        const matchedKey = matchEndpoint(req.path, req.method, chunkKeys);
                                        
                                        // Verify that scenario is associated with a REAL endpoint IN THE CURRENT BATCH
                                        if (!matchedKey) {
                                            rejectedScenarios++;
                                            await addJobLog(jobId, "WARN", `Rejected scenario '${req.testName}' for endpoint '${req.method} ${req.path}': Not in the requested batch or is an invented endpoint.`);
                                            rejectedRequests.push(req);
                                            continue;
                                        }
                                        
                                        const tr = endpointTracker.get(matchedKey);
                                        const neededSet = batchNeededCases.get(matchedKey) || new Set();
                                        const caseKey = getScenarioCaseKey({
                                            title: req.testName,
                                            expectedStatus: req.expectedStatus,
                                            expectedStatuses: req.expectedStatuses,
                                        });

                                        // Enforce non-duplication ONLY within the newly generated AI batch itself;
                                        // do NOT prune AI scenarios when the user already has pre-existing scenarios,
                                        // so full proposed cases coexist alongside user tests with Duplicate/Case labels.
                                        const generatedSoFar = tr.generatedCaseKeys || (tr.generatedCaseKeys = new Set());
                                        if (!neededSet.has(caseKey) || generatedSoFar.has(caseKey)) {
                                            rejectedScenarios++;
                                            await addJobLog(jobId, "INFO", `Pruned intra-batch duplicate AI scenario '${req.testName}' for '${matchedKey}' (case '${caseKey}').`);
                                            rejectedRequests.push(req);
                                            continue;
                                        }

                                        neededSet.delete(caseKey);
                                        generatedSoFar.add(caseKey);
                                        tr.coveredCaseKeys.add(caseKey);
                                        tr.generatedCount++;

                                        if (caseKey === "HAPPY") {
                                            tr.happy = true;
                                        } else {
                                            tr.error = true;
                                        }

                                        // Special case: Simple root health-check endpoints without parameters (like GET /) do not have meaningful error branches
                                        if ((matchedKey.trim().toUpperCase() === "GET /" || matchedKey.trim().toUpperCase().endsWith(" /")) && tr.happy) {
                                            tr.negativeNotApplicable = true;
                                            tr.negativeNotApplicableReason = "Static parameterless health-check endpoint has no input validation or error branch";
                                            tr.generationCompleted = true;
                                        }

                                        acceptedScenarios++;
                                        validRequests.push(req);
                                    }
                                    
                                    if (validRequests.length > 0) {
                                        if (rejectedRequests.length > 0) {
                                            const { pruneScenariosFromCode } = await import("./scenarioManager.service.js");
                                            testFile.content = pruneScenariosFromCode(testFile.content, originalRequests, rejectedRequests);
                                        }
                                        meta.requests = validRequests;
                                        testFile.metaJson = JSON.stringify(meta);
                                        validTestsForBatch.push(testFile);
                                    }
                                }
                                
                                allTestsCombined.push(...validTestsForBatch);
                                if (suggestions && Array.isArray(suggestions)) {
                                    const validSuggestions = suggestions.filter(s => {
                                        if (!s.functionName) return true;
                                        const [sMethod, ...sPathParts] = s.functionName.split(" ");
                                        const sPath = sPathParts.join(" ");
                                        return !sPath || matchEndpoint(sPath, sMethod, chunkKeys);
                                    });
                                    suggestionsCombined.push(...validSuggestions);
                                }
                                
                            } catch (e) {
                                batchStatus = "PARSE_ERROR";
                                await addJobLog(jobId, "WARN", `AI Model output parsing failed for batch: ${e.message}`);
                            }
                        } else {
                            batchStatus = "EMPTY_RESPONSE";
                            await addJobLog(jobId, "WARN", `AI Model returned empty response for batch.`);
                        }
                    } catch (genErr) {
                        batchStatus = "PROVIDER_ERROR";
                        await addJobLog(jobId, "ERROR", `Provider generation failed for batch ${batchId}: ${genErr.message}`);
                    }
                    
                    // Evaluate missing generated cases for the chunk and queue retries so the full proposed suite is produced
                    for (const key of chunkKeys) {
                        const tr = endpointTracker.get(key);
                        const generatedSoFar = tr.generatedCaseKeys || new Set();
                        const missingCases = tr.requiredCases.filter(
                            (rc) => !tr.preExistingCaseKeys.has(rc.key) && !generatedSoFar.has(rc.key) && !(tr.negativeNotApplicable && rc.key !== "HAPPY"),
                        );
                        const isComplete = missingCases.length === 0 || Boolean(tr.generationCompleted);
                        if (!isComplete) {
                            tr.retries++;
                            if (tr.retries <= MAX_RETRIES) {
                                const missingLabels = missingCases.map((c) => c.label).join(", ");
                                await addJobLog(jobId, "WARN", `Endpoint ${key} missing required coverage (${missingLabels}). Queuing for retry (${tr.retries}/${MAX_RETRIES}).`);
                                nextQueue.push(key);
                            } else {
                                tr.failed = true;
                                await addJobLog(jobId, "ERROR", `Endpoint ${key} exhausted retries. Unresolved coverage (${missingCases.map((c) => c.label).join(", ")}).`);
                            }
                        }
                    }
                    
                    // Log structured batch info
                    await addJobLog(jobId, "INFO", JSON.stringify({
                        batchId,
                        endpoints: chunkKeys,
                        attempt: generationCycles,
                        status: batchStatus,
                        acceptedScenarios,
                        rejectedScenarios,
                    }));
                }
                currentQueue = nextQueue;
            }
            
            // Check Final Status
            let completelyCovered = 0;
            let partialCovered = 0;
            let completelyMissed = 0;
            const unresolvedEndpoints = [];

            for (const [key, tr] of endpointTracker.entries()) {
                const missing = tr.requiredCases.filter(
                    (rc) => !tr.coveredCaseKeys.has(rc.key) && !(tr.negativeNotApplicable && rc.key !== "HAPPY"),
                );
                if (missing.length === 0) {
                    completelyCovered++;
                } else if (tr.coveredCaseKeys.size > 0) {
                    partialCovered++;
                    unresolvedEndpoints.push(`${key} (Missing: ${missing.map((m) => m.label).join(", ")})`);
                } else {
                    completelyMissed++;
                    unresolvedEndpoints.push(`${key} (Missing: All)`);
                }
            }

            const finalJobStatus = (completelyMissed === targetEndpoints.length) ? "FAILED" : (unresolvedEndpoints.length > 0 ? "PARTIAL" : "SUCCESS");
            await addJobLog(jobId, "INFO", `Coverage Results: ${completelyCovered} Complete, ${partialCovered} Partial, ${completelyMissed} Missed.`);

            await addJobLog(jobId, "INFO", JSON.stringify({ stage: 'GENERATE_AI_TESTS', label: "Consolidating test scenarios...", progress: 85 }));
            await updateGenerationJobStatus({ jobId, progress: 85 });

            await addJobLog(jobId, "INFO", "Replacing old Supertest tests atomically...");
            const existingTests = existingDbTests;
            const supertestIds = [];
            const testsToUpdate = [];
            
            const { stripAiScenariosService } = await import("./scenarioManager.service.js");

            const successfullyGeneratedEndpoints = new Set();
            for (const [key, tr] of endpointTracker.entries()) {
                if (tr.generatedCount > 0) successfullyGeneratedEndpoints.add(key);
            }

            existingTests.forEach(t => {
                if (!t.metaJson) return;
                try {
                    const meta = JSON.parse(t.metaJson);
                    if (meta.framework !== "SUPERTEST") return;
                    
                    let overlapsWithNew = false;
                    if (meta.requests && Array.isArray(meta.requests)) {
                        for (const req of meta.requests) {
                            const key = `${req.method} ${req.path}`;
                            // Use basic string matching or the regex matcher if needed. We assume path is normalized.
                            // If this old test covers an endpoint we just generated, we consider it overlapping.
                            // We can check if any successfully generated endpoint regex matches this req.path
                            for (const successKey of successfullyGeneratedEndpoints) {
                                const [sMethod, sPath] = successKey.split(" ");
                                if (req.method === sMethod) {
                                    const regexStr = "^" + sPath.replace(/:[^\/]+/g, "[^/]+") + "$";
                                    if (new RegExp(regexStr).test(req.path)) {
                                        overlapsWithNew = true;
                                        break;
                                    }
                                }
                            }
                            if (overlapsWithNew) break;
                        }
                    }

                    if (meta.userModified || overlapsWithNew) {
                        // If it overlaps, we MUST strip the old AI scenarios for those endpoints to replace them.
                        // Wait, stripAiScenariosService strips ALL AI scenarios in the file.
                        // This is acceptable because files usually group related endpoints.
                        const stripped = stripAiScenariosService(t);
                        if (stripped) {
                            testsToUpdate.push(stripped);
                        } else {
                            if (overlapsWithNew) supertestIds.push(t.id);
                        }
                    } else {
                        // If it doesn't overlap and wasn't user modified, we KEEP IT to preserve partial coverage!
                        // Do not add to supertestIds.
                    }
                } catch { }
            });

            // Crucial: Check cancellation BEFORE persisting new results!
            // If canceled, do NOT write partial files and do NOT delete old tests!
            if (isJobCanceled(jobId, abortController.signal)) {
                await addJobLog(jobId, "INFO", "Generation job was canceled. Skipping file saving and database commit to preserve existing test suite.");
                return { success: false, canceled: true };
            }

            // Step 1: Write NEW files to unique staging paths
            allTestsCombined.forEach(t => {
                if (!t.id) t.id = crypto.randomUUID();
                t.filePath = t.filePath.replace('.test.js', `-${t.id.substring(0, 8)}.test.js`);
            });

            if (allTestsCombined.length > 0) {
                saveAiTestsToFilesystem(job.snapshot.rootDir, allTestsCombined);
            }
            if (testsToUpdate.length > 0) {
                saveAiTestsToFilesystem(job.snapshot.rootDir, testsToUpdate);
            }

            // Step 2: Atomic DB Transaction
            await stagePreparedPublication(async (tx) => {
                if (supertestIds.length > 0) {
                    await tx.aiTest.deleteMany({
                        where: { id: { in: supertestIds } }
                    });
                }
                
                for (const updated of testsToUpdate) {
                    await tx.aiTest.update({
                        where: { id: updated.id },
                        data: {
                            content: updated.content,
                            metaJson: updated.metaJson
                        }
                    });
                }
                
                await tx.aiSuggestion.deleteMany({
                    where: { snapshotId }
                });
                
                if (suggestionsCombined && suggestionsCombined.length > 0) {
                    await tx.aiSuggestion.createMany({ data: suggestionsCombined });
                }

                if (allTestsCombined.length > 0) {
                    await tx.aiTest.createMany({ data: allTestsCombined });
                }
            }, { maxWait: 15000, timeout: 30000 });

            // Step 3: Cleanup old files asynchronously
            if (supertestIds.length > 0) {
                try {
                    // Assuming existing tests are retrieved above, we can filter them for cleanup.
                    const existingSupertests = existingTests.filter(t => supertestIds.includes(t.id));
                    removeAiTestsFromFilesystem(job.snapshot.rootDir, existingSupertests);
                } catch (err) {
                    console.error("[aiTestsJob] Failed to clean up old files after DB transaction", err);
                    await addJobLog(jobId, "WARN", "Failed to clean up some old test files. New tests are safely saved.");
                }
            }

            if (allTestsCombined.length > 0) {
                await addJobLog(jobId, "INFO", JSON.stringify({
                    stage: 'COMPLETE',
                    label: `Successfully generated ${allTestsCombined.length} Supertest test files.`,
                    progress: 100,
                }));
            } else {
                await addJobLog(jobId, "INFO", JSON.stringify({
                    stage: 'COMPLETE',
                    label: "No Supertest integration test files were generated.",
                    progress: 100,
                }));
            }

            invalidateEndpointCache(snapshotId, job.snapshot?.rootDir);
            try {
                const { archiveVersionArtifact } = await import("./integrationVersionHistory.service.js");
                archiveVersionArtifact(job.snapshot?.rootDir, jobId, "AI_TESTS", {
                    count: allTestsCombined.length,
                    tests: allTestsCombined.map(t => ({ id: t.id, filePath: t.filePath, metaJson: t.metaJson, content: t.content })),
                    unresolvedEndpoints
                });
            } catch (_) {}
            if (unresolvedEndpoints.length > 0) {
                await addJobLog(jobId, "WARN", `⚠️ ${unresolvedEndpoints.length} endpoint(s) could not be generated (due to Gemini quota exhaustion or provider errors). Unresolved: ${unresolvedEndpoints.join(", ")}`);
            }
            await updateGenerationJobStatus({
                jobId,
                status: finalJobStatus === "PARTIAL" ? "SUCCESS" : finalJobStatus,
                progress: 100,
                resultJson: JSON.stringify({
                    count: allTestsCombined.length,
                    completelyCovered,
                    partialCovered,
                    completelyMissed,
                    unresolvedEndpoints
                })
            });
            // Notification follows the prepared commit.
            return { 
                success: finalJobStatus !== "FAILED", 
                count: allTestsCombined.length, 
                summary: { 
                    message: `Coverage: ${completelyCovered} Complete, ${partialCovered} Partial, ${completelyMissed} Missed.`,
                    unresolvedEndpoints,
                    status: finalJobStatus
                } 
            };
        }

        // ── Cypress E2E Generation Branch ──────────────────────────────────
        if (mode === "CYPRESS") {
            const cypressPrompt = buildCypressPrompt(payload);

            await updateGenerationJobStatus({ jobId, progress: 40 });

            await addJobLog(jobId, "INFO", "Calling Gemini AI model for Cypress test generation...");
            const cypressResponseText = await withGeminiFeature('system-test', () => generateText(cypressPrompt, selectedAiModel));

            if (!cypressResponseText) {
                throw new Error("Gemini returned an empty response for Cypress generation.");
            }

            await updateGenerationJobStatus({ jobId, progress: 80 });

            await addJobLog(jobId, "INFO", "Parsing and classifying Cypress test scenarios...");
            const { allTests, summary } = processCypressTests(cypressResponseText, {
                projectId,
                snapshotId,
            });

            await addJobLog(jobId, "INFO", "Cleaning up old Cypress tests for this snapshot...");
            await stagePreparedPublication(tx => tx.aiTest.deleteMany({
                where: { snapshotId, mode: "CYPRESS" },
            }));

            if (allTests.length > 0) {
                await stagePreparedPublication(tx => tx.aiTest.createMany({ data: allTests }));
                await addJobLog(jobId, "INFO", summary.message);
            } else {
                await addJobLog(jobId, "INFO", "No Cypress test files were generated.");
            }

            await updateGenerationJobStatus({ jobId, status: "SUCCESS", progress: 100 });
            // Completion notification is sent only after the prepared workspace commits.
            return { success: true, count: allTests.length, summary };
        }

        // ── Jest / Vitest Generation Branch (existing) ─────────────────────
        const finalPrompt = buildFinalPrompt(payload, { mode, hasJest, hasVitest });

        await updateGenerationJobStatus({ jobId, progress: 40 });

        // SCRUM-394: Call Gemini API
        await addJobLog(jobId, "INFO", "Calling Gemini AI model...");
        const responseText = await withGeminiFeature('unit-test', () => generateText(finalPrompt, selectedAiModel));

        // SCRUM-396: Validate AI response
        if (!responseText) {
            throw new Error("Gemini returned an empty response.");
        }

        await updateGenerationJobStatus({ jobId, progress: 80 });

        await addJobLog(jobId, "INFO", "Parsing AI response...");
        const { suggestions, tests } = processAiSuggestions(responseText, projectId, snapshotId);

        await addJobLog(jobId, "INFO", "Saving skeleton tests to database...");

        // Clean up old ones for this snapshot
        await stagePreparedPublication(tx => tx.aiTest.deleteMany({
            where: { snapshotId }
        }));
        await stagePreparedPublication(tx => tx.aiSuggestion.deleteMany({
            where: { snapshotId }
        }));

        // SCRUM-397: Generate mock suggestions
        if (suggestions.length > 0) {
            await stagePreparedPublication(tx => tx.aiSuggestion.createMany({
                data: suggestions
            }));
            await addJobLog(jobId, "INFO", `Saved ${suggestions.length} mock suggestions.`);
        } else {
            await addJobLog(jobId, "INFO", "No mock suggestions were generated.");
        }

        // SCRUM-398: Generate tests
        if (tests.length > 0) {
            let processedTests, summary;

            if (mode === "FULL") {
                const result = processFullTests(tests);
                processedTests = result.processedTests;
                summary = result.summary;
            } else {
                const result = processSkeletonTests(tests);
                processedTests = result.processedTests;
                summary = result.summary;
            }

            await stagePreparedPublication(tx => tx.aiTest.createMany({
                data: processedTests
            }));
            await addJobLog(jobId, "INFO", summary.message);
        } else {
            await addJobLog(jobId, "INFO", `No ${mode.toLowerCase()} test files were generated.`);
        }

        await updateGenerationJobStatus({
            jobId,
            status: "SUCCESS",
            progress: 100,
        });

        // Notify user
        // Completion notification is sent only after the prepared workspace commits.

        return { success: true, count: tests.length };
    } catch (error) {
        if (isJobCanceled(jobId, abortController.signal)) {
            return { success: false, canceled: true };
        }
        if (["Only queued jobs can start", "Cannot start a canceled job", "Job not found"].includes(error.message)) {
            console.warn(`[AiTestsJob ${jobId}] Ignored queue state error: ${error.message}`);
            return { success: false, skipped: true };
        }
        // SCRUM-395: Handle generation errors
        console.error(`[AiTestsJob ${jobId}] Failed:`, error);

        try {
            await addJobLog(jobId, "ERROR", `Pipeline Error: ${error.message}`);
        } catch (_) {}

        try {
            await updateGenerationJobStatus({
                jobId,
                status: "FAILED",
                progress: 100,
                errorMessage: error.message,
            });
        } catch (_) {}

        throw error;
    } finally {
        unregisterJobAbortController(jobId);
    }
};

export const processAiTestsJob = async jobId => {
    const job = await getJobById(jobId);
    if (!job) throw new ServiceError("Job not found", 404);
    let payload = {};
    try {
        payload = JSON.parse(job.payloadJson || "{}");
    } catch (error) {
        console.error(`[processAiTestsJob] Could not parse job payload ${jobId}:`, error);
    }
    if (payload.systemGenerationDraft === true) {
        return runJobInOperationWorkspace(jobId, () => processSystemGenerationJob(jobId));
    }
    try {
        const { project } = await resolveProjectAccess({ projectId: job.projectId, userId: job.userId, capability: "ai.use" });
        const admitted = await prisma.projectOperation.findUnique({ where: { primaryJobId: jobId } });
        const result = await withAiBusyNotifier(
            createThrottledBusyNotifier(async event => {
                if (isJobCanceled(jobId)) return;
                const latest = await prisma.job.findUnique({ where: { id: jobId }, select: { progress: true } }).catch(() => null);
                const progress = typeof latest?.progress === 'number' ? latest.progress : undefined;
                await addJobLog(jobId, 'WARN', event.message).catch(() => {});
                broadcastAiJobProgress(jobId, {
                    ...(progress !== undefined ? { progress } : {}),
                    stage: event.message,
                    message: event.message,
                    userId: job.userId,
                });
            }),
            () => withPreparedProjectWorkspace({
                projectId: job.projectId, snapshotId: job.snapshotId, userId: job.userId, primaryJobId: jobId,
                capability: "ai.use", expectedWorkspaceRevision: admitted?.capturedWorkspaceRevision ?? project.workspaceRevision,
                type: "AI_TESTS", input: JSON.parse(job.payloadJson || "{}"),
                publish: result => result?.success !== false,
            }, () => processAiTestsJobInWorkspace(jobId)),
        );
        if (!result?.skipped) await notificationService.createJobFinishedNotification(jobId);
        return result;
    } catch (error) {
        const failedAt = new Date();
        const current = await prisma.job
            .findUnique({ where: { id: jobId }, select: { startedAt: true } })
            .catch((readErr) => {
                console.warn(`[processAiTestsJob] Failed to read job ${jobId} startedAt:`, readErr?.message || readErr);
                return null;
            });
        const computeTimeMs = current?.startedAt
            ? Math.max(0, Math.round(failedAt.getTime() - new Date(current.startedAt).getTime()))
            : undefined;
        await prisma.job.updateMany({ where: { id: jobId, status: { in: ["QUEUED", "RUNNING"] } },
            data: { status: "FAILED", progress: 100, finishedAt: failedAt, ...(computeTimeMs !== undefined ? { computeTimeMs } : {}), errorMessage: error.message } }).catch((updateErr) => {
                console.error(`[processAiTestsJob] Failed to mark job ${jobId} FAILED:`, updateErr?.message || updateErr);
            });
        throw error;
    }
};
