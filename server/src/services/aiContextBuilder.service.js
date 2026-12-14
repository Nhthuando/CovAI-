import prisma from "../config/prisma.js";
import fs from "fs";
import path from "path";
import { ServiceError } from "../utils/serviceError.js";
import { generateInputHash, reuseCachedContext, saveCacheRecord } from "./aiContextCache.service.js";
import { currentProjectOperation, operationSnapshot } from "./projectOperationWorkspace.service.js";
import { resolveProjectRoot } from "../utils/projectRootResolver.js";

// Helper to collect files recursively
function collectFiles(dir, isMatch, rootDir = dir) {
    let results = [];
    try {
        if (!fs.existsSync(dir)) return results;
        const items = fs.readdirSync(dir);
        for (const item of items) {
            if (
                item === "node_modules" ||
                item === ".git" ||
                item === "coverage" ||
                item === "coverage-report" ||
                item === "dist" ||
                item === "build" ||
                item === ".covai" ||
                item === ".covai-temp" ||
                item === ".covai-system-test" ||
                item === "test-results" ||
                item === "playwright-report" ||
                item === "uploads" ||
                item === ".nyc_output" ||
                item === ".next" ||
                item === ".nuxt" ||
                item === ".vite" ||
                item === ".vitest"
            ) continue;

            const itemPath = path.join(dir, item);
            const stat = fs.statSync(itemPath);

            if (stat.isDirectory()) {
                results = results.concat(collectFiles(itemPath, isMatch, rootDir));
            } else {
                if (/\.min\.[cm]?js$|\.bundle\.[cm]?js$/i.test(item)) continue;
                if (isMatch(item, itemPath)) {
                    // Limit file size to avoid loading huge minified or generated files
                    if (stat.size <= 500 * 1024) { // max 500KB per file
                        const content = fs.readFileSync(itemPath, "utf-8");
                        const relativePath = path.relative(rootDir, itemPath).replace(/\\/g, "/");
                        results.push({
                            path: relativePath,
                            content,
                        });
                    }
                }
            }
        }
    } catch (e) {
        console.error("Error collecting files:", e);
    }
    return results;
}

/**
 * SCRUM-380: Load source code
 */
const sourceCodeMemoryCache = new Map();
const MAX_SOURCE_CACHE_ENTRIES = 3;

export const clearSourceCodeCache = (snapshotId = null) => {
    if (snapshotId) {
        sourceCodeMemoryCache.delete(snapshotId);
    } else {
        sourceCodeMemoryCache.clear();
    }
};

export const loadSourceCode = async (snapshotId, knownRootDir = null) => {
    if (snapshotId && sourceCodeMemoryCache.has(snapshotId)) {
        return sourceCodeMemoryCache.get(snapshotId);
    }
    let rootDirToUse = knownRootDir;
    if (!rootDirToUse) {
        const snapshot = operationSnapshot(await prisma.projectSnapshot.findUnique({ where: { id: snapshotId } }));
        if (!snapshot || !snapshot.rootDir) {
            throw new ServiceError("Snapshot root directory not found", 404);
        }
        rootDirToUse = snapshot.rootDir;
    }
    const effectiveRootDir = resolveProjectRoot(rootDirToUse) || rootDirToUse;

    const isSourceMatch = (fileName, filePath) => {
        const ext = path.extname(fileName).toLowerCase();
        const validExts = [".js", ".jsx", ".ts", ".tsx", ".prisma"];
        const isTest = fileName.includes(".test.") || fileName.includes(".spec.");
        return validExts.includes(ext) && !isTest;
    };

    const files = collectFiles(effectiveRootDir, isSourceMatch);
    if (snapshotId) {
        if (sourceCodeMemoryCache.size >= MAX_SOURCE_CACHE_ENTRIES) {
            const oldest = sourceCodeMemoryCache.keys().next().value;
            if (oldest !== undefined) sourceCodeMemoryCache.delete(oldest);
        }
        sourceCodeMemoryCache.set(snapshotId, files);
    }
    return files;
};

/**
 * SCRUM-383: Load existing test files
 */
export const loadTestFiles = async (snapshotId) => {
    const snapshot = operationSnapshot(await prisma.projectSnapshot.findUnique({ where: { id: snapshotId } }));
    if (!snapshot || !snapshot.rootDir) {
        throw new ServiceError("Snapshot root directory not found", 404);
    }
    const effectiveRootDir = resolveProjectRoot(snapshot.rootDir) || snapshot.rootDir;

    const isTestMatch = (fileName, filePath) => {
        const ext = path.extname(fileName).toLowerCase();
        const validExts = [".js", ".jsx", ".ts", ".tsx"];
        const isTest = fileName.includes(".test.") || fileName.includes(".spec.");
        return validExts.includes(ext) && isTest;
    };

    return collectFiles(effectiveRootDir, isTestMatch);
};

/**
 * SCRUM-384: Load Cyclomatic Complexity data
 */
export const loadComplexityMetrics = async (snapshotId) => {
    const metrics = await prisma.cyclomatic.findMany({
        where: { snapshotId },
        select: {
            filePath: true,
            functionName: true,
            value: true
        }
    });
    return metrics;
};

/**
 * SCRUM-385: Load CFG data
 */
export const loadCfgData = async (snapshotId) => {
    const cfgs = await prisma.cfg.findMany({
        where: { snapshotId },
        select: {
            filePath: true,
            functionName: true,
            startLine: true,
            endLine: true,
            graphJson: true
        }
    });
    return cfgs;
};

/**
 * SCRUM-379: Load CoverageFunction data
 */
export const loadCoverageData = async (snapshotId) => {
    const summary = await prisma.coverageSummary.findUnique({
        where: { snapshotId },
    });

    const files = await prisma.coverageFile.findMany({
        where: { snapshotId },
        select: { filePath: true, linesPct: true, branchesPct: true, funcsPct: true, stmtsPct: true }
    });

    const functions = await prisma.coverageFunction.findMany({
        where: { snapshotId },
        select: { filePath: true, functionName: true, startLine: true, hit: true }
    });

    return {
        summary,
        files,
        functions
    };
};

/**
 * SCRUM-381: Validate context size
 */
export const validateContextSize = (payloadJson) => {
    // Limit context size to 20 MB to avoid excessive memory usage and ensure it fits within Gemini's context window.
    const MAX_SIZE_BYTES = 20 * 1024 * 1024;
    const sizeInBytes = Buffer.byteLength(payloadJson, 'utf8');
    
    if (sizeInBytes > MAX_SIZE_BYTES) {
        throw new ServiceError(`Context size exceeds limit: ${(sizeInBytes / 1024 / 1024).toFixed(2)} MB > 20 MB`, 400);
    }
    
    return true;
};

/**
 * SCRUM-382: Build AI context object
 */
export const buildAiPayload = async (snapshotId, forceRebuild = false) => {
    try {
        const snapshot = await prisma.projectSnapshot.findUnique({
            where: { id: snapshotId },
            select: { selectedTestingFramework: true },
        });
        const selectedTestingFramework = ["jest", "vitest"].includes(snapshot?.selectedTestingFramework)
            ? snapshot.selectedTestingFramework
            : null;
        if (!forceRebuild && !currentProjectOperation()) {
            try {
                const cachedPayload = await reuseCachedContext(snapshotId);
                if (cachedPayload) {
                    const payload = { ...cachedPayload, selectedTestingFramework };
                    console.log(`[AIContextBuilder] Reusing cached context for snapshot ${snapshotId}`);
                    return {
                        payload,
                        payloadJson: JSON.stringify(payload),
                        cached: true
                    };
                }
            } catch (cacheError) {
                // Cache not found or invalid, proceed to build
            }
        }

        const [sourceCode, testFiles, complexity, cfg, coverage] = await Promise.all([
            loadSourceCode(snapshotId).catch(() => []),
            loadTestFiles(snapshotId).catch(() => []),
            loadComplexityMetrics(snapshotId).catch(() => []),
            loadCfgData(snapshotId).catch(() => []),
            loadCoverageData(snapshotId).catch(() => ({}))
        ]);

        const payload = {
            snapshotId,
            sourceCode,
            testFiles,
            complexity,
            cfg,
            coverage,
            selectedTestingFramework,
        };

        const payloadJson = JSON.stringify(payload);
        
        // Validate context size (SCRUM-381)
        validateContextSize(payloadJson);

        // Generate hash (SCRUM-280)
        const inputHash = generateInputHash(payloadJson);

        // Save cache record (SCRUM-283)
        const contextCache = await saveCacheRecord(snapshotId, inputHash, payloadJson);

        return {
            payload,
            payloadJson,
            inputHash,
            contextCache,
            cached: false
        };
    } catch (error) {
        console.error(`[AIContextBuilder] Error building payload for snapshot ${snapshotId}:`, error);
        throw new ServiceError("Failed to build AI payload", 500);
    }
};
