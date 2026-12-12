import prisma from "../config/prisma.js";
import { ServiceError } from "../utils/serviceError.js";
import { canonicalizeFilePath } from "../utils/pathSanitizer.js";
import {
  isBusinessLogicSourceFile,
  isUnitScanSourceFile,
  isTestFilePath,
  extractProjectCoverageExclusions,
} from "../utils/businessLogicFileDetector.js";
import path from "node:path";
import { resolveProjectAccess } from "./projectAccess.service.js";
import {
  operationSnapshot,
  currentProjectOperation,
  stagePreparedPublication,
} from "./projectOperationWorkspace.service.js";
import { upsertCoverageFileRows } from "./coverageFilePersistence.service.js";
import {
  operationSnapshot,
  currentProjectOperation,
  stagePreparedPublication,
} from "./projectOperationWorkspace.service.js";

const assertStringField = (value, fieldName) => {
  if (!value || typeof value !== "string" || value.trim().length === 0) {
    throw new ServiceError(`${fieldName} is required`, 400);
  }
};

const normalizeCoverageValue = (value) => {
  if (typeof value === "number") {
    return value;
  }

  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  return null;
};

const calculatePct = (section, isFileCovered = false) => {
  if (!section || typeof section !== "object") {
    return null;
  }

  if (section.pct !== undefined) {
    if (typeof section.pct === "number") return section.pct;
    if (section.pct === "Unknown") return 0;
  }

  const covered = normalizeCoverageValue(section.covered);
  const total = normalizeCoverageValue(section.total);
  if (total !== null && total >= 0 && covered !== null) {
    if (total === 0) {
      return isFileCovered ? 100 : 0;
    }
    return (covered / total) * 100;
  }

  const hits = normalizeCoverageValue(section.hits);
  if (hits !== null && normalizeCoverageValue(section.total) === null) {
    return hits;
  }

  return null;
};

export const extractFilePath = (entry, key, rootDir = "") => {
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
    if (
      relative &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    ) {
      raw = relative;
    }
  }

  return canonicalizeFilePath(raw, rootDir) || raw;
};

const calculateIstanbulPct = (map, isFileCovered = false) => {
  if (!map || typeof map !== "object") {
    return null;
  }

  const values = Object.values(map);
  if (values.length === 0) {
    return isFileCovered ? 100 : 0;
  }

  const coveredCount = values.filter((v) => {
    if (Array.isArray(v)) {
      return v.some((x) => x > 0);
    }
    return v > 0;
  }).length;

  return (coveredCount / values.length) * 100;
};

const getCoverageRecords = (coverageReport, rootDir = "") => {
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
      .filter(
        ([key]) =>
          key !== "total" &&
          key !== "summary" &&
          key !== "metadata" &&
          key !== "testType",
      )
      .map(([key, value]) => ({ ...value, filePath: key }));
  }

  return entries
    .map((entry, index) => {
      const filePath = extractFilePath(
        entry,
        entry.filePath || entry.path || index,
        rootDir,
      );
      if (!filePath || typeof filePath !== "string") {
        return null;
      }

      const linesPct =
        calculatePct(entry.lines) ??
        calculatePct(entry.line) ??
        calculatePct(entry.linesCoverage) ??
        calculateIstanbulPct(entry.s) ??
        0;
      const isFileCovered = linesPct > 0;

      const funcsPct =
        calculatePct(entry.functions, isFileCovered) ??
        calculatePct(entry.function, isFileCovered) ??
        calculatePct(entry.funcs, isFileCovered) ??
        calculateIstanbulPct(entry.f, isFileCovered);
      const branchesPct =
        calculatePct(entry.branches, isFileCovered) ??
        calculatePct(entry.branch, isFileCovered) ??
        calculateIstanbulPct(entry.b, isFileCovered);
      const stmtsPct =
        calculatePct(entry.statements, isFileCovered) ??
        calculatePct(entry.statement, isFileCovered) ??
        calculatePct(entry.stmts, isFileCovered) ??
        calculateIstanbulPct(entry.s, isFileCovered);

      return {
        filePath,
        linesPct: linesPct !== null ? Math.round(linesPct * 100) / 100 : 0,
        funcsPct: funcsPct !== null ? Math.round(funcsPct * 100) / 100 : 0,
        branchesPct:
          branchesPct !== null ? Math.round(branchesPct * 100) / 100 : 0,
        stmtsPct: stmtsPct !== null ? Math.round(stmtsPct * 100) / 100 : 0,
      };
    })
    .filter(Boolean);
};

const getTotalCoverageSummary = (coverageReport) => {
  if (!coverageReport || typeof coverageReport !== "object") {
    return null;
  }

  const total = coverageReport.total ?? coverageReport.summary;
  if (!total || typeof total !== "object") {
    return null;
  }

  const astStmtsPct = calculateIstanbulPct(total.s);
  const astFuncsPct = calculateIstanbulPct(total.f);
  const astBranchesPct = calculateIstanbulPct(total.b);

  const rawStmtsPct =
    calculatePct(total.statements) ??
    calculatePct(total.statement) ??
    calculatePct(total.stmts);
  const rawFuncsPct =
    calculatePct(total.functions) ?? calculatePct(total.function);
  const rawBranchesPct =
    calculatePct(total.branches) ?? calculatePct(total.branch);
  const rawLinesPct = calculatePct(total.lines) ?? calculatePct(total.line);

  return {
    linesPct: rawLinesPct ?? astStmtsPct ?? 0,
    branchesPct: rawBranchesPct ?? astBranchesPct ?? 0,
    funcsPct: rawFuncsPct ?? astFuncsPct ?? 0,
    stmtsPct: rawStmtsPct ?? astStmtsPct ?? 0,
  };
};

export const parseCoverageFilesForSnapshot = async ({
  projectId,
  snapshotId,
  coverageReport,
  userId,
  testType: explicitTestType,
  preserveOtherFiles = false,
  preserveUnitRows = false,
  skipSummaryUpsert = false,
  db = prisma,
}) => {
  assertStringField(projectId, "projectId");
  assertStringField(snapshotId, "snapshotId");

  if (!coverageReport || typeof coverageReport !== "object") {
    throw new ServiceError("Invalid coverage report", 400);
  }

  let snapshot = await db.projectSnapshot.findFirst({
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

  await resolveProjectAccess({
    projectId,
    userId,
    capability: "tests.run",
    db,
  });
  snapshot = operationSnapshot(snapshot);

  const configExclusions = snapshot.rootDir
    ? extractProjectCoverageExclusions(snapshot.rootDir)
    : [];
  const coverageRows = getCoverageRecords(coverageReport, snapshot.rootDir);

  const testType = explicitTestType || coverageReport.testType || "UNIT"; // 'UNIT' or 'INTEGRATION'
  const isIgnoredArtifactPath = (filePath) =>
    /(^|\/)(node_modules|coverage|dist|build|out|\.next|\.nuxt|\.turbo|\.git|\.cache|\.covai-temp|\.covai_journal)\//i.test(
      filePath.replace(/\\/g, "/"),
    );

  const strictUnitRows =
    testType === "UNIT"
      ? coverageRows.filter(
          (row) =>
            row.filePath &&
            isBusinessLogicSourceFile(row.filePath, configExclusions),
        )
      : [];
  const useStrictUnitFilter = testType === "UNIT" && strictUnitRows.length > 0;

  const dedupedMap = new Map();
  for (const row of coverageRows) {
    if (!row.filePath) continue;
    if (testType === "UNIT") {
      const eligible = useStrictUnitFilter
        ? isBusinessLogicSourceFile(row.filePath, configExclusions)
        : isUnitScanSourceFile(row.filePath, configExclusions);
      if (!eligible) continue;
    } else if (
      isTestFilePath(row.filePath) ||
      isIgnoredArtifactPath(row.filePath)
    ) {
      continue;
    }
    if (!dedupedMap.has(row.filePath)) {
      dedupedMap.set(row.filePath, {
        snapshotId,
        filePath: row.filePath,
        linesPct: row.linesPct,
        branchesPct: row.branchesPct,
        funcsPct: row.funcsPct,
        stmtsPct: row.stmtsPct,
      });
    } else {
      const existing = dedupedMap.get(row.filePath);
      existing.linesPct = Math.max(existing.linesPct || 0, row.linesPct || 0);
      existing.branchesPct = Math.max(
        existing.branchesPct || 0,
        row.branchesPct || 0,
      );
      existing.funcsPct = Math.max(existing.funcsPct || 0, row.funcsPct || 0);
      existing.stmtsPct = Math.max(existing.stmtsPct || 0, row.stmtsPct || 0);
    }
  }
  const formattedRows = Array.from(dedupedMap.values());

  const rawSummary = getTotalCoverageSummary(coverageReport);
  let summaryRow = rawSummary || {
    linesPct: 0,
    branchesPct: 0,
    funcsPct: 0,
    stmtsPct: 0,
  };

  if (
    testType === "UNIT" &&
    !Array.isArray(coverageReport) &&
    typeof coverageReport === "object"
  ) {
    const rawEntries = Object.entries(coverageReport).filter(
      ([k, v]) =>
        k !== "total" &&
        k !== "summary" &&
        k !== "metadata" &&
        k !== "testType" &&
        v &&
        typeof v === "object" &&
        v.lines?.total != null,
    );
    const allowedSet = new Set(formattedRows.map((r) => r.filePath));
    let lCov = 0,
      lTot = 0,
      bCov = 0,
      bTot = 0,
      fCov = 0,
      fTot = 0,
      sCov = 0,
      sTot = 0;
    let countedAny = false;
    for (const [k, v] of rawEntries) {
      const fp = extractFilePath(v, k, snapshot.rootDir);
      if (!fp || !allowedSet.has(fp)) continue;
      countedAny = true;
      lCov += Number(v.lines?.covered ?? 0);
      lTot += Number(v.lines?.total ?? 0);
      bCov += Number(v.branches?.covered ?? 0);
      bTot += Number(v.branches?.total ?? 0);
      fCov += Number(v.functions?.covered ?? 0);
      fTot += Number(v.functions?.total ?? 0);
      sCov += Number(v.statements?.covered ?? 0);
      sTot += Number(v.statements?.total ?? 0);
    }
    if (countedAny) {
      const lPct = lTot > 0 ? Number(((lCov / lTot) * 100).toFixed(1)) : 0;
      const bPct =
        bTot > 0
          ? Number(((bCov / bTot) * 100).toFixed(1))
          : lCov > 0 && lPct === 100
            ? 100
            : 0;
      const fPct = fTot > 0 ? Number(((fCov / fTot) * 100).toFixed(1)) : 0;
      const sPct = sTot > 0 ? Number(((sCov / sTot) * 100).toFixed(1)) : 0;
      summaryRow = {
        linesPct: lPct,
        branchesPct: bPct,
        funcsPct: fPct,
        stmtsPct: sPct,
      };
    }
  }

  const safeNum = (v) => {
    if (typeof v === "number" && !isNaN(v)) return v;
    if (typeof v === "string") {
      const p = parseFloat(v);
      if (!isNaN(p)) return p;
    }
    return 0;
  };

  const persist = async (tx) => {
    if (testType === "INTEGRATION" || preserveOtherFiles) {
      // Preserve previously parsed CoverageFile rows while upserting updated files
      for (const row of formattedRows) {
        await tx.coverageFile.upsert({
          where: {
            snapshotId_filePath: {
              snapshotId: row.snapshotId,
              filePath: row.filePath,
            },
          },
          create: row,
          update:
            testType === "INTEGRATION" &&
            preserveUnitRows &&
            isBusinessLogicSourceFile(row.filePath, configExclusions)
              ? {}
              : {
                  linesPct: row.linesPct,
                  branchesPct: row.branchesPct,
                  funcsPct: row.funcsPct,
                  stmtsPct: row.stmtsPct,
                },
        });
      }
    } else {
      await tx.coverageFile.deleteMany({
        where: { snapshotId },
      });

      if (formattedRows.length > 0) {
        await tx.coverageFile.createMany({
          data: formattedRows,
          skipDuplicates: true,
        });
      }
    }

    if (
      rawSummary &&
      testType !== "INTEGRATION" &&
      !preserveOtherFiles &&
      !skipSummaryUpsert
    ) {
      await tx.coverageSummary.upsert({
        where: { snapshotId },
        update: {
          linesPct: safeNum(summaryRow.linesPct),
          branchesPct: safeNum(summaryRow.branchesPct),
          funcsPct: safeNum(summaryRow.funcsPct),
          stmtsPct: safeNum(summaryRow.stmtsPct),
        },
        create: {
          snapshotId,
          linesPct: safeNum(summaryRow.linesPct),
          branchesPct: safeNum(summaryRow.branchesPct),
          funcsPct: safeNum(summaryRow.funcsPct),
          stmtsPct: safeNum(summaryRow.stmtsPct),
        },
      });
    }
  };
  if (currentProjectOperation()?.preparedPublications)
    await stagePreparedPublication(persist);
  else if (db !== prisma) await persist(db);
  else await db.$transaction(persist, { maxWait: 15000, timeout: 30000 });

  return {
    totalFiles: formattedRows.length,
    summary: summaryRow,
    files: formattedRows,
  };
};
