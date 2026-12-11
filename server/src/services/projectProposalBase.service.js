import fs from "node:fs/promises";
import { withProjectGuard } from "./projectAccess.service.js";
import { findEditableSnapshot, resolveContainedProjectPath, hashFileContent, fileVersion, MAX_PROJECT_FILE_BYTES } from "./projectFileVersion.service.js";
import { ServiceError } from "../utils/serviceError.js";

const pendingBatches = new Map();

async function flushProposalBaseBatch(batchKey, items) {
    if (pendingBatches.get(batchKey)?.items === items) {
        pendingBatches.delete(batchKey);
    }
    const { projectId, snapshotId, userId } = items[0];
    try {
        const outcomes = await withProjectGuard({ projectId, userId, capability: "ai.use" }, async (tx, access) => {
            const snapshot = await findEditableSnapshot(tx, projectId, snapshotId);
            const identity = { snapshotId: snapshot.id, workspaceRevision: access.project.workspaceRevision };
            const resolvedItems = [];
            let recoveredRoot = null;
            const { recoverProjectMutationMarkers } = await import("./projectMutationRecovery.service.js");

            for (const item of items) {
                try {
                    const resolved = await resolveContainedProjectPath(snapshot, item.path);
                    if (!recoveredRoot) {
                        await recoverProjectMutationMarkers({ tx, project: access.project, snapshot, root: resolved.root });
                        recoveredRoot = resolved.root;
                    }
                    const stat = await fs.stat(resolved.target).catch(error => { if (error.code === "ENOENT") return null; throw error; });
                    if (!stat) {
                        resolvedItems.push({ item, result: { ...identity, baseVersion: null, isExisting: false, existingContent: "" } });
                        continue;
                    }
                    if (!stat.isFile() || stat.size > MAX_PROJECT_FILE_BYTES) {
                        throw new ServiceError("Proposal target must be a text file no larger than 1 MiB", 413);
                    }
                    const existingContent = await fs.readFile(resolved.target, "utf8");
                    const sha256 = hashFileContent(existingContent);
                    resolvedItems.push({ item, resolved, existingContent, sha256 });
                } catch (error) {
                    resolvedItems.push({ item, error });
                }
            }

            const existingFiles = resolvedItems.filter(entry => entry.resolved && !entry.error && !entry.result);
            if (existingFiles.length > 0) {
                if (typeof tx.projectFileVersion?.findMany === "function" && typeof tx.projectFileVersion?.createMany === "function") {
                    const relPaths = [...new Set(existingFiles.map(entry => entry.resolved.relativePath))];
                    const existingRows = await tx.projectFileVersion.findMany({
                        where: { snapshotId: snapshot.id, relativePath: { in: relPaths } },
                        select: { relativePath: true, revision: true, sha256: true, deleted: true },
                    });
                    const rowMap = new Map(existingRows.map(row => [row.relativePath, row]));
                    const missingToCreate = [];
                    for (const entry of existingFiles) {
                        const rel = entry.resolved.relativePath;
                        if (!rowMap.has(rel)) {
                            const newRow = { snapshotId: snapshot.id, relativePath: rel, revision: 0, sha256: entry.sha256, deleted: false };
                            missingToCreate.push(newRow);
                            rowMap.set(rel, newRow);
                        }
                    }
                    if (missingToCreate.length > 0) {
                        await tx.projectFileVersion.createMany({ data: missingToCreate, skipDuplicates: true });
                    }
                    for (const entry of existingFiles) {
                        const row = rowMap.get(entry.resolved.relativePath);
                        if (!row || row.deleted || row.sha256 !== entry.sha256) {
                            entry.error = Object.assign(new ServiceError("Proposal target changed outside its versioned workspace; reload the file first", 409), { code: "FILE_VERSION_CONFLICT" });
                        } else {
                            entry.result = { ...identity, baseVersion: fileVersion(row), isExisting: true, existingContent: entry.existingContent };
                        }
                    }
                } else {
                    for (const entry of existingFiles) {
                        try {
                            const row = await tx.projectFileVersion.upsert({
                                where: { snapshotId_relativePath: { snapshotId: snapshot.id, relativePath: entry.resolved.relativePath } },
                                create: { snapshotId: snapshot.id, relativePath: entry.resolved.relativePath, revision: 0, sha256: entry.sha256, deleted: false },
                                update: {},
                            });
                            if (row.deleted || row.sha256 !== entry.sha256) {
                                throw Object.assign(new ServiceError("Proposal target changed outside its versioned workspace; reload the file first", 409), { code: "FILE_VERSION_CONFLICT" });
                            }
                            entry.result = { ...identity, baseVersion: fileVersion(row), isExisting: true, existingContent: entry.existingContent };
                        } catch (error) {
                            entry.error = error;
                        }
                    }
                }
            }

            return resolvedItems;
        });

        for (const entry of outcomes) {
            if (entry.error) entry.item.reject(entry.error);
            else entry.item.resolve(entry.result);
        }
    } catch (error) {
        for (const item of items) item.reject(error);
    }
}

// Capture BEFORE the model is called. The model never supplies trusted versions.
export const captureProjectProposalBase = ({ projectId, snapshotId, userId, path }) =>
    new Promise((resolve, reject) => {
        const batchKey = `${projectId}::${snapshotId || ""}::${userId || ""}`;
        let batch = pendingBatches.get(batchKey);
        if (!batch) {
            const items = [];
            batch = { items, scheduled: false };
            pendingBatches.set(batchKey, batch);
            const runFlush = () => {
                void flushProposalBaseBatch(batchKey, items);
            };
            if (process.env.NODE_ENV === "test") {
                queueMicrotask(runFlush);
            } else {
                const timer = setTimeout(runFlush, 12);
                timer.unref?.();
            }
        }
        batch.items.push({ projectId, snapshotId, userId, path, resolve, reject });
    });
