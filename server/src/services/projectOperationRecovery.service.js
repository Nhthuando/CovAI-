import prisma from '../config/prisma.js';
import {publishProjectEvent,deliverProjectEvent} from './projectEvent.service.js';

const ACTIVE_OPERATION_STATUSES = ['ADMITTED', 'QUEUED', 'RUNNING'];

const parseJobPayload = payloadJson => {
    if (!payloadJson) return {};
    try { return typeof payloadJson === 'string' ? JSON.parse(payloadJson) : payloadJson; }
    catch (error) {
        console.error('[ProjectOperationRecovery] Could not parse persisted job payload:', error);
        return {};
    }
};

// A BullMQ redelivery is not proof that the whole server restarted. If the
// durable operation is still RUNNING, reset both database records to QUEUED
// and let the normal worker path execute it again from a clean workspace.
export const requeueInterruptedProjectOperation = async ({jobId, db = prisma}) => {
    if (!jobId) return {requeued: false};
    const operation = await db.projectOperation.findUnique({
        where: {primaryJobId: jobId},
        select: {id: true, projectId: true, status: true, primaryJobId: true},
    });
    if (!operation) return {requeued: false};

    return db.$transaction(async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${operation.projectId}, 0))`;
        const current = await tx.projectOperation.findUnique({
            where: {id: operation.id},
            select: {id: true, projectId: true, status: true, primaryJobId: true},
        });
        const job = await tx.job.findUnique({
            where: {id: jobId},
            select: {id: true, type: true, status: true, payloadJson: true},
        });
        if (!current || !job || !ACTIVE_OPERATION_STATUSES.includes(current.status)) {
            return {requeued: false};
        }
        // PUBLISHING is intentionally excluded: publication may already have
        // committed results and must not be started a second time.
        if (job.status !== 'RUNNING' || current.status === 'PUBLISHING') {
            return {requeued: false};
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
            jobId: job.id,
            type: job.type,
            payload: parseJobPayload(job.payloadJson),
        };
    }, {maxWait: 10000, timeout: 15000});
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
        include:{primaryJob:{select:{id:true,type:true,status:true,snapshotId:true}}}});
    const { addJobToQueue, isJobActivelyExecuting } = await import('./queue.service.js');
    const results = [];
    for (const operation of operations) {
        if (!operation.primaryJob) {
            await prisma.projectOperation.updateMany({where:{id:operation.id,status:operation.status},data:{status:'FAILED'}});
            continue;
        }

        if (operation.status === 'RUNNING' && operation.primaryJob.status === 'RUNNING') {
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
            await addJobToQueue(operation.primaryJob.type,operation.primaryJob.id);
            results.push({operationId:operation.id,queued:true});
        } catch(error) { results.push({operationId:operation.id,queued:false,code:error.code || 'DEPENDENCY_UNAVAILABLE'}); }
    }
    return results;
};
