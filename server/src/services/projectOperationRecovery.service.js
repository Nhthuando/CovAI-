import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import prisma from '../config/prisma.js';
import {publishProjectEvent,deliverProjectEvent} from './projectEvent.service.js';

const serverRoot = fileURLToPath(new URL('../../', import.meta.url));
const operationWorkspaceParent = path.resolve(serverRoot, '.covai-temp', 'collaboration-operations');

const ACTIVE_OPERATION_STATUSES = ['ADMITTED', 'QUEUED', 'RUNNING'];
// A RUNNING operation with no job log for this long is treated as orphaned.
const RUNNING_RECOVERY_IDLE_MS = Number(process.env.COVAI_RUNNING_RECOVERY_IDLE_MS || 10 * 60 * 1000);

const parseJobPayload = payloadJson => {
    if (!payloadJson) return {};
    try { return typeof payloadJson === 'string' ? JSON.parse(payloadJson) : payloadJson; }
    catch (error) {
        console.error('[ProjectOperationRecovery] Could not parse persisted job payload:', error);
        return {};
    }
};

// A BullMQ redelivery is not proof that the whole server restarted. If the
// durable operation is still RUNNING and truly idle (not actively running in
// this worker or logging recently), reset both database records to QUEUED
// and let the normal worker path execute it again from a clean workspace.
const ACTIVE_REQUEUE_GUARD_MS = Number(process.env.COVAI_ACTIVE_REQUEUE_GUARD_MS || 60 * 1000);

export const requeueInterruptedProjectOperation = async ({jobId, db = prisma}) => {
    if (!jobId) return {requeued: false};
    try {
        const { isJobActivelyExecuting } = await import('./queue.service.js');
        if (isJobActivelyExecuting?.(jobId)) {
            return {requeued: false, reason: 'ACTIVE_IN_PROCESS'};
        }
    } catch (err) {
        console.warn(`[ProjectOperationRecovery] Could not check active execution for ${jobId}:`, err?.message || err);
    }
    const operation = await db.projectOperation.findUnique({
        where: {primaryJobId: jobId},
        select: {id: true, projectId: true, status: true, primaryJobId: true},
    });
    if (!operation) return {requeued: false};

    const txResult = await db.$transaction(async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${operation.projectId}, 0))`;
        const current = await tx.projectOperation.findUnique({
            where: {id: operation.id},
            select: {id: true, projectId: true, status: true, primaryJobId: true},
        });
        const job = await tx.job.findUnique({
            where: {id: jobId},
            select: {id: true, type: true, status: true, payloadJson: true, startedAt: true},
        });
        if (!current || !job || !ACTIVE_OPERATION_STATUSES.includes(current.status)) {
            return {requeued: false};
        }
        // PUBLISHING is intentionally excluded: publication may already have
        // committed results and must not be started a second time.
        if (job.status !== 'RUNNING' || current.status === 'PUBLISHING') {
            return {requeued: false};
        }

        // Guard against false BullMQ stall redeliveries: if the job started or
        // wrote a log/output within the guard window, it is still alive.
        const [lastLog, lastOutput] = await Promise.all([
            tx.jobLog?.findFirst
                ? tx.jobLog.findFirst({ where: { jobId }, orderBy: { createdAt: 'desc' }, select: { createdAt: true } }).catch(() => null)
                : Promise.resolve(null),
            tx.jobOutput?.findUnique
                ? tx.jobOutput.findUnique({ where: { jobId }, select: { updatedAt: true } }).catch(() => null)
                : Promise.resolve(null),
        ]);
        const latestActivityMs = Math.max(
            job.startedAt ? new Date(job.startedAt).getTime() : 0,
            lastLog?.createdAt ? new Date(lastLog.createdAt).getTime() : 0,
            lastOutput?.updatedAt ? new Date(lastOutput.updatedAt).getTime() : 0,
        );
        if (latestActivityMs > 0 && Date.now() - latestActivityMs < ACTIVE_REQUEUE_GUARD_MS) {
            return {requeued: false, reason: 'RECENT_ACTIVITY'};
        }

        await tx.projectOperation.update({where: {id: current.id}, data: {status: 'QUEUED'}});
        await tx.job.update({
            where: {id: job.id},
            data: {
                status: 'QUEUED',
                progress: 0,
                startedAt: null,
                finishedAt: null,
                computeTimeMs: null,
                errorMessage: null,
            },
        });
        await tx.jobLog.create({
            data: {
                jobId: job.id,
                level: 'WARN',
                message: 'Worker delivery was interrupted; the coverage operation was returned to the queue for retry.',
            },
        });
        return {
            requeued: true,
            operationId: current.id,
            jobId: job.id,
            type: job.type,
            payload: parseJobPayload(job.payloadJson),
        };
    }, {maxWait: 10000, timeout: 15000});
    if (txResult?.requeued && txResult.operationId && /^[A-Za-z0-9_-]+$/.test(txResult.operationId)) {
        const opDir = path.resolve(operationWorkspaceParent, txResult.operationId);
        if (opDir.startsWith(operationWorkspaceParent + path.sep)) {
            await fs.rm(opDir, { recursive: true, force: true }).catch(() => {});
        }
    }
    return txResult;
};

// Trusted queue recovery, never an HTTP/user authorization shortcut. A stalled
// delivery lost queue ownership: fence the old writer rather than reuse its
// half-computed workspace. Retain all files/journals for normal guarded recovery.
export const failInterruptedProjectOperation = async ({jobId,db = prisma}) => {
    const operation = await db.projectOperation.findUnique({where:{primaryJobId:jobId}});
    if (!operation) return {interrupted:false};
    const result = await db.$transaction(async tx=>{
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${operation.projectId}, 0))`;
        const current = await tx.projectOperation.findUnique({where:{id:operation.id}});
        const job = await tx.job.findUnique({where:{id:jobId}});
        if (!current || !job || !['ADMITTED','QUEUED','RUNNING','PUBLISHING'].includes(current.status)) return {interrupted:false};
        const terminal = ['SUCCESS','FAILED','CANCELED'].includes(job.status);
        const status = terminal ? job.status : 'FAILED';
        await tx.projectOperation.update({where:{id:current.id},data:{status}});
        if (!terminal) await tx.job.update({where:{id:jobId},data:{status:'FAILED',finishedAt:new Date(),
            errorMessage:'The run was interrupted because the CovAI server restarted. Start it again. (WORKER_INTERRUPTED)'}});
        const event = await publishProjectEvent({tx,projectId:current.projectId,type:'operation.finished',actorId:null,
            resourceId:jobId,revision:current.capturedWorkspaceRevision,payload:{operationId:current.id,status,reason:'WORKER_INTERRUPTED'}});
        return {interrupted:!terminal,reconciled:terminal,event};
    },{maxWait:10000,timeout:15000});
    if (result.event) { await deliverProjectEvent(result.event).catch(()=>{});delete result.event; }
    return result;
};

// Admission commits before enqueue. A transport outage leaves durable QUEUED
// rows; retry their original primary job identities instead of creating jobs.
export const recoverQueuedProjectOperations = async ({limit = 50, recoverRunning = false} = {}) => {
    const statuses = recoverRunning ? ['QUEUED', 'RUNNING'] : ['QUEUED'];
    const operations = await prisma.projectOperation.findMany({where:{status:{in:statuses},primaryJobId:{not:null}},orderBy:{createdAt:'asc'},take:limit,
        include:{primaryJob:{select:{id:true,type:true,status:true,snapshotId:true,startedAt:true,payloadJson:true}}}});
    const { addJobToQueue, isJobActivelyExecuting } = await import('./queue.service.js');
    const results = [];
    for (const operation of operations) {
        if (!operation.primaryJob) {
            await prisma.projectOperation.updateMany({where:{id:operation.id,status:operation.status},data:{status:'FAILED'}});
            continue;
        }

        if (operation.status === 'RUNNING' && operation.primaryJob.status === 'RUNNING') {
            // Several CovAI servers can share one database. A RUNNING job that
            // is still logging belongs to a live worker elsewhere; requeueing it
            // makes that worker's final SUCCESS write fail. Only recover jobs
            // that have been silent long enough to be considered dead.
            if (isJobActivelyExecuting?.(operation.primaryJob.id)) continue;
            const lastLog = await prisma.jobLog.findFirst({
                where: {jobId: operation.primaryJob.id},
                orderBy: {createdAt: 'desc'},
                select: {createdAt: true},
            }).catch(error => {
                console.error(`[ProjectOperationRecovery] Could not read activity for job ${operation.primaryJob.id}:`, error);
                return null;
            });
            const lastActivity = lastLog?.createdAt || operation.primaryJob.startedAt || operation.createdAt;
            if (lastActivity && Date.now() - new Date(lastActivity).getTime() < RUNNING_RECOVERY_IDLE_MS) continue;
            let recovery;
            try {
                recovery = await requeueInterruptedProjectOperation({jobId:operation.primaryJob.id});
            } catch (error) {
                console.error(`[ProjectOperationRecovery] Could not reset restarted operation ${operation.id}:`, error);
                continue;
            }
            if (!recovery.requeued) continue;
            try {
                await addJobToQueue(recovery.type, recovery.jobId, recovery.payload || {});
                results.push({operationId:operation.id,queued:true,recovered:true});
            } catch(error) {
                console.error(`[ProjectOperationRecovery] Could not enqueue restarted operation ${operation.id}:`, error);
                results.push({operationId:operation.id,queued:false,code:error.code || 'DEPENDENCY_UNAVAILABLE'});
            }
            continue;
        }

        if (operation.status !== 'QUEUED' || operation.primaryJob.status !== 'QUEUED') {
            await prisma.projectOperation.updateMany({where:{id:operation.id,status:'QUEUED'},data:{status:operation.primaryJob?.status === 'CANCELED' ? 'CANCELED' : 'FAILED'}});
            continue;
        }
        if (isJobActivelyExecuting?.(operation.primaryJob.id) || isJobActivelyExecuting?.(`${operation.primaryJob.id}-pipeline`)) {
            continue;
        }
        if (operation.primaryJob.type === 'SUPERTEST_COVERAGE' && operation.primaryJob.snapshotId) {
            const activeInstall = await prisma.job.findFirst({
                where: {
                    snapshotId: operation.primaryJob.snapshotId,
                    type: 'INSTALL_DEPS',
                    status: { in: ['QUEUED', 'RUNNING'] },
                },
                select: { id: true },
            }).catch(() => null);
            if (activeInstall) {
                continue;
            }
        }
        try {
            const { ensureQueuedJobDelivery } = await import('./queue.service.js');
            const queued = await ensureQueuedJobDelivery({
                jobId: operation.primaryJob.id,
                type: operation.primaryJob.type,
                payloadJson: operation.primaryJob.payloadJson,
            });
            results.push({operationId:operation.id,queued:Boolean(queued)});
        } catch(error) { results.push({operationId:operation.id,queued:false,code:error.code || 'DEPENDENCY_UNAVAILABLE'}); }
    }
    return results;
};
