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
const fastScenarioGenerationEnabled = () => String(process.env.COVAI_FAST_SCENARIO_GENERATION ?? 'true').toLowerCase() !== 'false';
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
    const message = state === 'SUCCEEDED'
        ? 'Draft generated. Review the tests before applying.'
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
        scenarioCount: result.scenarioCount ?? null,
        verificationStatus: result.verificationStatus || null,
        error,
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
        const { createSystemGenerationDraft } = await import('./systemGenerationProposal.service.js');
        await addJobLog(jobId, 'INFO', 'Preparing your project for System Test generation');
        const isFastFrontend = payload.fastGeneration !== false && String(payload.executionMode || 'frontend').toLowerCase() !== 'full';
        if (isFastFrontend) {
            await addJobLog(jobId, 'INFO', 'Fast browser draft enabled: max 45s per AI request, 2 provider slots, 6 AI requests');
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
            fastGeneration: payload.fastGeneration !== false,
            signal,
            onProgress: async ({ stage, message, percent, attempt }) => {
                if (signal.aborted || isJobCanceled(jobId)) return;
                if (Number.isFinite(percent)) await updateJobProgress(jobId, percent);
                if (message || stage) await addJobLog(jobId, 'INFO', message || stage);
                if (Number.isFinite(attempt)) await addJobLog(jobId, 'INFO', `Verification attempt ${attempt}`);
            },
        });

        if (signal.aborted || isJobCanceled(jobId)) return { success: false, canceled: true };
        const result = {
            success: true,
            draftId: draft.aiTestId || null,
            scenarioCount: draft.scenarioCount ?? null,
            verificationStatus: draft.verificationStatus || null,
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
