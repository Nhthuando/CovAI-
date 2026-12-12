import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AsyncLocalStorage } from 'node:async_hooks';
import prisma from '../config/prisma.js';
import { RESULT_PUBLICATION_TIMEOUT_MS } from '../config/projectTransactions.js';
import { measureUnitTestPhase, recordUnitTestWork } from './unitTestWork.service.js';
import { withProjectGuard, resolveProjectAccess } from './projectAccess.service.js';
import { projectFileError,projectEditableWorkspaceRoot } from './projectFileVersion.service.js';
import { runtimeIgnoredDirectories } from './projectRuntimePlan.service.js';
import { isVcsSecretFileName } from '../../../shared/versionControlMode.js';
import { ACTIVE_PROJECT_OPERATIONS, publishOperationResults } from './projectOperation.service.js';
import { canAdvanceAcrossBenignTestRevisions } from '../utils/projectOperationConcurrency.js';
import { recoverProjectMutationMarkers } from './projectMutationRecovery.service.js';
import { publishProjectEvent,deliverProjectEvent } from './projectEvent.service.js';
import { normalizeDiskPath } from '../utils/snapshotWorkspace.js';
import { resolveSnapshotRootDir } from '../utils/projectRootResolver.js';

const contexts = new AsyncLocalStorage();
const serverRoot = fileURLToPath(new URL('../../',import.meta.url));
const GIT_WORKSPACE_IGNORED_DIRECTORIES = new Set(['node_modules', '.covai-temp', '.covai-system-test', '.covai-collaboration', '.covai_journal']);
const STALE_WORKSPACE_MAX_AGE_MS = 60 * 60 * 1000;
const STALE_CLEANUP_INTERVAL_MS = 10 * 60 * 1000;
let lastStaleCleanupAt = 0;

/**
 * Safely deletes orphaned operation workspace folders older than `maxAgeMs` under
 * `.covai-temp/collaboration-operations`.
 */
export const cleanupStaleOperationWorkspaces = async (
    workspaceParent = path.join(serverRoot, '.covai-temp', 'collaboration-operations'),
    maxAgeMs = STALE_WORKSPACE_MAX_AGE_MS,
) => {
    const resolvedParent = path.resolve(workspaceParent);
    let entries;
    try {
        entries = await fs.readdir(resolvedParent, { withFileTypes: true });
    } catch (error) {
        if (error.code === 'ENOENT') return 0;
        throw error;
    }

    const cutoffMs = Date.now() - Math.max(0, Number(maxAgeMs) || 0);
    let removedCount = 0;
    for (const entry of entries) {
        if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
        if (!/^[A-Za-z0-9_-]+$/.test(entry.name)) continue;
        const target = path.resolve(resolvedParent, entry.name);
        if (!target.startsWith(resolvedParent + path.sep)) continue;
        try {
            const stat = await fs.lstat(target);
            if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
            if (stat.mtimeMs <= cutoffMs) {
                await fs.rm(target, { recursive: true, force: true });
                removedCount += 1;
            }
        } catch (err) {
            if (err.code !== 'ENOENT') {
                console.warn(`[OperationWorkspace] Failed cleaning stale dir ${entry.name}:`, err?.message || err);
            }
        }
    }
    return removedCount;
};
export const currentProjectOperation = () => contexts.getStore();
// Background follow-up work (e.g. report snapshots) must not be staged into, or
// wait for, the operation that started it.
export const runDetachedFromOperation = fn => contexts.exit(fn);
export const runImmediateCheckpoint = async fn => fn(prisma);
export const beginPreparedPublications = () => { const context = contexts.getStore(); if (context) context.preparedPublications = []; };
export const stagePreparedPublication = async (run,{failureSafe = false} = {}) => {
    const context = contexts.getStore();
    if (context?.flushingPreparedPublications && context.publicationTx) return run(context.publicationTx);
    if (context?.preparedPublications) { if(failureSafe) run.failureSafe = true;context.preparedPublications.push(run); return null; }
    return withOperationPublishGuard(run);
};
export const stagePreparedFailure = run => stagePreparedPublication(run,{failureSafe:true});
export const stagePreparedValue = async (run,placeholder) => {
    if (contexts.getStore()?.preparedPublications) { await stagePreparedPublication(run);return placeholder; }
    return withOperationPublishGuard(run);
};
export const flushPreparedPublications = async (tx,{failureOnly = false} = {}) => {
    const context = contexts.getStore();
    if (context) { context.flushingPreparedPublications = true;context.publicationTx = tx; }
    try {
        for (const run of context?.preparedPublications || []) { if(!failureOnly || run.failureSafe) await run(tx); }
        if (context) context.preparedPublications = [];
    } finally { if (context) { context.flushingPreparedPublications = false;delete context.publicationTx; } }
};
export const deferPreparedCommit = run => {
    const context = contexts.getStore();
    if (context) { context.afterCommit ||= [];context.afterCommit.push(run); }
};
export const deliverPreparedCommits = async () => {
    const context = contexts.getStore();
    for (const run of context?.afterCommit || []) { try { await run(); } catch { /* Persisted state is repaired by normal refetch/replay. */ } }
    if (context) context.afterCommit = [];
};
export const operationSnapshot = snapshot => {
    const context = contexts.getStore();
    if (!context || context.snapshotId !== snapshot?.id) return snapshot;
    const relJestConfig = snapshot.jestConfigPath
        ? (path.isAbsolute(snapshot.jestConfigPath)
            ? path.relative(context.originalRootDir, normalizeDiskPath(snapshot.jestConfigPath) || snapshot.jestConfigPath)
            : snapshot.jestConfigPath)
        : null;
    return {
        ...snapshot,
        rootDir: path.join(context.rootDir, context.analysisRelative),
        storagePath: context.rootDir,
        originalRootDir: path.join(context.originalRootDir, context.analysisRelative),
        originalStoragePath: context.originalRootDir,
        jestConfigPath: relJestConfig ? path.join(context.rootDir, relJestConfig) : snapshot.jestConfigPath
    };
};

export const advanceCurrentOperationWorkspaceRevision = (nextRevision) => {
    const context = contexts.getStore();
    if (context && Number.isSafeInteger(nextRevision) && nextRevision > context.workspaceRevision) {
        context.workspaceRevision = nextRevision;
    }
};

export const assertProjectOperationActive = async (context = contexts.getStore(),db = prisma) => {
    if (!context) return;
    const {project} = await resolveProjectAccess({projectId:context.projectId,userId:context.userId,capability:context.capability,db});
    const operation = await db.projectOperation.findUnique({
        where:{id:context.operationId},
        select:{id:true,status:true,type:true,inputJson:true},
    });
    const job = context.jobId ? await db.job.findUnique({where:{id:context.jobId}}) : null;
    if (!operation || !ACTIVE_PROJECT_OPERATIONS.includes(operation.status) || job?.status === 'CANCELED') throw projectFileError('OPERATION_CANCELED','Operation was canceled');
    if (project.workspaceRevision !== context.workspaceRevision) {
        const benign = await canAdvanceAcrossBenignTestRevisions({
            db,
            projectId: context.projectId,
            fromRevision: context.workspaceRevision,
            toRevision: project.workspaceRevision,
            consumerType: context.type || operation.type,
            consumerInput: context.inputJson ?? operation.inputJson,
        });
        if (!benign) {
            throw projectFileError('OPERATION_STALE','Source changed while this operation was running');
        }
    }
};

export const withOperationPublishGuard = async run => {
    const context = contexts.getStore();
    if (!context) return run(prisma);
    if (context.flushingPreparedPublications && context.publicationTx) return run(context.publicationTx);
    return withProjectGuard({projectId:context.projectId,userId:context.userId,capability:context.capability,timeout:RESULT_PUBLICATION_TIMEOUT_MS},async tx => {
        await assertProjectOperationActive(context,tx);
        return run(tx);
    });
};

export const withOperationWorkspace = async (operationId,run,{includeGitMetadata = false,deferResults = false,resumeWorkspace = false} = {}) => {
    const operation = await prisma.projectOperation.findUnique({
        where:{id:operationId},
        select:{id:true,projectId:true,snapshotId:true,actorId:true,capability:true,type:true,inputJson:true,capturedWorkspaceRevision:true,primaryJobId:true,status:true},
    });
    if (!operation) throw projectFileError('RESOURCE_NOT_FOUND','Operation not found',404);
    const workspaceParent = path.join(serverRoot,'.covai-temp','collaboration-operations');
    // operation IDs are DB-created, but still validate before forming disk paths.
    if (!/^[A-Za-z0-9_-]+$/.test(operationId)) throw projectFileError('INVALID_OPERATION','Invalid operation identity',400);
    const rootDir = path.join(workspaceParent,operationId);
    let context;
    let prepInfo = null;
    await withProjectGuard({projectId:operation.projectId,userId:operation.actorId,capability:operation.capability,maxWait:60000,timeout:120000},async (tx,access) => {
        const current = await tx.projectOperation.findUnique({
            where:{id:operationId},
            select:{id:true,status:true,capturedWorkspaceRevision:true,type:true,inputJson:true},
        });
        if (!['QUEUED','ADMITTED'].includes(current?.status)) return;
        let effectiveWorkspaceRevision = current.capturedWorkspaceRevision;
        if (access.project.workspaceRevision !== current.capturedWorkspaceRevision) {
            const benign = await canAdvanceAcrossBenignTestRevisions({
                db: tx,
                projectId: operation.projectId,
                fromRevision: current.capturedWorkspaceRevision,
                toRevision: access.project.workspaceRevision,
                consumerType: current.type,
                consumerInput: current.inputJson,
            });
            if (!benign) {
                throw projectFileError('OPERATION_STALE','Source changed before the operation could start');
            }
            effectiveWorkspaceRevision = access.project.workspaceRevision;
        }
        const snapshot = await tx.projectSnapshot.findFirst({
            where:{id:operation.snapshotId,projectId:operation.projectId},
            select:{id:true,rootDir:true,source:true,storagePath:true,projectId:true},
        });
        if (!snapshot?.rootDir) throw projectFileError('SNAPSHOT_CHANGED','Snapshot is unavailable');
        const originalRootDir = projectEditableWorkspaceRoot(snapshot);
        await recoverProjectMutationMarkers({tx,project:access.project,snapshot,root:originalRootDir});
        const normalizedSnapshotRoot = normalizeDiskPath(snapshot.rootDir) || resolveSnapshotRootDir(snapshot.rootDir) || snapshot.rootDir;
        let analysisRelative = path.relative(originalRootDir, normalizedSnapshotRoot).replaceAll('\\', '/');
        if (analysisRelative.startsWith('../') || analysisRelative === '..' || path.isAbsolute(analysisRelative)) {
            const normOriginal = originalRootDir.replaceAll('\\', '/').replace(/\/+$/, '');
            const normSnap = normalizedSnapshotRoot.replaceAll('\\', '/').replace(/\/+$/, '');
            if (normSnap.startsWith(normOriginal + '/')) {
                analysisRelative = normSnap.slice(normOriginal.length + 1);
            } else {
                const repoMatch = normSnap.match(/(?:repo|workspace|project)\/(.*)$/i);
                analysisRelative = repoMatch ? repoMatch[1] : '';
            }
        }
        await tx.projectOperation.update({
            where:{id:operationId},
            data:{
                status:'RUNNING',
                ...(effectiveWorkspaceRevision !== operation.capturedWorkspaceRevision
                    ? {capturedWorkspaceRevision:effectiveWorkspaceRevision}
                    : {}),
            },
        });
        prepInfo = {
            snapshotId: snapshot.id,
            originalRootDir,
            analysisRelative,
            effectiveWorkspaceRevision,
        };
    });
    if (!prepInfo) return {skipped:true,operationId};

    // Perform filesystem workspace copy OUTSIDE the PostgreSQL advisory-lock
    // transaction so DB locks are held for <1s instead of 6–14s.
    const { snapshotId: prepSnapshotId, originalRootDir, analysisRelative, effectiveWorkspaceRevision } = prepInfo;
    await fs.mkdir(workspaceParent,{recursive:true});
    if (Date.now() - lastStaleCleanupAt >= STALE_CLEANUP_INTERVAL_MS) {
        lastStaleCleanupAt = Date.now();
        void cleanupStaleOperationWorkspaces(workspaceParent).catch(err => {
            console.warn('[OperationWorkspace] Stale cleanup warning:', err?.message || err);
        });
    }
    if (resumeWorkspace || operation.capability === 'tests.run') {
        const relative = path.relative(path.resolve(workspaceParent), path.resolve(rootDir));
        if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw projectFileError('INVALID_OPERATION','Invalid resume workspace',400);
        await fs.rm(rootDir,{recursive:true,force:true});
    } else {
        try { await fs.access(rootDir); throw projectFileError('RECOVERY_REQUIRED','An interrupted operation workspace needs recovery'); }
        catch(error) { if (error.code !== 'ENOENT') throw error; }
    }
    recordUnitTestWork('workspaceCopies');
    const ignoredDirs = includeGitMetadata ? GIT_WORKSPACE_IGNORED_DIRECTORIES : runtimeIgnoredDirectories;
    await measureUnitTestPhase('workspacePreparation', () => fs.cp(originalRootDir,rootDir,{recursive:true,dereference:false,errorOnExist:true,
        filter:source => {
            if (source === originalRootDir) return true;
            const name = path.basename(source);
            const relative = path.relative(originalRootDir,source).replaceAll('\\','/');
            const inGit = includeGitMetadata && (relative === '.git' || relative.startsWith('.git/'));
            const disallowedSecret = isVcsSecretFileName(name);
            if (!inGit && (ignoredDirs.has(name) || disallowedSecret)) return false;
            try {
                const stat = fsSync.lstatSync(source);
                if (stat.isFile()) recordUnitTestWork('workspaceCopiedBytes',stat.size);
                return !stat.isSymbolicLink();
            } catch (_) {
                return true;
            }
        }}));
    context = {operationId,projectId:operation.projectId,snapshotId:prepSnapshotId,userId:operation.actorId,
        capability:operation.capability,type:operation.type,inputJson:operation.inputJson,
        jobId:operation.primaryJobId,workspaceRevision:effectiveWorkspaceRevision,
        rootDir,originalRootDir,analysisRelative};
    let failed = false;
    try {
        const result = await contexts.run(context,async()=>{
            if (deferResults) beginPreparedPublications();
            const value = await run({...context,assertActive:()=>assertProjectOperationActive(context)});
            if (deferResults) {
                await withProjectGuard({projectId:context.projectId,userId:context.userId,capability:context.capability,maxWait:30000,timeout:RESULT_PUBLICATION_TIMEOUT_MS},async tx=>{
                    await assertProjectOperationActive(context,tx);
                    const before = await tx.job.findUnique({where:{id:context.jobId}});
                    await flushPreparedPublications(tx,{failureOnly:before?.status === 'FAILED'});
                    const completed = await tx.job.findUnique({where:{id:context.jobId}});
                    if (!['SUCCESS','FAILED','CANCELED','PAUSED','PARTIAL'].includes(completed?.status)) throw projectFileError('OPERATION_INCOMPLETE','Worker returned without completing its job',500);
                    const result = completed.resultJson ? JSON.parse(completed.resultJson) : {};
                    await tx.projectOperation.update({where:{id:operationId},data:{status:completed.status,resultJson:result}});
                    const event = await publishProjectEvent({tx,projectId:context.projectId,type:'operation.finished',actorId:context.userId,
                        resourceId:context.jobId,revision:context.workspaceRevision,payload:{operationId,status:completed.status}});
                    deferPreparedCommit(()=>deliverProjectEvent(event));
                });
                await deliverPreparedCommits();
            }
            return value;
        });
        if (!operation.primaryJobId) return result;
        const completed = await prisma.projectOperation.findUnique({where:{id:operationId},select:{status:true}});
        if (completed?.status === 'SUCCESS') return result;
        const job = await prisma.job.findUnique({where:{id:operation.primaryJobId}});
        if (job.status === 'SUCCESS') {
            await publishOperationResults({operationId,result:job.resultJson ? JSON.parse(job.resultJson) : {},expectedWorkspaceRevision:context.workspaceRevision});
        } else if (['FAILED','CANCELED','PAUSED','PARTIAL'].includes(job.status)) {
            await prisma.projectOperation.updateMany({where:{id:operationId,status:{in:ACTIVE_PROJECT_OPERATIONS}},data:{status:job.status}});
        } else throw projectFileError('OPERATION_INCOMPLETE','Worker returned without completing its job',500);
        return result;
    }
    catch(error) {
        failed = true;
        const status = error.code === 'OPERATION_STALE' ? 'STALE' : error.code === 'OPERATION_CANCELED' ? 'CANCELED' : 'FAILED';
        await prisma.projectOperation.updateMany({where:{id:operationId,status:{in:ACTIVE_PROJECT_OPERATIONS}},data:{status}}).catch(()=>{});
        throw error;
    }
    finally {
        const keepFailedWorkspace = failed && process.env.COVAI_KEEP_FAILED_OP_WORKSPACE === 'true';
        if (!keepFailedWorkspace) {
            const resolvedParent = path.resolve(workspaceParent);
            const resolvedTarget = path.resolve(rootDir);
            if (resolvedTarget.startsWith(resolvedParent + path.sep)) {
                await fs.rm(resolvedTarget, { recursive: true, force: true }).catch(err => {
                    console.warn(`[OperationWorkspace] Failed cleaning workspace ${operationId}:`, err?.message || err);
                });
            }
        }
    }
};

export const runJobInOperationWorkspace = async (jobId,run) => {
    const operation = await prisma.projectOperation.findUnique({where:{primaryJobId:jobId}});
    if (!operation) throw projectFileError('OPERATION_CONTEXT_REQUIRED','This legacy job has no guarded operation context. Submit it again.',409);
    try { return await withOperationWorkspace(operation.id,run,{deferResults:true}); }
    catch(error) {
        console.error(`[runJobInOperationWorkspace ${jobId}] Job execution failed STACK:`, error.stack || error);
        const status = error.code === 'OPERATION_STALE' ? 'STALE' : error.code === 'OPERATION_CANCELED' ? 'CANCELED' : 'FAILED';
        await prisma.projectOperation.updateMany({where:{id:operation.id,status:{in:ACTIVE_PROJECT_OPERATIONS}},data:{status}}).catch(()=>{});
        const jobFinalStatus = error.code === 'OPERATION_CANCELED' ? 'CANCELED' : 'FAILED';
        const errDetail = error.message || 'Guarded operation failed; inspect the job log';
        await prisma.job.updateMany({where:{id:jobId,status:{in:['QUEUED','RUNNING']}},data:{status:jobFinalStatus,finishedAt:new Date(),
            errorMessage:error.statusCode ? `${error.code || 'OPERATION_FAILED'}: ${error.message}` : errDetail}}).catch(()=>{});
        await prisma.jobLog.create({data:{jobId,level:error.code === 'OPERATION_CANCELED' ? 'WARN' : 'ERROR',message:`Operation ${error.code === 'OPERATION_CANCELED' ? 'canceled' : 'failed'}: ${errDetail}`}}).catch(()=>{});
        throw error;
    }
};
