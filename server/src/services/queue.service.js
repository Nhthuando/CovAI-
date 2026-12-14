import fs from 'fs';
import { operationTimeout, operationCanceled } from './systemOperationError.service.js';
import { acquireSnapshotLease } from './systemAssessmentWorkspace.service.js';
import { ServiceError } from '../utils/serviceError.js';
import { queueWorkerConfig } from '../utils/queueWorkerConfig.js';
import { Queue, Worker, FlowProducer } from 'bullmq';
import { processChatContextMaintenance } from './chatMemoryMaintenance.service.js';
import IORedis from 'ioredis';
import { processRunTestsJob } from './runTestsJob.service.js';
import { processAnalysisJob } from './analysisJob.service.js';
import { processAiTestsJob } from './aiTestsJob.service.js';
import { processAiSuggestJob } from './aiSuggestJob.service.js';
import { processBuildCfgJob } from './buildCfgJob.service.js';
import { processIngestJob, processUploadAndIngestJob } from './ingestJob.service.js';
import { processInstallDepsJob } from './installDeps.service.js';
import { processCoverageJob } from './coverageRunner.service.js';
import { processCodeHygieneJob } from './codeHygieneJob.service.js';
import { processPerformanceAnalysisJob } from './performanceJob.service.js';
import { processSupertestCoverageJob } from './supertestCoverageJob.service.js';
import { processQualityAnalysisJob } from './qualityAnalysisJob.service.js';
import { processSecurityAnalysisJob } from './securityScanJob.service.js';
import { processRunVitestJob } from "./runVitestJob.service.js";
import { processSystemTestAnalysisJob } from "./systemTestAnalysisJob.service.js";
import { processVitestCoverageJob } from './vitestCoverageJob.service.js';
import { processUnitTestSuggestJob, processUnitTestApplyJob } from './unitTestQueueJob.service.js';
import { processParseCoverageJob } from './scanWorkspaceJob.service.js';
import {
  getJobById,
  markJobRunning,
  markJobFailed,
  markQueuedJobFailed,
  createRunTestsJob,
} from './job.service.js';
import prisma from '../config/prisma.js';
import { runJobInOperationWorkspace } from './projectOperationWorkspace.service.js';
import { runPreparedSystemJob } from './projectSystemOperation.service.js';
import {requeueInterruptedProjectOperation} from './projectOperationRecovery.service.js';
import { normalizeDiskPath } from '../utils/snapshotWorkspace.js';

let isRedisConnected = false;
export const QUEUE_NAME = process.env.QUEUE_NAME || 'covai-jobs-main';
const activeExecutionJobIds = new Set();
export const isJobActivelyExecuting = (jobId) => Boolean(jobId && activeExecutionJobIds.has(jobId));
const durableOperationTypes = new Set(['INGEST', 'RUN_TESTS', 'ANALYSIS', 'AI_TESTS', 'AI_SUGGEST',
  'UNIT_TEST_SUGGEST', 'UNIT_TEST_APPLY',
  'SUPERTEST_COVERAGE', 'INSTALL_DEPS', 'RUN_VITEST_TESTS', 'VITEST_COVERAGE', 'PARSE_COVERAGE', 'BUILD_CFG', 'PERFORMANCE_ANALYSIS', 'CODE_HYGIENE', 'QUALITY_ANALYSIS', 'SECURITY_ANALYSIS', 'COVERAGE', 'SYSTEM_TEST_ANALYSIS', 'SYSTEM_TEST_ASSESSMENT',
  'SYSTEM_TEST_IMPROVEMENT', 'SYSTEM_TEST_MUTATION', 'AI_EVALUATION', 'AI_EVALUATION_PREPARE']);

const redisOptions = {
  maxRetriesPerRequest: null,
  retryStrategy(times) {
    if (process.env.NODE_ENV === 'test') {
      if (times > 2) return null;
      return 500;
    }
    return Math.min(times * 500, 3000);
  },
  enableOfflineQueue: true,
};

const connection = new IORedis(
  process.env.REDIS_URL || 'redis://localhost:6379',
  redisOptions,
);

if (connection && typeof connection.on === 'function') {
  connection.on('connect', () => {
    isRedisConnected = true;
    console.log('[Queue] Connected to Redis successfully.');
  });

  connection.on('ready', () => {
    isRedisConnected = true;
  });

  connection.on('close', () => {
    isRedisConnected = false;
  });

  connection.on('error', (err) => {
    isRedisConnected = false;
    if (process.env.NODE_ENV !== 'test') {
      console.warn(`[Queue] Redis connection error: ${err.message}`);
    }
  });
}

export const jobQueue = new Queue(QUEUE_NAME, { connection });
export const getSystemEvidenceRedis = () => {
  if(connection.status !== 'ready') throw new ServiceError('Redis must be ready for system evidence operations',503);
  return connection;
};
export const flowProducer = new FlowProducer({ connection });

if (typeof connection?.on === 'function') {
  connection.on('error', (err) => {
    isRedisConnected = false;
    if (process.env.NODE_ENV !== 'test') {
      console.warn(`[Redis Connection Error] ${err.message}`);
    }
  });
}

if (typeof jobQueue?.on === 'function') {
  jobQueue.on('error', (err) => {
    isRedisConnected = false;
    if (process.env.NODE_ENV !== 'test') {
      console.warn(`[BullMQ Queue Error] ${err.message}`);
    }
  });
}

if (typeof flowProducer?.on === 'function') {
  flowProducer.on('error', (err) => {
    if (process.env.NODE_ENV !== 'test') {
      console.warn(`[BullMQ FlowProducer Error] ${err.message}`);
    }
  });
}

export const executeJobDirectly = async (type, jobId, customData = {}) => {
  if (jobId) {
    const lifecycle = await prisma.job.findUnique({
      where: { id: jobId },
      select: { status: true },
    });
    if (lifecycle?.status === "PAUSED" || lifecycle?.status === "CANCELED") {
      console.log(`[DirectExecutor] Skipping ${lifecycle.status} job ${jobId}.`);
      return;
    }
  }
  if (jobId && activeExecutionJobIds.has(jobId)) {
    console.log(`[DirectExecutor] Skipping duplicate in-flight execution: type=${type}, jobId=${jobId}`);
    return;
  }
  if (jobId) activeExecutionJobIds.add(jobId);
  try {
    if (['RUN_TESTS','ANALYSIS','SUPERTEST_COVERAGE','INSTALL_DEPS','RUN_VITEST_TESTS','VITEST_COVERAGE','BUILD_CFG','PERFORMANCE_ANALYSIS','CODE_HYGIENE','QUALITY_ANALYSIS','SECURITY_ANALYSIS','COVERAGE'].includes(type)) {
      return await runJobInOperationWorkspace(jobId, () => executeUnscopedJob(type, jobId, customData));
    }
    return await executeUnscopedJob(type, jobId, customData);
  } finally {
    if (jobId) activeExecutionJobIds.delete(jobId);
  }
};

const executeUnscopedJob = async (type, jobId, customData = {}) => {
  console.log(`[DirectExecutor] Running job directly: type=${type}, jobId=${jobId}`);
  try {
    switch (type) {
      case 'AI_EVALUATION':
        await (await import('./aiEvaluation/runner.service.js')).processEvaluation(jobId);
        break;
      case 'AI_EVALUATION_PREPARE':
        await (await import('./aiEvaluation/runner.service.js')).processEvaluationPrepare(jobId);
        break;
      case 'CHAT_CONTEXT':
        await processChatContextMaintenance(customData);
        break;
      case 'RUN_TESTS':
        await processRunTestsJob(jobId, customData);
        break;
      case 'SUPERTEST_COVERAGE':
        await processSupertestCoverageJob(jobId);
        break;
      case 'SUPERTEST_COVERAGE_PIPELINE': {
        const installJobId = customData.installJobId ?? jobId;
        const supertestJobId = customData.supertestJobId;
        console.log(`[Queue] SUPERTEST_COVERAGE_PIPELINE started: installJob=${installJobId}, supertestJob=${supertestJobId}`);

        const installJob = await prisma.job.findUnique({ where: { id: installJobId }, select: { status: true, errorMessage: true } });
        const installStatus = installJob?.status ?? 'UNKNOWN';
        console.log(`[Queue] SUPERTEST_COVERAGE_PIPELINE reads INSTALL_DEPS status: installJob=${installJobId}, status=${installStatus}`);

        if (['QUEUED', 'RUNNING'].includes(installStatus)) {
          console.log(`[Queue] INSTALL_DEPS remains ${installStatus}; parent not released yet, so pipeline waits for child completion.`);
          return;
        }

        if (['FAILED', 'CANCELED'].includes(installStatus)) {
          const message = `Dependency installation failed; Supertest was not started. Reason: ${installJob?.errorMessage || 'Unknown error'}`;
          console.error(`[Queue] Install deps failed => parent will not start Supertest. installJobStatus=${installStatus}, supertestJob=${supertestJobId}`);
          if (supertestJobId) {
            const supertestJob = await prisma.job.findUnique({
              where: { id: supertestJobId },
              select: { id: true, status: true }
            });

            if (supertestJob && ['QUEUED', 'RUNNING'].includes(supertestJob.status)) {
              await prisma.job.update({
                where: { id: supertestJobId },
                data: {
                  status: 'FAILED',
                  errorMessage: message,
                  finishedAt: new Date(),
                },
              });
              console.log(`[Queue] Marked Supertest job ${supertestJobId} FAILED because dependency install failed.`);
            }
          }
          return;
        }

        if (installStatus !== 'SUCCESS') {
          console.warn(`[Queue] INSTALL_DEPS status is ${installStatus}; not eligible to run Supertest yet.`);
          return;
        }

        console.log(`[Queue] SUPERTEST_COVERAGE_PIPELINE became runnable: installJob=${installJobId} reached SUCCESS; starting processSupertestCoverageJob(${supertestJobId})`);
        if (supertestJobId) {
          await executeJobDirectly('SUPERTEST_COVERAGE', supertestJobId);
        }
        break;
      }
      case 'ANALYSIS':
        await processAnalysisJob(jobId);
        break;
      case 'QUALITY_ANALYSIS':
        await processQualityAnalysisJob(jobId);
        break;
      case 'SECURITY_ANALYSIS':
        await processSecurityAnalysisJob(jobId);
        break;
      case 'AI_TESTS':
        await processAiTestsJob(jobId);
        break;
      case 'AI_SUGGEST':
        await processAiSuggestJob(jobId);
        break;
      case 'UNIT_TEST_SUGGEST':
        await processUnitTestSuggestJob(jobId);
        break;
      case 'UNIT_TEST_APPLY':
        await processUnitTestApplyJob(jobId);
        break;
      case 'BUILD_CFG': {
        const dbJob = await getJobById(jobId);
        if (dbJob) await processBuildCfgJob(dbJob);
        break;
      }
      case 'PARSE_COVERAGE':
        await processParseCoverageJob(jobId);
        break;
      case 'PERFORMANCE_ANALYSIS':
        await processPerformanceAnalysisJob(jobId);
        break;
      case 'INGEST':
        if (customData.uploadTempPath) {
          await processUploadAndIngestJob(jobId, customData.uploadTempPath, customData.mimeType, customData.storagePath, { tempFile: true });
        } else {
          await processIngestJob(jobId);
        }
        break;
      case 'INSTALL_DEPS':
        await processInstallDepsJob(jobId);
        break;
      case 'COVERAGE':
        await processCoverageJob(jobId);
        break;
      case 'COVERAGE_PIPELINE':
        throw new ServiceError('Legacy coverage orchestration must be submitted again through the current coverage API',409,'OPERATION_CONTEXT_REQUIRED');
      case 'CODE_HYGIENE':
        await processCodeHygieneJob(jobId);
        break;
      case 'RUN_VITEST_TESTS':
        await processRunVitestJob(jobId);
        break;
      case 'VITEST_COVERAGE':
        await processVitestCoverageJob(jobId);
        break;
      case 'SYSTEM_TEST_ASSESSMENT':
      case 'SYSTEM_TEST_IMPROVEMENT':
      case 'SYSTEM_TEST_MUTATION': {
        const dbJob = await getJobById(jobId);
        let lease;
        for (let attempt = 0; attempt < 50; attempt++) {
          try { lease = await acquireSnapshotLease({redis: connection, snapshotId: dbJob.snapshotId}); break; }
          catch (error) { if (error.statusCode !== 409 || attempt === 49) throw error; await new Promise(resolve => setTimeout(resolve, 100)); }
        }
        const abortController = new AbortController();
        lease.signal = abortController.signal;
        const budget = setTimeout(()=>abortController.abort(operationTimeout()),20*60*1000);budget.unref();
        const heartbeat = setInterval(async () => {
          try {await lease.assertHeld();const current=await getJobById(jobId);if(current.status === 'CANCELED') abortController.abort(operationCanceled());else await (await import('./job.service.js')).addJobLog(jobId,'INFO','System evidence operation heartbeat');}
          catch (error) {abortController.abort(error);}
        },15000);
        heartbeat.unref();
        try {
          await runPreparedSystemJob(jobId,async()=>{
            if (type === 'SYSTEM_TEST_ASSESSMENT') await (await import('./systemAssessmentJob.service.js')).processSystemAssessmentJob(jobId,lease);
            if (type === 'SYSTEM_TEST_IMPROVEMENT') await (await import('./systemTestImprovementJob.service.js')).processSystemImprovementJob(jobId,lease);
            if (type === 'SYSTEM_TEST_MUTATION') await (await import('./systemMutationJob.service.js')).processSystemMutationJob(jobId,lease);
          },lease);
        } finally {clearTimeout(budget);clearInterval(heartbeat);await lease.release();}
        break;
      }
      case 'SYSTEM_TEST_ANALYSIS':
      case 'CYPRESS_SYSTEM_TEST':
      case 'CYPRESS_SYSTEM_COVERAGE':
      case 'PLAYWRIGHT_SYSTEM_TEST':
      case 'PLAYWRIGHT_SYSTEM_COVERAGE':
        await runPreparedSystemJob(jobId,()=>processSystemTestAnalysisJob(jobId));
        break;
      case 'GIT_PUSH':
      case 'GIT_PULL':
      case 'GIT_FETCH':
      case 'GIT_PUBLISH_REPO':
        await (await import('./gitJob.service.js')).processGitRemoteJob(type, jobId, customData);
        break;
      case 'SNAPSHOT_CAS_GC':
        await (await import('./snapshotCasGcJob.service.js')).processSnapshotCasGcJob(jobId, customData);
        break;
      default:
        console.warn(`[DirectExecutor] Unknown job type: ${type}`);
    }
  } catch (error) {
    console.error(`[DirectExecutor] Error executing job ${jobId} (${type}):`, error);
    try {
      const dbJob = await getJobById(jobId);
      if (dbJob && ['QUEUED', 'RUNNING'].includes(dbJob.status)) {
        await markJobFailed(jobId, error);
      }
    } catch (_) { }
    throw error;
  }
};

// Initialize Worker
const workerConfig = queueWorkerConfig();
const worker = workerConfig.enabled ? new Worker(
  QUEUE_NAME,
  async (job) => {
    const { type, jobId, ...customData } = job.data;
    console.log(`[Queue] ${type} BullMQ job started: bullJobId=${job.id}, prismaJobId=${jobId}`);

    try {
      console.log(`[Queue] job.data = ${JSON.stringify({ type, jobId, ...customData })}`);

      const isPipelineType = ['SUPERTEST_COVERAGE_PIPELINE', 'COVERAGE_PIPELINE'].includes(type);
      if (jobId && isPipelineType) {
        const lifecycle = await prisma.job.findUnique({
          where: { id: jobId },
          select: { status: true },
        });
        if (lifecycle?.status === "PAUSED" || lifecycle?.status === "CANCELED") {
          console.log(`[Queue] Skipping ${lifecycle.status} job ${jobId}.`);
          return;
        }
      } else if (jobId) {
        // Combine lifecycle status check and Worker Affinity Guard into a single DB round-trip.
        const dbJob = await prisma.job.findUnique({
          where: { id: jobId },
          select: {
            status: true,
            snapshotId: true,
            snapshot: { select: { rootDir: true, storagePath: true, source: true } },
          },
        });
        if (dbJob?.status === "PAUSED" || dbJob?.status === "CANCELED") {
          console.log(`[Queue] Skipping ${dbJob.status} job ${jobId}.`);
          return;
        }
        try {
          if (dbJob?.snapshot?.rootDir) {
            let localRoot = normalizeDiskPath(dbJob.snapshot.rootDir);
            if ((!localRoot || !fs.existsSync(localRoot)) && dbJob.snapshot.source === 'ZIP' && dbJob.snapshot.storagePath && dbJob.snapshotId) {
              try {
                const { extractZipSnapshot } = await import('./zipExtraction.service.js');
                await extractZipSnapshot(dbJob.snapshotId, dbJob.snapshot.storagePath);
                localRoot = normalizeDiskPath(dbJob.snapshot.rootDir);
              } catch (restoreErr) {
                console.warn(`[Queue Worker] Unable to restore ZIP snapshot ${dbJob.snapshotId} from storage:`, restoreErr?.message || restoreErr);
              }
            }
            if (!localRoot || !fs.existsSync(localRoot)) {
              console.warn(`[Queue Worker] Worker does not have local files for snapshot ${dbJob.snapshotId} (rootDir: ${dbJob.snapshot.rootDir}, resolved: ${localRoot}), skipping job ${jobId}`);
              return;
            }
          }
        } catch (affinityErr) {
          console.warn(`[Queue Worker] Worker affinity check warning for job ${jobId}:`, affinityErr?.message || affinityErr);
        }
      }

      if ((Number(job.attemptsStarted) > 1 || Number(job.stalledCounter) > 0)) {
        const candidateRecoveryIds = type === 'SUPERTEST_COVERAGE_PIPELINE'
          ? [customData.installJobId,customData.supertestJobId].filter(Boolean)
          : durableOperationTypes.has(type) ? [jobId] : [];
        const recoveryIds = candidateRecoveryIds.filter(recoveryJobId => !isJobActivelyExecuting(recoveryJobId));
        const requeueRequests = [];
        for (const recoveryJobId of recoveryIds) {
          const recovery = await requeueInterruptedProjectOperation({jobId:recoveryJobId});
          if (recovery.requeued) requeueRequests.push(recovery);
        }
        if (requeueRequests.length > 0) {
          console.warn(`[Queue] Requeued ${requeueRequests.length} interrupted durable operation(s); BullMQ delivery will be replaced.`);
          return {__covaiRequeue: requeueRequests};
        }
      }
      await executeJobDirectly(type, jobId, customData);
      console.log(`[Queue] Completed Job ${jobId} (Type: ${type})`);
    } catch (error) {
      if (error.code === 'OPERATION_STALE') {
        console.warn(`[Queue] Job ${jobId} (Type: ${type}) was superseded by a newer workspace revision (${error.code}: ${error.message}).`);
      } else {
        console.error(`[Queue] Error processing Job ${jobId} (Type: ${type}):`, error);
      }
      // Fallback to mark job failed if the handler didn't do it itself
      try {
        const dbJob = await getJobById(jobId);
        if (dbJob && dbJob.status === 'RUNNING') {
          await markJobFailed(jobId, error);
        } else if (dbJob && dbJob.status === 'QUEUED') {
          await markQueuedJobFailed(jobId, error);
        }
      } catch (fallbackError) {
        console.error(
          `[Queue] Unable to markJobFailed for Job ${jobId}:`,
          fallbackError,
        );
        try {
          await prisma.job.update({
            where: { id: jobId },
            data: { status: 'FAILED', errorMessage: error.message || 'Job execution failed', finishedAt: new Date() },
          });
        } catch (_) {}
      }
      throw error; // Let BullMQ know it failed
    }
  },
  { connection, concurrency: workerConfig.concurrency, lockDuration: 300_000, stalledInterval: 60_000 },
) : null;

worker?.on('completed', async (job, result) => {
  const requeueRequests = result?.__covaiRequeue;
  if (!Array.isArray(requeueRequests) || requeueRequests.length === 0) return;
  for (const request of requeueRequests) {
    try {
      await ensureQueuedJobDelivery({
        jobId: request.jobId,
        type: request.type,
        payloadJson: request.payload || {},
      });
      console.log(`[Queue] Replaced interrupted delivery for ${request.jobId} (${request.type}).`);
    } catch (error) {
      console.error(`[Queue] Failed to replace interrupted delivery for ${request.jobId}:`, error);
    }
  }
});

worker?.on('failed', (job, err) => {
  console.error(
    `[Queue] BullMQ reported Job ${job?.data?.jobId} failed with error: ${err.message}`,
  );
});

worker?.on('error', (err) => {
  if (process.env.NODE_ENV !== 'test') {
    console.error('[BullMQ Worker Error]', err.message);
  }
});

export const getQueueRuntimeTelemetry = () => {
  const redisReady = Boolean(isRedisConnected && connection?.status === 'ready');
  const workerActive = Boolean(workerConfig?.enabled && worker);
  return {
    isRedisConnected: redisReady,
    workerEnabled: workerActive,
    activeWorkers: workerActive ? workerConfig.concurrency : 0,
    runnerStatus: redisReady ? (workerActive ? 'READY' : 'API_ONLY') : 'DEGRADED',
  };
};

export const addJobToQueue = async (type, jobId, customData = {}, jobOptions = {}) => {
  if (['AI_EVALUATION', 'AI_EVALUATION_PREPARE'].includes(type) && connection.status !== 'ready') {
    throw new ServiceError('Redis must be ready before evaluation can be queued', 503, 'DEPENDENCY_UNAVAILABLE');
  }
  if (!isRedisConnected && process.env.NODE_ENV !== 'test') {
    if (durableOperationTypes.has(type)) throw new ServiceError('Redis must be ready before this operation can be queued',503,'DEPENDENCY_UNAVAILABLE');
    console.warn(`[Queue] Redis unavailable. Executing Job ${jobId} (${type}) directly in-memory...`);
    setTimeout(() => executeJobDirectly(type, jobId, customData), 10);
    return;
  }

  try {
    const dedupeKey = `${type}-${jobId}`.replace(/[^A-Za-z0-9_-]/g, '-');
    await jobQueue.add(type, { type, jobId, ...customData }, { jobId: dedupeKey, removeOnComplete: true, removeOnFail: true, ...jobOptions });
    console.log(`[Queue] Queued Job ${jobId} (Type: ${type}) with dedupe key ${dedupeKey}.`);
  } catch (redisErr) {
    if (durableOperationTypes.has(type)) throw new ServiceError('Unable to enqueue project operation; it remains queued for recovery',503,'DEPENDENCY_UNAVAILABLE');
    if (process.env.NODE_ENV !== 'test') {
      console.warn(`[Queue] Error adding job to Redis (${redisErr.message}). Falling back to direct in-memory execution...`);
      setTimeout(() => executeJobDirectly(type, jobId, customData), 10);
    } else {
      throw redisErr;
    }
  }
};

/**
 * Repair a persisted QUEUED job when its BullMQ delivery disappeared during a
 * Redis reconnect or a server restart. The database status is the source of
 * truth, so a missing delivery must not leave the job queued forever.
 */
export const ensureQueuedJobDelivery = async ({ jobId, type, payloadJson }) => {
  if (!jobId || !type || !durableOperationTypes.has(type)) return false;
  if (isJobActivelyExecuting(jobId)) return false;

  const ACTIVE_BULL_STATES = ["active", "waiting", "delayed", "prioritized", "waiting-children"];

  if (type === "SUPERTEST_COVERAGE") {
    const pipelineDedupeKey = `SUPERTEST_COVERAGE_PIPELINE-${jobId}-pipeline`.replace(/[^A-Za-z0-9_-]/g, "-");
    if (isJobActivelyExecuting(`${jobId}-pipeline`)) return false;
    const pipelineJob = await jobQueue.getJob(pipelineDedupeKey);
    if (pipelineJob) {
      const pipelineState = await pipelineJob.getState();
      if (ACTIVE_BULL_STATES.includes(pipelineState)) {
        return false;
      }
    }
  }

  const dedupeKey = `${type}-${jobId}`.replace(/[^A-Za-z0-9_-]/g, "-");
  const queuedJob = await jobQueue.getJob(dedupeKey);
  if (queuedJob) {
    const state = await queuedJob.getState();
    if (ACTIVE_BULL_STATES.includes(state)) {
      return false;
    }
    await queuedJob.remove();
  }

  let payload = {};
  if (payloadJson) {
    try {
      payload = typeof payloadJson === "string" ? JSON.parse(payloadJson) : payloadJson;
    } catch (error) {
      console.error(`[Queue] Could not parse payload while recovering job ${jobId}:`, error);
    }
  }

  await addJobToQueue(type, jobId, payload);
  console.warn(`[Queue] Requeued persisted QUEUED job with missing BullMQ delivery: ${jobId}`);
  return true;
};

/** Remove a waiting/delayed BullMQ delivery when its persisted job is paused. */
export const removeQueuedJob = async (type, jobId) => {
  const dedupeKey = `${type}-${jobId}`.replace(/[^A-Za-z0-9_-]/g, '-');
  const queuedJob = await jobQueue.getJob(dedupeKey);
  if (!queuedJob) return false;
  const state = await queuedJob.getState();
  if (!['waiting', 'delayed', 'prioritized', 'waiting-children'].includes(state)) return false;
  await queuedJob.remove();
  console.log(`[Queue] Removed paused waiting delivery ${dedupeKey}.`);
  return true;
};

/** Wait until an already-active delivery has observed Pause and left the worker. */
export const waitForJobDeliveryToFinish = async (type, jobId, timeoutMs = 10_000) => {
  const dedupeKey = `${type}-${jobId}`.replace(/[^A-Za-z0-9_-]/g, '-');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const queuedJob = await jobQueue.getJob(dedupeKey);
    if (!queuedJob) return;
    const state = await queuedJob.getState();
    if (!['active', 'waiting', 'delayed', 'prioritized', 'waiting-children'].includes(state)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new ServiceError('The paused worker is still shutting down; try Resume again in a moment', 409, 'JOB_STILL_ACTIVE');
};

/**
 * Creates a Supertest coverage pipeline with proper BullMQ dependency direction.
 */
export const addSupertestCoveragePipeline = async (installJobId, supertestJobId, options = {}) => {
  const pipelineJobId = `${supertestJobId}-pipeline`;

  if (!isRedisConnected && process.env.NODE_ENV !== 'test') {
    throw new ServiceError('Redis must be ready before this operation can be queued',503,'DEPENDENCY_UNAVAILABLE');
  }

  try {
    console.log(`[Queue] Creating Supertest pipeline: installJobId=${installJobId}, supertestJobId=${supertestJobId}, pipelineJobId=${pipelineJobId}`);

    const installQueueJobId = `INSTALL_DEPS-${installJobId}`.replace(/[^A-Za-z0-9_-]/g, '-');
    const pipelineQueueJobId = `SUPERTEST_COVERAGE_PIPELINE-${pipelineJobId}`.replace(/[^A-Za-z0-9_-]/g, '-');

    const flow = await flowProducer.add({
      name: 'SUPERTEST_COVERAGE_PIPELINE',
      queueName: QUEUE_NAME,
      data: {
        type: 'SUPERTEST_COVERAGE_PIPELINE',
        jobId: pipelineJobId,
        installJobId,
        supertestJobId,
      },
      opts: {
        jobId: pipelineQueueJobId,
        ...options,
      },
      children: [
        {
          name: 'INSTALL_DEPS',
          queueName: QUEUE_NAME,
          data: {
            type: 'INSTALL_DEPS',
            jobId: installJobId,
          },
          opts: {
            jobId: installQueueJobId,
            ...options,
          },
        },
      ],
    });

    console.log(`[Queue] Supertest pipeline created with flow=${JSON.stringify(flow)}`);
    return flow;
  } catch (error) {
    throw new ServiceError('Unable to enqueue Supertest pipeline; operations remain queued for recovery',503,'DEPENDENCY_UNAVAILABLE');
  }
};
