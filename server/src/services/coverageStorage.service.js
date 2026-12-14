import fs from "fs";
import path from "path";
import { currentProjectOperation, deferPreparedCommit } from "./projectOperationWorkspace.service.js";
import { getBucket } from "../config/firebase.js";
import { ServiceError } from "../utils/serviceError.js";

/**
 * SCRUM-113: Ensure coverage directory exists in rootDir
 * (Jest creates automatically; this verifies and creates if missing)
 */
export const ensureCoverageOutputDir = (rootDir) => {
    const coverageDir = path.join(rootDir, "coverage");
    if (!fs.existsSync(coverageDir)) {
        fs.mkdirSync(coverageDir, { recursive: true });
    }
    return coverageDir;
};

/**
 * Upload a file to Firebase Storage and return storagePath.
 * @param {Buffer} buffer   - File content
 * @param {string} destPath - Destination path on Firebase (e.g. coverage/xxx/summary.json)
 * @param {string} mimeType
 */
const uploadBufferToFirebase = async (buffer, destPath, mimeType) => {
    let timer;
    try {
        const uploadPromise = new Promise((resolve, reject) => {
            const blob = getBucket().file(destPath);
            const stream = blob.createWriteStream({ metadata: { contentType: mimeType } });
            stream.on("error", reject);
            stream.on("finish", resolve);
            stream.end(buffer);
        });
        const timeoutPromise = new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`Firebase upload timeout (10s) for ${destPath}`)), 10000);
            timer.unref?.();
        });
        await Promise.race([uploadPromise, timeoutPromise]);
        return destPath;
    } catch (err) {
        console.warn(`[CoverageStorage] Firebase upload warning for ${destPath}: ${err.message}`);
        return null;
    } finally {
        if (timer) clearTimeout(timer);
    }
};

/**
 * SCRUM-84: Save coverage files to Firebase Storage and update snapshot.
 *
 * Upload:
 *  - SCRUM-114: coverage-summary.json
 *  - SCRUM-115: coverage-final.json
 *  - SCRUM-116: lcov.info
 *
 * Return the artifact prefix for persistence in the scoped job result.
 *
 * @param {string} snapshotId
 * @param {string} projectId
 * @param {string} coverageDir  - Local path to coverage/ directory
 * @returns {{ summaryPath, finalPath, lcovPath }} - Firebase storage paths
 */
export const storeCoverageOutputs = async (snapshotId, projectId, coverageDir) => {
    if (!snapshotId || !projectId || !coverageDir) {
        throw new ServiceError("snapshotId, projectId and coverageDir are required", 400);
    }

    const operation = currentProjectOperation();
    const baseStoragePath = `projects/${projectId}/snapshots/${snapshotId}${operation ? `/operations/${operation.operationId}` : ""}/coverage`;
    const results = {};
    const uploadJobs = [];

    // ── SCRUM-114: Upload coverage-summary.json ───────────────────────────
    const summaryFile = path.join(coverageDir, "coverage-summary.json");
    if (fs.existsSync(summaryFile)) {
        const buf = fs.readFileSync(summaryFile);
        const dest = `${baseStoragePath}/coverage-summary.json`;
        results.summaryStoragePath = dest;
        uploadJobs.push(() =>
            uploadBufferToFirebase(buf, dest, "application/json").then(() => {
                console.log(`[CoverageStorage] Uploaded coverage-summary.json → ${dest}`);
            })
        );
    } else {
        console.warn(`[CoverageStorage] coverage-summary.json not found at ${summaryFile}`);
    }

    // ── SCRUM-115: Upload coverage-final.json ────────────────────────────
    const finalFile = path.join(coverageDir, "coverage-final.json");
    if (fs.existsSync(finalFile)) {
        const buf = fs.readFileSync(finalFile);
        const dest = `${baseStoragePath}/coverage-final.json`;
        results.finalStoragePath = dest;
        uploadJobs.push(() =>
            uploadBufferToFirebase(buf, dest, "application/json").then(() => {
                console.log(`[CoverageStorage] Uploaded coverage-final.json → ${dest}`);
            })
        );
    } else {
        console.warn(`[CoverageStorage] coverage-final.json not found at ${finalFile}`);
    }

    // ── SCRUM-116: Upload lcov.info ───────────────────────────────────────
    const lcovFile = path.join(coverageDir, "lcov.info");
    if (fs.existsSync(lcovFile)) {
        const buf = fs.readFileSync(lcovFile);
        const dest = `${baseStoragePath}/lcov.info`;
        results.lcovStoragePath = dest;
        uploadJobs.push(() =>
            uploadBufferToFirebase(buf, dest, "text/plain").then(() => {
                console.log(`[CoverageStorage] Uploaded lcov.info → ${dest}`);
            })
        );
    } else {
        console.warn(`[CoverageStorage] lcov.info not found at ${lcovFile}`);
    }

    // ── Integration Scenarios ───────────────────────────────────────
    const scenariosFile = path.join(coverageDir, "integration-scenarios.json");
    if (fs.existsSync(scenariosFile)) {
        const buf = fs.readFileSync(scenariosFile);
        const dest = `${baseStoragePath}/integration-scenarios.json`;
        results.scenariosStoragePath = dest;
        uploadJobs.push(() =>
            uploadBufferToFirebase(buf, dest, "application/json").then(() => {
                console.log(`[CoverageStorage] Uploaded integration-scenarios.json → ${dest}`);
            })
        );
    }

    // ── Runtime Evidence ─────────────────────────────────────────────
    const evidenceFile = path.join(coverageDir, "runtime-evidence.json");
    if (fs.existsSync(evidenceFile)) {
        const buf = fs.readFileSync(evidenceFile);
        const dest = `${baseStoragePath}/runtime-evidence.json`;
        results.evidenceStoragePath = dest;
        uploadJobs.push(() =>
            uploadBufferToFirebase(buf, dest, "application/json").then(() => {
                console.log(`[CoverageStorage] Uploaded runtime-evidence.json → ${dest}`);
            })
        );
    }

    if (uploadJobs.length > 0) {
        if (operation && process.env.NODE_ENV !== "test") {
            // Buffers are already read into memory; upload asynchronously after
            // commit so Firebase latency does not block job completion.
            deferPreparedCommit(() => {
                void Promise.allSettled(uploadJobs.map((fn) => fn())).catch((err) => {
                    console.warn("[CoverageStorage] Deferred Firebase upload error:", err?.message || err);
                });
            });
        } else {
            await Promise.allSettled(uploadJobs.map((fn) => fn()));
        }
    }

    // Snapshot.storagePath identifies its original uploaded archive/Git source.
    // Coverage belongs to the job/operation result and must not replace that
    // source pointer when another member runs a new analysis.

    return {
        baseStoragePath,
        ...results,
    };
};
