import { assertEditorReplacementAllowed, reconcileEditorReplacement } from './projectEditorBridge.service.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import prisma from '../config/prisma.js';
import { withProjectGuard } from './projectAccess.service.js';
import * as projectAccessModule from './projectAccess.service.js';
import { publishProjectEvent,deliverProjectEvent } from './projectEvent.service.js';
import fsSync from 'node:fs';
import { findEditableSnapshot,hashFileContent,projectEditableWorkspaceRoot,projectFileError,resolveActiveProjectSnapshot,resolveContainedProjectPath,MAX_PROJECT_FILE_BYTES } from './projectFileVersion.service.js';
import { durableWrite,mutationJournalDirectory,mutationKey,recoverProjectMutationMarkers } from './projectMutationRecovery.service.js';
import { runtimeIgnoredDirectories } from './projectRuntimePlan.service.js';
import { hashOperationInput } from '../utils/projectOperationIdentity.js';
import { canAdvanceAcrossBenignTestRevisions, isTestArtifactOnlyPath } from '../utils/projectOperationConcurrency.js';
import { withCheckpointGuard, commitCheckpointFiles } from './projectEditorCheckpointStore.service.js';
import { MANIFEST_FILE_NAME, VERSIONS_DIR_NAME } from './unitTestVersion.service.js';
import { isVcsSecretFileName } from '../../../shared/versionControlMode.js';

const secret = isVcsSecretFileName;
const runtimeFile = name => /^(?:covai-jest|covai-vitest|covai-setup|covai-resolver|test-results|jest-results|vitest-results)/.test(name);
const GIT_WORKSPACE_IGNORED_DIRECTORIES = new Set(['node_modules', '.covai-temp', '.covai-system-test', '.covai-collaboration', '.covai_journal']);

export const captureWorkspaceFiles = async (root,{includeGitMetadata = false} = {}) => {
    const files = new Map();
    const ignoredDirs = includeGitMetadata ? GIT_WORKSPACE_IGNORED_DIRECTORIES : runtimeIgnoredDirectories;
    const visit = async (directory,relative = '') => {
        for (const entry of await fs.readdir(directory,{withFileTypes:true})) {
            const inGit = includeGitMetadata && (relative === '.git' || relative.startsWith('.git/') || !relative && entry.name === '.git');
            if (!inGit && (ignoredDirs.has(entry.name) || secret(entry.name) || (!includeGitMetadata && runtimeFile(entry.name)))) continue;
            if (entry.isSymbolicLink()) throw projectFileError('INVALID_FILE_PATH','Prepared changes must not follow symbolic links',400);
            const file = path.join(directory,entry.name);
            const relativePath = relative ? `${relative}/${entry.name}` : entry.name;
            if (entry.isDirectory()) await visit(file,relativePath);
            else if (entry.isFile()) {
                const content = await fs.readFile(file);
                if (/\.[cm]?[jt]sx?$/i.test(entry.name) && content.includes(Buffer.from('// [covai] auto-healed'))) {
                    continue;
                }
                const stat = await fs.stat(file);
                // A large unchanged source file is represented by its hash but
                // cannot silently become a large mutation payload.
                files.set(relativePath,{sha256:hashFileContent(content),size:stat.size});
                if (files.size > 20000) throw projectFileError('WORKSPACE_TOO_LARGE','Workspace contains too many files for safe publication',413);
            }
        }
    };
    await visit(root);
    return files;
};

// Commits a prepared multi-file change as one workspace revision. Long builds,
// providers and test execution happen before this bounded critical section.
export const publishPreparedWorkspace = async ({projectId,snapshotId,userId,capability = 'files.write',
    expectedWorkspaceRevision,beforeFiles,preparedRoot,requestId = randomUUID(),db = prisma,afterMutation,includeGitMetadata = false,emitCommittedEvent = deliverProjectEvent, beforeMutation, editorCheckpoint = false, checkpointRows, checkpointDocumentIds, provenanceSource = 'HUMAN_EDIT', operationType = null, operationInput = null}) => {
    if (includeGitMetadata && !['integrations.write', 'vcs.local'].includes(capability)) throw projectFileError('CAPABILITY_DENIED','Git metadata publication requires VCS permission',403);
    const afterFiles = await captureWorkspaceFiles(preparedRoot,{includeGitMetadata});
    const paths = [...new Set([...beforeFiles.keys(),...afterFiles.keys()])].filter(name=>beforeFiles.get(name)?.sha256 !== afterFiles.get(name)?.sha256).sort();
    const maxFiles = includeGitMetadata ? 2000 : 100;
    if (paths.length > maxFiles) throw projectFileError('MUTATION_TOO_LARGE',`Review changes in batches of no more than ${maxFiles} files`,413);
    const changes = [];
    let total = 0;
    for (const name of paths) {
        const next = afterFiles.get(name);
        const isGitFile = includeGitMetadata && name.startsWith('.git/');
        // CovAI's own test history holds every version of every suite, so it has more room than a file of the project.
        const isTestHistory = name.endsWith(`${VERSIONS_DIR_NAME}/${MANIFEST_FILE_NAME}`);
        if (next?.size > (isGitFile ? 64 * 1024 * 1024 : isTestHistory ? 12 * 1024 * 1024 : MAX_PROJECT_FILE_BYTES)) throw projectFileError('FILE_TOO_LARGE',`A changed file exceeds its publication size limit: ${name} (${(next.size / 1024 / 1024).toFixed(1)} MB)`,413);
        const content = next ? await fs.readFile(path.join(preparedRoot,name)) : null;
        total += content?.length || 0;
        changes.push({path:name,beforeHash:beforeFiles.get(name)?.sha256 || null,afterHash:next?.sha256 || null,content});
    }
    if (total > (includeGitMetadata ? 256 : 16) * 1024 * 1024) throw projectFileError('MUTATION_TOO_LARGE','Prepared changes exceed the publication size limit',413);
    const fastCheckpoint = editorCheckpoint && checkpointRows && !!db.$queryRaw && !includeGitMetadata && capability === 'files.write';
    if (!includeGitMetadata && !fastCheckpoint && db?.snapshotVcsBranch) {
        try {
            const preSnap = await resolveActiveProjectSnapshot(db, projectId, snapshotId);
            if (preSnap && !preSnap.casMaterialized) {
                const wsRoot = projectEditableWorkspaceRoot(preSnap);
                if (wsRoot && fsSync.existsSync(wsRoot) && !fsSync.existsSync(path.join(wsRoot, '.git'))) {
                    const { ensureProjectCasBaseline } = await import('./snapshotCas.service.js');
                    await ensureProjectCasBaseline({ projectId, snapshotId: preSnap.id, userId, rootDir: wsRoot, db });
                }
            }
        } catch { /* Non-fatal in minimal unit mocks */ }
    }
    const guard = fastCheckpoint ? withCheckpointGuard : withProjectGuard;
    let committed;
    try {
    committed = await guard({projectId,snapshotId,userId,capability,documentIds:checkpointDocumentIds,db,maxWait:60000,timeout:120000},async(tx,access) => {
        const {assertProjectOperationActive} = await import('./projectOperationWorkspace.service.js');
        await assertProjectOperationActive(undefined,tx);
        const snapshot = fastCheckpoint ? access.checkpointSnapshot : await findEditableSnapshot(tx,projectId,snapshotId);
        if (!snapshot?.rootDir) throw projectFileError('SNAPSHOT_CHANGED','Project snapshot is unavailable; select it again');
        const latest = fastCheckpoint ? { id: access.latestSnapshotId } : await resolveActiveProjectSnapshot(tx, projectId);
        let effectiveExpectedRevision = expectedWorkspaceRevision;
        if (latest?.id !== snapshotId) {
            throw projectFileError('SNAPSHOT_CHANGED','Workspace changed during preparation; regenerate or review the changes again');
        }
        if (access.project.workspaceRevision !== expectedWorkspaceRevision) {
            const candidatePaths = changes.map(change => change.path);
            const canRebaseAiTestPublish =
                !fastCheckpoint &&
                !includeGitMetadata &&
                provenanceSource === 'AI_APPLY' &&
                operationType &&
                candidatePaths.every(isTestArtifactOnlyPath) &&
                await canAdvanceAcrossBenignTestRevisions({
                    db: tx,
                    projectId,
                    fromRevision: expectedWorkspaceRevision,
                    toRevision: access.project.workspaceRevision,
                    consumerType: operationType,
                    consumerInput: operationInput,
                    candidateChangedPaths: candidatePaths,
                });
            if (!canRebaseAiTestPublish) {
                throw projectFileError('SNAPSHOT_CHANGED','Workspace changed during preparation; regenerate or review the changes again');
            }
            effectiveExpectedRevision = access.project.workspaceRevision;
        }
        if (beforeMutation) await beforeMutation(tx,access);
        if (!editorCheckpoint) await assertEditorReplacementAllowed({tx,projectId,snapshotId,paths:changes.map(change=>change.path)});
        if (!changes.length) {
            const result = {snapshotId,baseWorkspaceRevision:effectiveExpectedRevision,workspaceRevision:effectiveExpectedRevision,changedPaths:[]};
            if (fastCheckpoint) { await commitCheckpointFiles(tx,{snapshotId,userId,rows:checkpointRows,changes}); return result; }
            if (afterMutation) await afterMutation(tx,result);
            const current = await tx.project.findUnique({where:{id:projectId},select:{workspaceRevision:true}});
            result.workspaceRevision = current.workspaceRevision;
            return result;
        }
        const firstPath = await resolveContainedProjectPath(snapshot,changes[0].path,{allowGitMetadata:includeGitMetadata,canonicalPath:true});
        await recoverProjectMutationMarkers({tx,project:access.project,snapshot,root:firstPath.root});
        for (const change of changes) {
            const resolved = await resolveContainedProjectPath(snapshot,change.path,{allowGitMetadata:includeGitMetadata,canonicalPath:true});
            change.target = resolved.target;
            change.root = resolved.root;
            // Use filesystem-canonical casing for version rows on Windows.
            change.path = resolved.relativePath;
            try {
                const stat = await fs.lstat(change.target);
                if (!stat.isFile()) throw projectFileError('FILE_VERSION_CONFLICT','A changed path is no longer a regular file');
                change.before = await fs.readFile(change.target);
            } catch(error) { if(error.code !== 'ENOENT') throw error; }
            if ((change.before ? hashFileContent(change.before) : null) !== change.beforeHash) throw projectFileError('FILE_VERSION_CONFLICT','A prepared file changed since work began',409,{path:change.path});
        }
        const root = changes[0].root;
        const key = mutationKey(requestId);
        const journalDir = mutationJournalDirectory(root);
        await fs.mkdir(journalDir,{recursive:true});
        if ((await fs.lstat(journalDir)).isSymbolicLink()) throw projectFileError('RECOVERY_REQUIRED','Invalid recovery directory');
        const markerPath = path.join(journalDir,`${key}.json`);
        const stagingNames = [];
        for (let index = 0; index < changes.length; index++) {
            const change = changes[index];
            change.backupName = `${key}-${index}.before`;
            change.candidateName = `${key}-${index}.after`;
            if (change.before) { await durableWrite(path.join(journalDir,change.backupName),change.before); stagingNames.push(change.backupName); }
            if (change.content) { await durableWrite(path.join(journalDir,change.candidateName),change.content); stagingNames.push(change.candidateName); }
        }
        const manifest = changes.map(({path:relativePath,beforeHash,afterHash,backupName,candidateName})=>({path:relativePath,beforeHash,afterHash,backupName,candidateName}));
        await durableWrite(markerPath,JSON.stringify({projectId,snapshotId,requestId,kind:'BULK_APPLY',includeGitMetadata,expectedWorkspaceRevision:effectiveExpectedRevision,entries:manifest,stagingNames}));
        const mutation = await tx.projectMutation.create({data:{projectId,snapshotId,requestId,actorId:userId,kind:'BULK_APPLY',
            inputHash:hashOperationInput(manifest),expectedWorkspaceRevision:effectiveExpectedRevision,nextWorkspaceRevision:effectiveExpectedRevision + 1,journalPath:markerPath,state:'PREPARED'}});
        for (const change of changes) {
            if (change.content) {
                await fs.mkdir(path.dirname(change.target),{recursive:true});
                await fs.rename(path.join(journalDir,change.candidateName),change.target);
            } else await fs.unlink(change.target);
            if (!fastCheckpoint) await tx.projectFileVersion.upsert({where:{snapshotId_relativePath:{snapshotId,relativePath:change.path}},
                create:{snapshotId,relativePath:change.path,sha256:change.afterHash,deleted:change.afterHash === null,revision:1,updatedByUserId:userId},
                update:{sha256:change.afterHash,deleted:change.afterHash === null,revision:{increment:1},updatedByUserId:userId}});
        }
        if (fastCheckpoint) {
            const changedPaths = changes.map(change=>change.path);
            const event = await commitCheckpointFiles(tx,{snapshotId,userId,rows:checkpointRows,changes,publication:{projectId,mutationId:mutation.id,changedPaths}});
            return {snapshotId,baseWorkspaceRevision:effectiveExpectedRevision,workspaceRevision:event.revision,changedPaths,event,cleanup:[markerPath,...stagingNames.map(name=>path.join(journalDir,name))]};
        }
        if (!editorCheckpoint) await reconcileEditorReplacement({tx,projectId,snapshotId,actorId:userId,source:includeGitMetadata ? 'GIT_UPDATE' : provenanceSource,changes:changes.map(change=>({...change,before:change.before?.toString('utf8') ?? ''}))});
        if (afterMutation) await afterMutation(tx,{snapshotId,baseWorkspaceRevision:effectiveExpectedRevision,workspaceRevision:effectiveExpectedRevision + 1,changedPaths:changes.map(change=>change.path)});
        const project = await tx.project.update({where:{id:projectId},data:{workspaceRevision:{increment:1}}});
        await tx.projectMutation.update({where:{id:mutation.id},data:{state:'APPLIED'}});
        const event = await publishProjectEvent({tx,projectId,type:'workspace.changed',actorId:userId,resourceId:snapshotId,revision:project.workspaceRevision,
            payload:{kind:'BULK_APPLY',paths:changes.map(change=>change.path)}});
        return {snapshotId,baseWorkspaceRevision:effectiveExpectedRevision,workspaceRevision:project.workspaceRevision,changedPaths:changes.map(change=>change.path),event,cleanup:[markerPath,...stagingNames.map(name=>path.join(journalDir,name))]};
    });
    } catch (error) {
        // Database rollback cannot undo renamed files. Replay the durable journal
        // immediately, rather than leaving failed publication bytes until a later edit.
        if (changes[0]?.root) {
            try {
                await withProjectGuard({projectId,userId,capability,db},async(tx,access)=>{
                    const snapshot=await tx.projectSnapshot.findUnique({where:{id:snapshotId}});
                    await recoverProjectMutationMarkers({tx,project:access.project,snapshot,root:changes[0].root});
                });
            } catch { /* Retain the journal for fail-closed recovery on the next operation. */ }
        }
        throw error;
    }
    if (committed.cleanup) {
        projectAccessModule.invalidateProjectAccessCache?.(projectId);
        for (const target of committed.cleanup) await fs.rm(target,{recursive:true,force:true}).catch(()=>{});
        // Source, receipt, file versions and event are already committed. Slow
        // subscriber revalidation must not keep the Save button spinning.
        if (editorCheckpoint) void emitCommittedEvent(committed.event).catch(()=>{});
        else await emitCommittedEvent(committed.event).catch(()=>{});
        delete committed.cleanup;delete committed.event;
    }
    return committed;
};
