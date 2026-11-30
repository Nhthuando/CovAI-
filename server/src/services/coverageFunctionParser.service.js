import { resolveProjectAccess } from './projectAccess.service.js';
import { operationSnapshot,currentProjectOperation,stagePreparedPublication } from './projectOperationWorkspace.service.js';
import fs from "fs";
import path from "path";
import prisma from "../config/prisma.js";
import { ServiceError } from "../utils/serviceError.js";
import { canonicalizeFilePath } from "../utils/pathSanitizer.js";
import { isBusinessLogicSourceFile } from "../utils/businessLogicFileDetector.js";

const assertStringField = (value, fieldName) => {
    if (!value || typeof value !== "string" || value.trim().length === 0) {
        throw new ServiceError(`${fieldName} is required`, 400);
    }
};

const normalizeNumber = (value) => {
    if (typeof value === "number" && Number.isFinite(value)) {
        return Math.trunc(value);
    }
    if (typeof value === "string") {
        const parsed = Number(value);
        return Number.isFinite(parsed) ? Math.trunc(parsed) : null;
    }
    return null;
};

const extractFilePath = (entry, key, rootDir = "") => {
    if (!entry || typeof entry !== "object") {
        return null;
    }

    let raw = null;
    if (entry.path && typeof entry.path === "string") {
        raw = entry.path;
    } else if (entry.filePath && typeof entry.filePath === "string") {
        raw = entry.filePath;
    } else if (entry.filename && typeof entry.filename === "string") {
        raw = entry.filename;
    } else if (typeof key === "string") {
        raw = key;
    }
    if (!raw || typeof raw !== "string") return null;
    if (rootDir && path.isAbsolute(raw)) {
        const relative = path.relative(rootDir, raw);
        if (relative && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative)) raw = relative;
    }

    return canonicalizeFilePath(raw, rootDir);
};

const extractFunctionRowsFromIstanbul = (entry, snapshotId, filePath, rootDir = null) => {
    const fnMap = entry.fnMap;
    const counts = entry.f;

    if (!fnMap || typeof fnMap !== "object" || !counts || typeof counts !== "object") {
        return [];
    }

    let codeLines = null;
    if (rootDir && typeof filePath === "string") {
        const candidatePaths = [
            filePath,
            path.join(rootDir, filePath),
            path.join(rootDir, filePath.replace(/^(\.?[\\/])+/, "")),
            path.join(rootDir, "src", path.basename(filePath))
        ];
        for (const cp of candidatePaths) {
            if (cp && fs.existsSync(cp)) {
                try {
                    codeLines = fs.readFileSync(cp, "utf8").split("\n");
                    break;
                } catch { }
            }
        }
    }

    return Object.entries(fnMap)
        .map(([fnId, fnMeta]) => {
            const hit = normalizeNumber(counts[fnId]);
            if (hit === null) {
                return null;
            }

            let functionName =
                (fnMeta && typeof fnMeta.name === "string" && fnMeta.name.trim()) ||
                `anonymous_${fnId}`;

            let startLine = null;
            let endLine = null;

            if (fnMeta && typeof fnMeta === "object") {
                if (fnMeta.loc && typeof fnMeta.loc === "object") {
                    startLine = normalizeNumber(fnMeta.loc.start?.line) ?? startLine;
                    endLine = normalizeNumber(fnMeta.loc.end?.line) ?? endLine;
                }
                if (startLine === null && fnMeta.decl && typeof fnMeta.decl === "object") {
                    startLine = normalizeNumber(fnMeta.decl.start?.line) ?? startLine;
                    endLine = normalizeNumber(fnMeta.decl.end?.line) ?? endLine;
                }
                if (startLine === null && typeof fnMeta.line === "number") {
                    startLine = normalizeNumber(fnMeta.line);
                }
            }

            if ((!functionName || functionName.startsWith("anonymous") || functionName.startsWith("(anonymous")) && Array.isArray(codeLines)) {
                const targetLineIdx = startLine ?? (typeof fnMeta?.line === "number" ? fnMeta.line : null);
                if (targetLineIdx && codeLines[targetLineIdx - 1]) {
                    const lineText = codeLines[targetLineIdx - 1];
                    const declMatch = lineText.match(/(?:export\s+)?(?:default\s+)?(?:const|let|var)\s+([a-zA-Z0-9_$]+)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[a-zA-Z0-9_$]+\s*=>)/i) ||
                        lineText.match(/\bfunction\s+([a-zA-Z0-9_$]+)\s*\(/i) ||
                        lineText.match(/^\s*(?:async\s+)?([a-zA-Z0-9_$]+)\s*:\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*=>)/i) ||
                        lineText.match(/^\s*(?:async\s+)?([a-zA-Z0-9_$]+)\s*\([^)]*\)\s*\{/i);
                    const extracted = declMatch?.[1] || "";
                    if (extracted && !/^(if|for|while|switch|catch|return|function|typeof|new|else)$/i.test(extracted)) {
                        functionName = extracted;
                    }
                }
            }

            return {
                snapshotId,
                filePath,
                functionName,
                startLine,
                endLine,
                hit,
            };
        })
        .filter(Boolean);
};

const extractFunctionRowsFromList = (entry, snapshotId, filePath) => {
    if (!Array.isArray(entry.functions)) {
        return [];
    }

    return entry.functions
        .map((fnEntry, index) => {
            if (!fnEntry || typeof fnEntry !== "object") {
                return null;
            }

            const functionName =
                (typeof fnEntry.name === "string" && fnEntry.name.trim()) ||
                `anonymous_${index}`;
            const hit = normalizeNumber(fnEntry.hit ?? fnEntry.hits ?? fnEntry.count ?? fnEntry.executionCount);
            if (hit === null) {
                return null;
            }

            const startLine = normalizeNumber(fnEntry.startLine ?? fnEntry.line ?? fnEntry.loc?.start?.line ?? fnEntry.decl?.start?.line);
            const endLine = normalizeNumber(fnEntry.endLine ?? fnEntry.loc?.end?.line ?? fnEntry.decl?.end?.line);

            return {
                snapshotId,
                filePath,
                functionName,
                startLine,
                endLine,
                hit,
            };
        })
        .filter(Boolean);
};

const getFunctionCoverageRecords = (coverageReport, snapshotId, rootDir = null) => {
    if (!coverageReport || typeof coverageReport !== "object") {
        return [];
    }

    let entries = [];
    if (Array.isArray(coverageReport)) {
        entries = coverageReport;
    } else if (Array.isArray(coverageReport.files)) {
        entries = coverageReport.files;
    } else if (Array.isArray(coverageReport.results)) {
        entries = coverageReport.results;
    } else {
        entries = Object.entries(coverageReport)
            .filter(([key]) => key !== "total" && key !== "summary" && key !== "metadata")
            .map(([key, value]) => ({ ...value, filePath: key }));
    }

    return entries.flatMap((entry, index) => {
        const filePath = extractFilePath(entry, entry.filePath || entry.path || index, rootDir);
        if (!filePath || typeof filePath !== "string") {
            return [];
        }

        const istanbulRecords = extractFunctionRowsFromIstanbul(entry, snapshotId, filePath, rootDir);
        if (istanbulRecords.length > 0) {
            return istanbulRecords;
        }

        return extractFunctionRowsFromList(entry, snapshotId, filePath);
    });
};

export const parseCoverageFunctionsForSnapshot = async ({
    projectId,
    snapshotId,
    coverageReport,
    userId,
    preserveOtherFiles = false,
    preserveUnitRows = false,
}) => {
    assertStringField(projectId, "projectId");
    assertStringField(snapshotId, "snapshotId");

    if (!coverageReport || typeof coverageReport !== "object") {
        throw new ServiceError("Invalid coverage report", 400);
    }

    let snapshot = await prisma.projectSnapshot.findFirst({
        where: {
            id: snapshotId,
            projectId,
        },
        include: {
            project: {
                select: {
                    ownerId: true,
                },
            },
        },
    });

    if (!snapshot) {
        throw new ServiceError("Snapshot not found for this project", 404);
    }

    await resolveProjectAccess({ projectId, userId, capability: "tests.run" });
    snapshot = operationSnapshot(snapshot);

    const functionRows = getFunctionCoverageRecords(coverageReport, snapshotId, snapshot.rootDir);

    const dedupedFuncsMap = new Map();
    for (const f of functionRows) {
        const key = `${f.filePath}::${f.functionName}::${f.startLine}`;
        if (!dedupedFuncsMap.has(key)) {
            dedupedFuncsMap.set(key, f);
        } else {
            const existing = dedupedFuncsMap.get(key);
            existing.hit = Math.max(existing.hit || 0, f.hit || 0);
        }
    }
    const uniqueFunctionRows = Array.from(dedupedFuncsMap.values());

    const persist = async tx => {
        let rowsToWrite = uniqueFunctionRows;
        if (preserveUnitRows) {
            const existing = await tx.coverageFunction.findMany({
                where: { snapshotId },
                select: { filePath: true },
                distinct: ["filePath"],
            });
            const ownedByUnit = new Set(existing.map((row) => row.filePath).filter((filePath) => isBusinessLogicSourceFile(filePath)));
            rowsToWrite = uniqueFunctionRows.filter((row) => !ownedByUnit.has(row.filePath));
            const touchedFiles = [...new Set(rowsToWrite.map((row) => row.filePath).filter(Boolean))];
            if (touchedFiles.length > 0) {
                await tx.coverageFunction.deleteMany({ where: { snapshotId, filePath: { in: touchedFiles } } });
            }
        } else if (preserveOtherFiles && uniqueFunctionRows.length > 0) {
            const touchedFiles = [...new Set(uniqueFunctionRows.map(r => r.filePath).filter(Boolean))];
            if (touchedFiles.length > 0) {
                await tx.coverageFunction.deleteMany({
                    where: { snapshotId, filePath: { in: touchedFiles } },
                });
            }
        } else if (!preserveOtherFiles) {
            await tx.coverageFunction.deleteMany({
                where: { snapshotId },
            });
        }

        if (rowsToWrite.length > 0) {
            await tx.coverageFunction.createMany({
                data: rowsToWrite,
                skipDuplicates: true,
            });
        }
    };
    if (currentProjectOperation()?.preparedPublications) await stagePreparedPublication(persist);
    else await prisma.$transaction(persist, { maxWait: 15000, timeout: 30000 });

    const functionsWithCovered = uniqueFunctionRows.map((f) => ({
        ...f,
        covered: Number(f.hit || 0) > 0,
    }));

    return {
        totalFunctions: functionsWithCovered.length,
        functions: functionsWithCovered,
    };
};
