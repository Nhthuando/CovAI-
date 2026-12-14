import { randomUUID } from 'node:crypto';
import { ServiceError } from '../utils/serviceError.js';
import prisma from '../config/prisma.js';
import { isJobCanceled, registerJobAbortController, unregisterJobAbortController } from './jobCancellation.service.js';

const tasks = new Map();
const retentionMs = 30 * 60 * 1000;

const parseJobPayload = (payloadJson) => {
    if (!payloadJson) return {};
    try {
        const payload = typeof payloadJson === 'string' ? JSON.parse(payloadJson) : payloadJson;
        return payload && typeof payload === 'object' ? payload : {};
    } catch (error) {
        console.warn('[systemGenerationTask] Could not parse persisted generation payload:', error?.message || error);
        return {};
    }
};

const parseJobResult = (resultJson) => {
    if (!resultJson) return {};
    try {
        const result = typeof resultJson === 'string' ? JSON.parse(resultJson) : resultJson;
        return result && typeof result === 'object' ? result : {};
    } catch (error) {
        console.warn('[systemGenerationTask] Could not parse persisted generation result:', error?.message || error);
        return {};
    }
};

const generationFramework = mode => String(mode || '').toUpperCase() === 'CYPRESS' ? 'cypress' : 'playwright';
const fastScenarioGenerationEnabled = () => String(process.env.COVAI_FAST_SCENARIO_GENERATION ?? 'false').toLowerCase() === 'true';
const generationTimeoutMs = payload => {
    const isFastFrontend = payload?.fastGeneration !== false && String(payload?.executionMode || 'frontend').toLowerCase() !== 'full';
    const fallback = isFastFrontend ? 6 * 60 * 1000 : 20 * 60 * 1000;
    const configured = Number.parseInt(process.env.SYSTEM_FAST_GENERATION_TIMEOUT_MS || '', 10);
    return isFastFrontend && Number.isFinite(configured) && configured > 0 ? configured : fallback;
};

const persistedTaskView = job => {
    if (!job) return null;
    const payload = parseJobPayload(job.payloadJson);
    if (payload.systemGenerationDraft !== true) return null;

    const result = parseJobResult(job.resultJson);
    const latestLog = Array.isArray(job.logs) ? job.logs[0] : null;
    const state = job.status === 'SUCCESS'
        ? 'SUCCEEDED'
        : job.status === 'FAILED'
            ? 'FAILED'
            : job.status === 'CANCELED'
                ? 'CANCELED'
                : job.status;
    const externalVars = Array.isArray(result.externalRequirements)
        ? [...new Set(result.externalRequirements.flatMap(r => r?.variables || []).filter(Boolean))]
        : [];
    const envHint = externalVars.length
        ? ` Configure ${externalVars.join(', ')} in Test setup before running.`
        : (result.disabledControls ? ' A control was disabled — check service keys in Test setup.' : '');
    const message = state === 'SUCCEEDED'
        ? (result.applied
            ? (externalVars.length
                ? `System tests generated and applied.${envHint}`
                : 'System tests generated and applied. Ready to run.')
            : result.incomplete
                ? `Partial draft saved (${result.coveredCases ?? 0}/${result.totalCases ?? 0} planned cases covered).${envHint || ' Review or apply the verified tests.'}`
                : `Draft generated.${envHint || ' Review the tests before applying.'}`)
        : state === 'FAILED'
            ? (job.errorMessage || 'Test generation failed. Try again.')
            : latestLog?.message || (state === 'QUEUED' ? 'Queued for generation' : 'Preparing your project');
    const error = state === 'FAILED'
        ? {
            message,
            code: result.code || null,
            ...(Array.isArray(result.scenarios) ? { scenarios: result.scenarios } : {}),
        }
        : null;

    return {
        id: job.id,
        projectId: job.projectId,
        state,
        stage: state === 'SUCCEEDED' || state === 'FAILED' || state === 'CANCELED' ? 'DONE' : (state === 'QUEUED' ? 'QUEUED' : 'RUNNING'),
        message,
        percent: Math.max(0, Math.min(100, Number(job.progress || 0))),
        attempt: Number(result.attempt || 0),
        maxAttempts: 3,
        framework: generationFramework(payload.mode),
        startedAt: job.startedAt ? new Date(job.startedAt).toISOString() : null,
        finishedAt: job.finishedAt ? new Date(job.finishedAt).toISOString() : null,
        draftId: result.draftId || null,
        applied: Boolean(result.applied),
        filePath: result.filePath || null,
        scenarioCount: result.scenarioCount ?? null,
        verificationStatus: result.verificationStatus || null,
        error,
        ...(result.incomplete ? { incomplete: true } : {}),
        ...(result.disabledControls ? { disabledControls: true } : {}),
        ...(Array.isArray(result.externalRequirements) && result.externalRequirements.length > 0
            ? { externalRequirements: result.externalRequirements }
            : {}),
        ...(result.coveredCases != null ? { coveredCases: result.coveredCases } : {}),
        ...(result.totalCases != null ? { totalCases: result.totalCases } : {}),
        ...(result.coverage ? { coverage: result.coverage } : {}),
        ...(result.runtimeVerification ? { runtimeVerification: result.runtimeVerification } : {}),
    };
};

/**
 * Returns the durable System Test generation task from the project Job table.
 * Generation used to live only in an in-memory Map, which made it invisible to
 * the unified Job Queue and lost its state after a server restart.
 */
export async function getPersistedSystemGenerationTask(snapshotId) {
    const jobs = await prisma.job.findMany({
        where: { snapshotId, type: 'AI_TESTS' },
        orderBy: { createdAt: 'desc' },
        take: 20,
        select: {
            id: true,
            projectId: true,
            status: true,
            progress: true,
            payloadJson: true,
            resultJson: true,
            errorMessage: true,
            startedAt: true,
            finishedAt: true,
            logs: {
                orderBy: { createdAt: 'desc' },
                take: 1,
                select: { message: true },
            },
        },
    });
    const view = jobs.map(persistedTaskView).find(Boolean) || null;
    if (!view) return null;
    if (view.state === 'SUCCEEDED' && view.draftId && typeof prisma.aiTest?.findFirst === 'function') {
        if (view.applied) {
            const finishedMs = view.finishedAt ? Date.parse(view.finishedAt) : 0;
            if (!Number.isFinite(finishedMs) || Date.now() - finishedMs > 2 * 60 * 1000) {
                return null;
            }
            return view;
        }
        const activeDraft = await prisma.aiTest.findFirst({
            where: { id: view.draftId, snapshotId, status: 'DRAFT' },
            select: { id: true },
        });
        if (!activeDraft) return null;
    }
    return view;
}

/** Enqueues a durable System Test draft-generation task. */
export async function enqueueSystemGenerationTask({ snapshotId, projectId, userId, framework, targetRoutes = [], executionMode = 'frontend', model = null, draftId = null, fastGeneration = fastScenarioGenerationEnabled() }) {
    const { createAiTestsJob } = await import('./job.service.js');
    const job = await createAiTestsJob({
        projectId,
        snapshotId,
        userId,
        mode: framework === 'cypress' ? 'CYPRESS' : 'PLAYWRIGHT_E2E',
        executionMode,
        targetRoutes,
        model,
        draftId,
        fastGeneration,
        systemGenerationDraft: true,
    });
    if (!job.reused) {
        const { addJobToQueue } = await import('./queue.service.js');
        await addJobToQueue('AI_TESTS', job.id, { projectId, snapshotId, userId });
    }
    return persistedTaskView({ ...job, logs: [] });
}

export async function cancelPersistedSystemGenerationTask(snapshotId) {
    const { cancelJob } = await import('./job.service.js');
    const current = await getPersistedSystemGenerationTask(snapshotId);
    if (!current || !['QUEUED', 'RUNNING', 'PAUSED'].includes(current.state)) return current;
    await cancelJob(current.id);
    return getPersistedSystemGenerationTask(snapshotId);
}

/** BullMQ worker handler for the durable System Test draft-generation job. */
export async function processSystemGenerationJob(jobId) {
    const {
        addJobLog,
        getJobById,
        markJobFailed,
        markJobRunning,
        markJobSuccess,
        updateJobProgress,
    } = await import('./job.service.js');
    const cancellation = new AbortController();
    registerJobAbortController(jobId, cancellation);
    try {
        const job = await getJobById(jobId);
        if (!job) throw new ServiceError('Job not found', 404);
        if (['CANCELED', 'SUCCESS', 'FAILED'].includes(job.status) || isJobCanceled(jobId)) {
            return { success: false, canceled: job.status === 'CANCELED' };
        }
        if (job.status === 'QUEUED') await markJobRunning(jobId);

        const payload = parseJobPayload(job.payloadJson);
        const { createSystemGenerationDraft, applySystemGenerationDraft } = await import('./systemGenerationProposal.service.js');
        await addJobLog(jobId, 'INFO', 'Preparing your project for System Test generation');
        const isFastDraft = payload.fastGeneration === true;
        if (isFastDraft) {
            await addJobLog(jobId, 'INFO', 'Fast System Test generation enabled (draft syntax check without live test execution)');
        } else {
            await addJobLog(jobId, 'INFO', 'Verified System Test generation enabled: live page inspection + real Playwright verification & auto-repair');
        }
        const signal = AbortSignal.any([cancellation.signal, AbortSignal.timeout(generationTimeoutMs(payload))]);
        const draft = await createSystemGenerationDraft({
            snapshotId: job.snapshotId,
            userId: job.userId,
            draftId: payload.draftId || undefined,
            framework: generationFramework(payload.mode),
            targetRoutes: Array.isArray(payload.targetRoutes) ? payload.targetRoutes : [],
            executionMode: payload.executionMode || 'frontend',
            model: payload.model || null,
            fastGeneration: isFastDraft,
            signal,
            onProgress: async ({ stage, message, percent, attempt }) => {
                if (signal.aborted || isJobCanceled(jobId)) return;
                if (Number.isFinite(percent)) await updateJobProgress(jobId, percent);
                if (message || stage) await addJobLog(jobId, 'INFO', message || stage);
                if (Number.isFinite(attempt)) await addJobLog(jobId, 'INFO', `Verification attempt ${attempt}`);
            },
        });

        if (signal.aborted || isJobCanceled(jobId)) return { success: false, canceled: true };

        let applied = false;
        let versionId = null;
        const planItems = draft?.testPlan?.items || [];
        const outstanding = planItems.filter(item => item.status !== 'COVERED');
        const externalRequirements = Array.isArray(draft?.externalRequirements)
            ? draft.externalRequirements
            : [];
        const externalVars = [...new Set(externalRequirements.flatMap(r => r?.variables || []).filter(Boolean))];
        const disabledControls = externalRequirements.length > 0 || Boolean(draft?.droppedScenarios?.some(({ error }) =>
            /element is not enabled|locator resolved to <[^>]*\bdisabled\b/i.test(error || '')));
        if (externalVars.length > 0) {
            await addJobLog(
                jobId,
                'WARN',
                `External service keys required for ${externalRequirements.reduce((n, r) => n + (r?.scenarios?.length || 0), 0)} scenario(s): configure ${externalVars.join(', ')} in Test setup before running.`,
            );
        }
        if (outstanding.length) {
            const total = planItems.length;
            const covered = total - outstanding.length;
            const reason = outstanding.find(item => item.reason)?.reason || 'Check the draft for validation details.';
            const hint = disabledControls ? 'A control was disabled. Check service keys in Test setup. ' : '';
            if (Number(draft?.scenarioCount || 0) <= 0 && covered <= 0) {
                throw new ServiceError(
                    `Generation incomplete. 0/${total} planned cases covered. ${hint}${reason}`,
                    422, 'SYSTEM_PLAN_INCOMPLETE',
                );
            }
            await addJobLog(
                jobId,
                'WARN',
                `Partial draft saved for review (${covered}/${total} planned cases covered). ${hint}${reason}`,
            );
        } else if (draft?.aiTestId && draft?.candidateHash) {
            try {
                await updateJobProgress(jobId, 96);
                await addJobLog(jobId, 'INFO', 'Applying generated System Tests to workspace...');
                const appliedRes = await applySystemGenerationDraft({
                    snapshotId: job.snapshotId,
                    draftId: draft.aiTestId,
                    userId: job.userId,
                    input: {
                        expectedCandidateHash: draft.candidateHash,
                        reviewed: true,
                        approveSharedSetup: true,
                        autoApply: true,
                    },
                });
                applied = Boolean(appliedRes?.applied || appliedRes?.reused);
                versionId = appliedRes?.versionId || null;
                if (applied && Number.isSafeInteger(appliedRes?.workspaceRevision)) {
                    const { advanceCurrentOperationWorkspaceRevision } = await import('./projectOperationWorkspace.service.js');
                    advanceCurrentOperationWorkspaceRevision(appliedRes.workspaceRevision);
                }
            } catch (applyError) {
                console.warn(
                    `[systemGenerationJob ${jobId}] Auto-apply skipped, keeping draft for manual review:`,
                    applyError?.message || applyError,
                );
                await addJobLog(
                    jobId,
                    'WARN',
                    `Auto-apply skipped (${applyError?.message || 'conflict'}); draft kept for review.`,
                );
            }
        }

        const result = {
            success: true,
            draftId: draft.aiTestId || null,
            applied,
            versionId,
            filePath: draft.filePath || null,
            scenarioCount: draft.scenarioCount ?? null,
            verificationStatus: draft.verificationStatus || null,
            ...(draft.runtimeVerification ? { runtimeVerification: draft.runtimeVerification } : {}),
            ...(draft.runtimeVerification?.coverage ? { coverage: draft.runtimeVerification.coverage } : {}),
            ...(externalRequirements.length > 0 ? { externalRequirements, disabledControls: true } : {}),
            ...(outstanding.length > 0 ? {
                incomplete: true,
                coveredCases: planItems.length - outstanding.length,
                totalCases: planItems.length,
                ...(disabledControls ? { disabledControls: true } : {}),
            } : {}),
        };
        await markJobSuccess(jobId, result);
        return result;
    } catch (error) {
        const current = await getJobById(jobId).catch((readError) => {
            console.error(`[systemGenerationJob ${jobId}] Could not read failed job:`, readError);
            return null;
        });
        if (current?.status === 'CANCELED' || isJobCanceled(jobId)) return { success: false, canceled: true };
        console.error(`[systemGenerationJob ${jobId}] Generation failed:`, error);
        try {
            await addJobLog(jobId, 'ERROR', error?.message || 'System Test generation failed');
            if (current?.status === 'RUNNING') await markJobFailed(jobId, error);
        } catch (finalizationError) {
            console.error(`[systemGenerationJob ${jobId}] Failed to persist failure:`, finalizationError);
        }
        throw error;
    } finally {
        unregisterJobAbortController(jobId);
    }
}

function taskView(task) {
    return { ...task.view, error: task.view.error && { ...task.view.error } };
}

function isAiProviderBusy(error) {
    return !error?.statusCode &&
        (error?.status === 503 || error?.status === 429 ||
            /\b(503|429)\b|high demand|overloaded|Service Unavailable/i.test(String(error?.message || '')));
}

function finishTask(task, changes) {
    Object.assign(task.view, changes, { stage: 'DONE', finishedAt: new Date().toISOString() });
}

export function getSystemGenerationTask(snapshotId) {
    const now = Date.now();
    for (const [id, { view }] of tasks) {
        if (view.finishedAt && now - Date.parse(view.finishedAt) >= retentionMs) tasks.delete(id);
    }
    const task = tasks.get(snapshotId);
    return task ? taskView(task) : null;
}

export function startSystemGenerationTask({ snapshotId, framework, run }) {
    const current = getSystemGenerationTask(snapshotId);
    if (current?.state === 'RUNNING') {
        const error = new ServiceError('Test generation is already running for this project.', 409, 'GENERATION_IN_PROGRESS');
        error.details = { task: current };
        throw error;
    }

    const cancellation = new AbortController();
    const signal = AbortSignal.any([cancellation.signal, AbortSignal.timeout(20 * 60 * 1000)]);
    const view = {
        id: randomUUID(),
        state: 'RUNNING',
        stage: 'PREPARING',
        message: 'Preparing your project',
        percent: 2,
        attempt: 0,
        maxAttempts: 3,
        framework,
        startedAt: new Date().toISOString(),
        finishedAt: null,
        draftId: null,
        scenarioCount: null,
        verificationStatus: null,
        error: null,
    };
    const task = { view, cancellation };
    tasks.set(snapshotId, task);

    const onProgress = ({ stage, message, percent, attempt }) => {
        if (view.state !== 'RUNNING' || signal.aborted) return;
        if (stage !== undefined) view.stage = stage;
        if (message !== undefined) view.message = message;
        if (percent !== undefined) view.percent = Math.max(view.percent, percent);
        if (attempt !== undefined) view.attempt = attempt;
    };

    Promise.resolve()
        .then(() => {
            signal.throwIfAborted();
            return run({ signal, onProgress });
        })
        .then((draft) => {
            signal.throwIfAborted();
            finishTask(task, {
                state: 'SUCCEEDED',
                message: 'Draft generated. Review the tests before applying.',
                percent: 100,
                draftId: draft.aiTestId ?? null,
                scenarioCount: draft.scenarioCount ?? null,
                verificationStatus: draft.verificationStatus ?? null,
            });
        })
        .catch((error) => {
            if (cancellation.signal.aborted) {
                finishTask(task, { state: 'CANCELED', message: 'Test generation canceled.' });
                return;
            }
            const showMessage = error instanceof ServiceError && error.statusCode < 500;
            if (!error?.statusCode || error.statusCode >= 500) {
                console.error('[systemGenerationTask] Generation failed:', error);
            }
            const code = isAiProviderBusy(error) ? 'AI_PROVIDER_BUSY' : error?.code || null;
            const message = code === 'AI_REQUEST_TIMEOUT'
                ? 'The AI took too long to answer. Try again in a moment.'
                : showMessage ? error.message : 'Test generation failed. Try again.';
            const scenarios = showMessage ? error.details?.droppedScenarios : undefined;
            finishTask(task, { state: 'FAILED', message, error: { message, code, ...(scenarios && { scenarios }) } });
        });

    return taskView(task);
}

export function cancelSystemGenerationTask(snapshotId) {
    const current = getSystemGenerationTask(snapshotId);
    if (current?.state === 'RUNNING') tasks.get(snapshotId).cancellation.abort();
    return current;
}

// Once its draft is applied, a finished task has nothing left to review.
export function clearAppliedSystemGenerationTask(snapshotId, draftId) {
    const task = tasks.get(snapshotId);
    if (task && task.view.state === 'SUCCEEDED' && task.view.draftId === draftId) tasks.delete(snapshotId);
}

export function __resetSystemGenerationTasksForTest() {
    for (const { cancellation, view } of tasks.values()) {
        if (view.state === 'RUNNING') cancellation.abort();
    }
    tasks.clear();
}
