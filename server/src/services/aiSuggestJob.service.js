import prisma from "../config/prisma.js";
import { currentProjectOperation, stagePreparedPublication, assertProjectOperationActive } from './projectOperationWorkspace.service.js';
import { withPreparedProjectWorkspace } from './projectWorkspacePreparation.service.js';
import { resolveProjectAccess } from './projectAccess.service.js';
import { getJobById, addJobLog } from "./job.service.js";
import { updateJobStatus } from "./jobUpdate.service.js";
import { buildAiPayload } from "./aiContextBuilder.service.js";
import { buildFinalPrompt } from "./aiPromptBuilder.service.js";
import { generateText as generateFeatureText } from './gemini.service.js';
import { withGeminiFeature } from './geminiRouting.service.js';
import { createThrottledBusyNotifier, withAiBusyNotifier } from './geminiPool.service.js';
const generateText = (...args) => withGeminiFeature('unit-test', () => generateFeatureText(...args));
import { processAiSuggestions } from "./aiSuggestionParser.service.js";

/**
 * Orchestrates the full AI Suggestion Pipeline
 */
export const processAiSuggestJob = async jobId => {
    if (currentProjectOperation()?.jobId === jobId) return processPreparedAiSuggestJob(jobId);
    const job = await getJobById(jobId);
    const access = await resolveProjectAccess({projectId:job.projectId,userId:job.userId,capability:'ai.use'});
    const operation = await prisma.projectOperation.findUnique({where:{primaryJobId:jobId}});
    return withPreparedProjectWorkspace({projectId:job.projectId,snapshotId:job.snapshotId,userId:job.userId,
        capability:'ai.use',expectedWorkspaceRevision:operation?.capturedWorkspaceRevision ?? access.project.workspaceRevision,
        primaryJobId:jobId,type:'AI_SUGGEST',publish:false},()=>processPreparedAiSuggestJob(jobId));
};

const updateSuggestionJobStatus = async input => {
    if (['SUCCESS','FAILED'].includes(input.status) && currentProjectOperation()?.preparedPublications) return stagePreparedPublication(tx=>updateJobStatus(input,tx));
    await assertProjectOperationActive();
    return updateJobStatus(input);
};

const processPreparedAiSuggestJob = async (jobId) => {
    try {
        const job = await getJobById(jobId);

        // SCRUM-309: Update job status
        await updateSuggestionJobStatus({
            jobId,
            status: "RUNNING",
            progress: 5,
        });

        const { snapshotId, projectId } = job;

        const project = await prisma.project.findUnique({
            where: { id: projectId },
            select: { hasJest: true }
        });
        const hasJest = project ? project.hasJest : false;

        // SCRUM-307: Build context
        await addJobLog(jobId, "INFO", "Building AI Context Payload...");
        const aiPayloadResult = await buildAiPayload(snapshotId);
        const payload = aiPayloadResult.payload;
        
        await updateSuggestionJobStatus({ jobId, progress: 30 });

        // Build Prompt
        await addJobLog(jobId, "INFO", "Constructing final prompt...");
        // Assuming we want FULL mode testing by default, but it can be configured
        const finalPrompt = buildFinalPrompt(payload, { mode: "FULL", hasJest });
        
        await updateSuggestionJobStatus({ jobId, progress: 40 });

        // SCRUM-312: Call Gemini
        await addJobLog(jobId, "INFO", "Calling Gemini AI model...");
        const responseText = await withAiBusyNotifier(
            createThrottledBusyNotifier(async event => {
                await addJobLog(jobId, "WARN", event.message).catch(() => {});
                if (global.io && job.userId) {
                    global.io.to(`user:${job.userId}`).emit("job:progress", {
                        jobId,
                        progress: 40,
                        stage: event.message,
                        message: event.message,
                        status: "RUNNING",
                        updatedAt: new Date().toISOString(),
                    });
                }
            }),
            () => generateText(finalPrompt, JSON.parse(job.payloadJson || '{}').model || null, {
                requestTimeoutMs: 45000,
                totalTimeoutMs: 90000,
                maxAttempts: 1,
                retryBaseDelayMs: 250,
            }),
        );
        
        if (!responseText) {
            throw new Error("Gemini returned an empty response.");
        }

        await updateSuggestionJobStatus({ jobId, progress: 80 });

        // SCRUM-311: Parse response
        await addJobLog(jobId, "INFO", "Parsing AI response...");
        const { suggestions, tests } = processAiSuggestions(responseText, projectId, snapshotId);

        // SCRUM-310: Save suggestions
        await addJobLog(jobId, "INFO", "Saving suggestions and tests to database...");
        
        // Remove existing suggestions and tests for this snapshot to prevent duplicates
        await stagePreparedPublication(tx => tx.aiSuggestion.deleteMany({
            where: { snapshotId }
        }));
        await stagePreparedPublication(tx => tx.aiTest.deleteMany({
            where: { snapshotId }
        }));

        if (suggestions.length > 0) {
            await stagePreparedPublication(tx => tx.aiSuggestion.createMany({
                data: suggestions
            }));
            await addJobLog(jobId, "INFO", `Saved ${suggestions.length} suggestions.`);
        } else {
            await addJobLog(jobId, "INFO", "No suggestions were generated by the AI.");
        }

        if (tests.length > 0) {
            await stagePreparedPublication(tx => tx.aiTest.createMany({
                data: tests
            }));
            await addJobLog(jobId, "INFO", `Saved ${tests.length} test files.`);
        } else {
            await addJobLog(jobId, "INFO", "No test files were generated by the AI.");
        }

        await updateSuggestionJobStatus({
            jobId,
            status: "SUCCESS",
            progress: 100,
        });

        return { success: true, count: suggestions.length };
    } catch (error) {
        console.error(`[AiSuggestJob ${jobId}] Failed:`, error);
        
        await addJobLog(jobId, "ERROR", `Pipeline Error: ${error.message}`);
        
        await updateSuggestionJobStatus({
            jobId,
            status: "FAILED",
            errorMessage: error.message,
        });

        throw error;
    }
};
