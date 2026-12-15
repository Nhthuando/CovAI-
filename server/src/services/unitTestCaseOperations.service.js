import fs from "node:fs";
import path from "node:path";
import prisma from "../config/prisma.js";
import { ServiceError } from "../utils/serviceError.js";
import { inside, normalizeDiskPath } from "../utils/snapshotWorkspace.js";
import { resolveProjectRoot } from "../utils/projectRootResolver.js";
import { projectEditableWorkspaceRoot } from "./projectFileVersion.service.js";
import { saveUnitTestFileVersions } from "./unitTestVersion.service.js";
import { generateText, withGeminiChannel } from "./gemini.service.js";
import { summarizeUnitFailure } from "../../../shared/unitTestCaseCoverage.js";
import { extractUnitTestBlocks, parseTestAst as parseAst } from "../utils/testBlockExtractor.js";

export { extractUnitTestBlocks };

function assertValidTestSyntax(code, label = "test file") {
  try {
    parseAst(code);
  } catch (err) {
    throw new ServiceError(`Syntax error in ${label}: ${err.message}`, 400);
  }
}

/**
 * Resolves a snapshot rootDir and safe absolute file path inside it.
 */
function resolveSafeTestFile(snapshotRootDir, relTestFile, { mustExist = true } = {}) {
  const diskRoot = normalizeDiskPath(snapshotRootDir) || path.resolve(snapshotRootDir);
  const resolvedRoot = resolveProjectRoot(diskRoot) || diskRoot;
  const cleanRel = String(relTestFile || "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .trim();
  if (!cleanRel) {
    throw new ServiceError("testFile path is required.", 400);
  }
  const candidateDirect = path.resolve(diskRoot, cleanRel);
  const candidateRoot = path.resolve(resolvedRoot, cleanRel);
  const absPath = fs.existsSync(candidateDirect)
    ? candidateDirect
    : fs.existsSync(candidateRoot)
      ? candidateRoot
      : candidateRoot;

  if (!inside(path.resolve(diskRoot), absPath) && !inside(path.resolve(resolvedRoot), absPath)) {
    throw new ServiceError("Test file path escapes project root.", 403);
  }
  if (mustExist && !fs.existsSync(absPath)) {
    throw new ServiceError(`Test file not found: ${cleanRel}`, 404);
  }
  return {
    diskRoot: path.resolve(diskRoot),
    resolvedRoot: path.resolve(resolvedRoot),
    absPath,
    exists: fs.existsSync(absPath),
    relPath: path.relative(path.resolve(diskRoot), absPath).replace(/\\/g, "/"),
  };
}

function mirrorToEditableWorkspace(snapshot, relTestFile, updatedContent, { unlink = false } = {}) {
  try {
    if (!snapshot || !relTestFile) return;
    const editableRoot = projectEditableWorkspaceRoot(snapshot);
    if (!editableRoot || !fs.existsSync(editableRoot)) return;
    const cleanRel = String(relTestFile).replace(/\\/g, "/").replace(/^\/+/, "").trim();
    if (!cleanRel) return;
    const targetAbs = path.resolve(editableRoot, cleanRel);
    if (!inside(path.resolve(editableRoot), targetAbs)) return;
    const snapDiskRoot = normalizeDiskPath(snapshot.rootDir) || path.resolve(snapshot.rootDir || "");
    const snapDirect = snapDiskRoot ? path.resolve(snapDiskRoot, cleanRel) : "";
    if (snapDirect && path.resolve(targetAbs).toLowerCase() === path.resolve(snapDirect).toLowerCase()) {
      return;
    }
    if (unlink) {
      if (fs.existsSync(targetAbs)) fs.unlinkSync(targetAbs);
    } else if (typeof updatedContent === "string") {
      fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
      fs.writeFileSync(targetAbs, updatedContent, "utf8");
    }
  } catch (mirrorErr) {
    console.warn("[unitTestCaseOperations] Editable workspace mirror warning:", mirrorErr?.message || mirrorErr);
  }
}

function findMatchingBlock(blocks, targetTitle) {
  const norm = String(targetTitle || "").trim();
  if (!norm) return null;
  return (
    blocks.find((b) => b.title === norm) ||
    blocks.find((b) => b.title.trim().toLowerCase() === norm.toLowerCase()) ||
    null
  );
}

function stripCodeFences(raw = "") {
  let s = String(raw || "").trim();
  s = s.replace(/^```(?:[a-zA-Z0-9_-]+)?\s*\r?\n?/, "");
  s = s.replace(/\r?\n?```\s*$/, "");
  return s.trim();
}

function inferDefaultUnitTestPath(rootDir, sourceFile, framework = "jest") {
  const cleanSrc = String(sourceFile || "src/module.js").replace(/\\/g, "/").replace(/^\/+/, "");
  const ext = path.extname(cleanSrc) || ".js";
  const base = path.basename(cleanSrc, ext);
  const parts = cleanSrc.split("/");
  const subpkg = ["server", "backend", "api", "client", "frontend"].includes(parts[0]) ? parts[0] : "";
  const testDir = subpkg ? `${subpkg}/tests/unit` : "tests/unit";
  const prefix = `${testDir}/${base}.test${ext}`;
  return { testFile: prefix, framework };
}

function readOptionalSource(rootDir, relSourceFile) {
  if (!relSourceFile) return "";
  const clean = String(relSourceFile).replace(/\\/g, "/").replace(/^\/+/, "");
  for (const cand of [path.resolve(rootDir, clean), path.resolve(rootDir, "server", clean)]) {
    if (inside(rootDir, cand) && fs.existsSync(cand) && fs.statSync(cand).isFile()) {
      return fs.readFileSync(cand, "utf8").slice(0, 14000);
    }
  }
  return "";
}

function persistWithVersion({ snapshotId, diskRoot, projectId, sourceFile, relTestFile, originalContent, updatedContent, summary, isExisting }) {
  try {
    saveUnitTestFileVersions({
      snapshotId,
      rootDir: diskRoot,
      projectId,
      sourceFile,
      testFile: relTestFile,
      originalContent,
      updatedContent,
      summary,
      isExisting,
      status: "APPLIED",
    });
  } catch (verErr) {
    console.warn("[unitTestCaseOperations] Version save warning:", verErr.message);
  }
}

/**
 * Reads a unit test file and extracts a specific test case block (or full file).
 */
export async function getUnitTestCaseDetail({ snapshot, testFile, testName }) {
  const { absPath, relPath } = resolveSafeTestFile(snapshot.rootDir, testFile, { mustExist: true });
  const content = fs.readFileSync(absPath, "utf8");
  const blocks = extractUnitTestBlocks(content);
  const block = testName ? findMatchingBlock(blocks, testName) : null;
  return {
    testFile: relPath,
    testName: block?.title || testName || "",
    code: block?.code || content,
    fullContent: content,
    isSingleBlock: Boolean(block),
    startLine: block?.startLine || 1,
    endLine: block?.endLine || content.split("\n").length,
  };
}

/**
 * Updates an existing unit test case block (`it(...)` / `test(...)`) in place.
 */
export async function updateUnitTestCase({ snapshot, sourceFile, testFile, testName, code }) {
  if (!code || typeof code !== "string" || !code.trim()) {
    throw new ServiceError("Updated test code is required.", 400);
  }
  const { diskRoot, absPath, relPath } = resolveSafeTestFile(snapshot.rootDir, testFile, { mustExist: true });
  const originalContent = fs.readFileSync(absPath, "utf8");
  const cleanSnippet = stripCodeFences(code);
  assertValidTestSyntax(cleanSnippet, relPath);

  const blocks = extractUnitTestBlocks(originalContent);
  const target = findMatchingBlock(blocks, testName);

  let updatedContent;
  if (target && !/\b(?:describe|import|require\s*\()\b/.test(cleanSnippet.slice(0, 120))) {
    const normalizedSnippet = cleanSnippet.endsWith(";") ? cleanSnippet : cleanSnippet;
    updatedContent =
      originalContent.slice(0, target.start) +
      normalizedSnippet +
      originalContent.slice(target.end);
  } else if (!target && !cleanSnippet.includes("describe(") && blocks.length > 0) {
    throw new ServiceError(`Could not locate test case '${testName}' in ${relPath}.`, 404);
  } else {
    updatedContent = cleanSnippet + "\n";
  }

  assertValidTestSyntax(updatedContent, relPath);
  fs.writeFileSync(absPath, updatedContent, "utf8");
  mirrorToEditableWorkspace(snapshot, relPath, updatedContent);

  persistWithVersion({
    snapshotId: snapshot.id,
    diskRoot,
    projectId: snapshot.projectId,
    sourceFile,
    relTestFile: relPath,
    originalContent,
    updatedContent,
    summary: `Edited unit test case: ${testName || path.basename(relPath)}`,
    isExisting: true,
  });

  return { testFile: relPath, updatedContent, updatedTestName: testName };
}

/**
 * Adds a new unit test case block (`it(...)` / `test(...)`) to an existing or new unit test file.
 */
export async function addUnitTestCase({ snapshot, sourceFile, testFile, testName, code, framework = "jest" }) {
  if (!code || typeof code !== "string" || !code.trim()) {
    throw new ServiceError("Test case code is required.", 400);
  }
  const targetRel = testFile || inferDefaultUnitTestPath(snapshot.rootDir, sourceFile, framework).testFile;
  const { diskRoot, absPath, relPath } = resolveSafeTestFile(snapshot.rootDir, targetRel, { mustExist: false });
  const cleanSnippet = stripCodeFences(code);
  assertValidTestSyntax(cleanSnippet, "new test case");

  const exists = fs.existsSync(absPath);
  const originalContent = exists ? fs.readFileSync(absPath, "utf8") : "";
  let updatedContent;

  if (!exists || originalContent.trim().length === 0) {
    const isFullFile = /\b(?:import|require|describe)\b/.test(cleanSnippet);
    if (isFullFile) {
      updatedContent = cleanSnippet + "\n";
    } else {
      const suiteTitle = path.basename(sourceFile || relPath).replace(/\.[cm]?[jt]sx?$/i, "");
      const indented = cleanSnippet
        .split("\n")
        .map((line) => (line ? `  ${line}` : ""))
        .join("\n");
      updatedContent = `describe(${JSON.stringify(suiteTitle)}, () => {\n${indented}\n});\n`;
    }
  } else {
    const blocks = extractUnitTestBlocks(originalContent);
    const describeBlocks = blocks.describeBlocks || [];
    const lastBlock = blocks[blocks.length - 1];
    if (lastBlock) {
      const indented = cleanSnippet
        .split("\n")
        .map((line) => (line ? `  ${line}` : ""))
        .join("\n");
      updatedContent =
        originalContent.slice(0, lastBlock.end) +
        "\n\n" +
        indented +
        originalContent.slice(lastBlock.end);
    } else if (describeBlocks.length > 0 && describeBlocks[describeBlocks.length - 1].bodyEnd != null) {
      const insertAt = describeBlocks[describeBlocks.length - 1].bodyEnd - 1;
      updatedContent =
        originalContent.slice(0, insertAt) +
        `\n  ${cleanSnippet}\n` +
        originalContent.slice(insertAt);
    } else {
      updatedContent = originalContent.trimEnd() + "\n\n" + cleanSnippet + "\n";
    }
  }

  assertValidTestSyntax(updatedContent, relPath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, updatedContent, "utf8");
  mirrorToEditableWorkspace(snapshot, relPath, updatedContent);

  persistWithVersion({
    snapshotId: snapshot.id,
    diskRoot,
    projectId: snapshot.projectId,
    sourceFile,
    relTestFile: relPath,
    originalContent,
    updatedContent,
    summary: `Added unit test case: ${testName || "custom case"}`,
    isExisting: exists,
  });

  return { testFile: relPath, updatedContent, addedTestName: testName };
}

function sliceOutMatchedBlocks(originalContent, matchedBlocks = []) {
  const ordered = [...matchedBlocks].sort((a, b) => b.start - a.start);
  let updatedContent = originalContent;
  for (const target of ordered) {
    let start = target.start;
    let end = target.end;
    while (start > 0 && (updatedContent[start - 1] === " " || updatedContent[start - 1] === "\t")) {
      start--;
    }
    while (end < updatedContent.length && (updatedContent[end] === "\r" || updatedContent[end] === "\n")) {
      end++;
      if (updatedContent[end - 1] === "\n") break;
    }
    updatedContent = updatedContent.slice(0, start) + updatedContent.slice(end);
  }
  return updatedContent;
}

function normalizeScenarioPath(raw = "") {
  return String(raw || "")
    .replace(/\\/g, "/")
    .replace(/^.*?(?:uploads\/snapshots|storage\/projects)\/[^/]+\/(?:snapshots\/[^/]+\/)?(?:repo\/|workspace\/|project\/)?/i, "")
    .replace(/^.*?(?:\.?covai-temp\/collaboration-operations\/[^/]+\/)/i, "")
    .replace(/^\.?\//, "")
    .trim()
    .toLowerCase();
}

function stripUnitCasePrefix(raw = "") {
  return String(raw || "")
    .trim()
    .replace(/^\[[^\]]+\]\s*[:\-]?\s*/i, "")
    .replace(/^TC-[A-Z0-9_/&\-\s]+:\s*/i, "")
    .trim()
    .toLowerCase();
}

function scenarioTitleMatchesDeleted(rawTitle = "", lowerTitleSet = new Set(), strippedTitleSet = new Set()) {
  const norm = String(rawTitle || "").trim().toLowerCase();
  if (!norm) return false;
  if (lowerTitleSet.has(norm)) return true;
  const stripped = stripUnitCasePrefix(norm);
  if (stripped && strippedTitleSet.has(stripped)) return true;
  for (const target of lowerTitleSet) {
    if (
      norm.endsWith(` > ${target}`) ||
      norm.endsWith(`>${target}`) ||
      norm.endsWith(` ${target}`)
    ) {
      return true;
    }
  }
  return false;
}

function fileMatchesDeletedSet(rawPath = "", lowerFileSet = new Set()) {
  const norm = normalizeScenarioPath(rawPath);
  if (!norm || lowerFileSet.size === 0) return false;
  if (lowerFileSet.has(norm)) return true;
  for (const df of lowerFileSet) {
    if (norm.endsWith(`/${df}`) || df.endsWith(`/${norm}`)) return true;
  }
  return false;
}

async function cleanupDeletedUnitDbState({
  snapshotId,
  diskRoot = null,
  deletedTitles = [],
  deletedFiles = [],
  deletedSourceFiles = [],
}) {
  if (
    !snapshotId ||
    (deletedTitles.length === 0 && deletedFiles.length === 0 && deletedSourceFiles.length === 0)
  ) {
    return;
  }
  const uniqueTitles = [...new Set(deletedTitles.map((t) => String(t || "").trim()).filter(Boolean))];
  const lowerTitleSet = new Set(uniqueTitles.map((t) => t.toLowerCase()));
  const strippedTitleSet = new Set(uniqueTitles.map(stripUnitCasePrefix).filter(Boolean));
  const lowerFileSet = new Set(
    deletedFiles.map((f) => normalizeScenarioPath(f)).filter(Boolean),
  );
  const lowerSourceSet = new Set(
    deletedSourceFiles.map((f) => normalizeScenarioPath(f)).filter(Boolean),
  );

  try {
    if (
      (lowerTitleSet.size > 0 || lowerFileSet.size > 0) &&
      typeof prisma?.testRun?.findMany === "function" &&
      typeof prisma?.testScenario?.findMany === "function"
    ) {
      const unitRuns = await prisma.testRun
        .findMany({
          where: { snapshotId, type: { in: ["JEST", "VITEST"] } },
          orderBy: { createdAt: "desc" },
          select: { id: true, totalTests: true, passedTests: true, failedTests: true },
        })
        .catch(() => []);

      for (const unitRun of unitRuns) {
        const allRows = await prisma.testScenario
          .findMany({
            where: { testRunId: unitRun.id },
            select: { id: true, title: true, testFile: true, status: true },
          })
          .catch(() => []);
        const matchingRows = allRows.filter(
          (r) =>
            fileMatchesDeletedSet(r.testFile, lowerFileSet) ||
            scenarioTitleMatchesDeleted(r.title, lowerTitleSet, strippedTitleSet),
        );
        if (matchingRows.length > 0) {
          await prisma.testScenario
            .deleteMany({ where: { id: { in: matchingRows.map((r) => r.id) } } })
            .catch(() => {});
          const removedPassed = matchingRows.filter((r) =>
            ["PASS", "PASSED"].includes(String(r.status || "").toUpperCase()),
          ).length;
          const removedFailed = matchingRows.filter((r) =>
            ["FAIL", "FAILED", "ERROR"].includes(String(r.status || "").toUpperCase()),
          ).length;
          await prisma.testRun
            .update({
              where: { id: unitRun.id },
              data: {
                totalTests: Math.max(0, (unitRun.totalTests || 0) - matchingRows.length),
                passedTests: Math.max(0, (unitRun.passedTests || 0) - removedPassed),
                failedTests: Math.max(0, (unitRun.failedTests || 0) - removedFailed),
              },
              select: { id: true },
            })
            .catch(() => {});
        }
      }
    }

    // Prune deleted scenarios from completed UNIT_TEST_SUGGEST jobs so browser reloads never resurrect deleted drafts
    if (
      (lowerTitleSet.size > 0 || lowerFileSet.size > 0 || lowerSourceSet.size > 0) &&
      typeof prisma?.job?.findMany === "function"
    ) {
      const suggestJobs = await prisma.job
        .findMany({
          where: { snapshotId, type: "UNIT_TEST_SUGGEST", status: "SUCCESS" },
          orderBy: { createdAt: "desc" },
          take: 10,
          select: { id: true, resultJson: true },
        })
        .catch(() => []);

      for (const sj of suggestJobs) {
        if (!sj?.resultJson) continue;
        let parsed = null;
        try {
          parsed = typeof sj.resultJson === "string" ? JSON.parse(sj.resultJson) : sj.resultJson;
        } catch {
          parsed = null;
        }
        if (!parsed || !Array.isArray(parsed.suggestions)) continue;
        let jobMutated = false;
        const nextSuggestions = [];
        for (const sug of parsed.suggestions) {
          const sugTestNorm = normalizeScenarioPath(sug?.testFile || sug?.targetTestFile || "");
          if (sugTestNorm && fileMatchesDeletedSet(sugTestNorm, lowerFileSet)) {
            jobMutated = true;
            continue;
          }
          const codeField =
            sug?.fullUpdatedContent ||
            sug?.suggestedTestCode ||
            sug?.generatedCode ||
            sug?.testCode ||
            sug?.code ||
            "";
          let nextCode = codeField;
          let removedInSug = false;
          if (codeField && lowerTitleSet.size > 0) {
            try {
              const blocks = extractUnitTestBlocks(codeField);
              const matched = blocks.filter((b) =>
                scenarioTitleMatchesDeleted(b.title, lowerTitleSet, strippedTitleSet),
              );
              if (matched.length > 0) {
                removedInSug = true;
                jobMutated = true;
                if (matched.length >= blocks.length) {
                  continue;
                }
                nextCode = sliceOutMatchedBlocks(codeField, matched);
              }
            } catch (_) {}
          }
          let nextTestCases = sug?.testCases;
          if (Array.isArray(sug?.testCases) && lowerTitleSet.size > 0) {
            const filteredCases = sug.testCases.filter(
              (tc) =>
                !scenarioTitleMatchesDeleted(
                  tc?.title || tc?.testName || tc?.name || "",
                  lowerTitleSet,
                  strippedTitleSet,
                ),
            );
            if (filteredCases.length !== sug.testCases.length) {
              removedInSug = true;
              jobMutated = true;
              nextTestCases = filteredCases;
              if (filteredCases.length === 0 && !nextCode.trim()) {
                continue;
              }
            }
          }
          if (removedInSug) {
            nextSuggestions.push({
              ...sug,
              ...(nextCode !== codeField
                ? {
                    fullUpdatedContent: nextCode,
                    suggestedTestCode: nextCode,
                    generatedCode: nextCode,
                    testCode: nextCode,
                  }
                : {}),
              ...(Array.isArray(nextTestCases) ? { testCases: nextTestCases } : {}),
            });
          } else {
            nextSuggestions.push(sug);
          }
        }
        if (jobMutated) {
          await prisma.job
            .update({
              where: { id: sj.id },
              data: { resultJson: JSON.stringify({ ...parsed, suggestions: nextSuggestions }) },
              select: { id: true },
            })
            .catch(() => {});
        }
      }
    }

    // Prune stale on-disk jest-results.json / vitest-results.json entries for deleted files/titles
    if (diskRoot && fs.existsSync(diskRoot) && (lowerFileSet.size > 0 || lowerTitleSet.size > 0)) {
      const resultCandidates = [
        path.join(diskRoot, "coverage", "unit", "jest-results.json"),
        path.join(diskRoot, "coverage", "unit", "vitest-results.json"),
        path.join(diskRoot, "coverage", "unit", "test-results.json"),
        path.join(diskRoot, "coverage", "jest-results.json"),
        path.join(diskRoot, "coverage", "vitest-results.json"),
        path.join(diskRoot, "coverage", "test-results.json"),
      ];
      for (const rp of resultCandidates) {
        if (!fs.existsSync(rp)) continue;
        try {
          const parsedRes = JSON.parse(fs.readFileSync(rp, "utf8"));
          if (!Array.isArray(parsedRes?.testResults)) continue;
          let changedJson = false;
          const nextResults = [];
          for (const suite of parsedRes.testResults) {
            if (fileMatchesDeletedSet(suite?.name || "", lowerFileSet)) {
              changedJson = true;
              continue;
            }
            if (Array.isArray(suite?.assertionResults) && lowerTitleSet.size > 0) {
              const filteredAssertions = suite.assertionResults.filter(
                (a) =>
                  !scenarioTitleMatchesDeleted(a?.title || a?.fullName || "", lowerTitleSet, strippedTitleSet),
              );
              if (filteredAssertions.length !== suite.assertionResults.length) {
                changedJson = true;
                if (filteredAssertions.length === 0) continue;
                nextResults.push({ ...suite, assertionResults: filteredAssertions });
                continue;
              }
            }
            nextResults.push(suite);
          }
          if (changedJson) {
            fs.writeFileSync(rp, JSON.stringify({ ...parsedRes, testResults: nextResults }), "utf8");
          }
        } catch (_) {}
      }
    }

    if (typeof prisma?.projectStructureAnalysis?.findUnique === "function") {
      const analysisRow = await prisma.projectStructureAnalysis
        .findUnique({
          where: { snapshotId },
          select: { resultJson: true },
        })
        .catch(() => null);
      if (analysisRow?.resultJson) {
        const parsed =
          typeof analysisRow.resultJson === "string"
            ? JSON.parse(analysisRow.resultJson)
            : analysisRow.resultJson;
        const filterSuiteList = (suites = []) =>
          suites
            .map((suite) => {
              const sf = String(suite?.filePath || suite?.path || "")
                .replace(/\\/g, "/")
                .replace(/^\/+/, "")
                .toLowerCase();
              if (lowerFileSet.has(sf)) return null;
              if (!Array.isArray(suite?.assertions)) return suite;
              const nextAssertions = suite.assertions.filter((a) => {
                const title = String(a?.title || a?.testName || "").trim().toLowerCase();
                return !lowerTitleSet.has(title);
              });
              if (suite.assertions.length > 0 && nextAssertions.length === 0) return null;
              return { ...suite, assertions: nextAssertions };
            })
            .filter(Boolean);

        let mutated = false;
        if (Array.isArray(parsed?.testSuites)) {
          parsed.testSuites = filterSuiteList(parsed.testSuites);
          mutated = true;
        }
        if (Array.isArray(parsed?.unitWorkspace?.testSuites)) {
          parsed.unitWorkspace.testSuites = filterSuiteList(parsed.unitWorkspace.testSuites);
          mutated = true;
        }
        if (parsed?.peakUnitReport) {
          delete parsed.peakUnitReport;
          mutated = true;
        }
        if (mutated) {
          await prisma.projectStructureAnalysis
            .update({
              where: { snapshotId },
              data: { resultJson: JSON.stringify(parsed) },
              select: { snapshotId: true },
            })
            .catch(() => {});
        }
      }
    }
  } catch (cleanupErr) {
    console.warn("[unitTestCaseOperations] DB cleanup warning:", cleanupErr?.message || cleanupErr);
  }
}

/**
 * Deletes multiple unit test case blocks (`it(...)` / `test(...)`) across one or more test files,
 * records Version History per modified file for 1-click rollback, removes empty 0-test files,
 * and cleans cached scenario rows in Prisma.
 */
export async function bulkDeleteUnitTestCases({ snapshot, items = [] }) {
  if (!Array.isArray(items) || items.length === 0) {
    return { deletedCount: 0, deletedFiles: [], modifiedFiles: [] };
  }

  const byFile = new Map();
  const virtualDeletedTitles = [];
  const virtualDeletedSourceFiles = [];
  for (const item of items) {
    const testFile = String(item?.testFile || "").trim();
    const testName = String(item?.testName || item?.title || "").trim();
    const sourceFile = String(item?.sourceFile || "").trim();
    const isDraftOnly = item?.isDraft === true || item?.isExisting === false;
    if (!testName && !testFile) continue;
    if (!testFile || isDraftOnly) {
      if (testName) virtualDeletedTitles.push(testName);
      if (sourceFile) virtualDeletedSourceFiles.push(sourceFile);
      continue;
    }
    const key = testFile.replace(/\\/g, "/").replace(/^\/+/, "");
    const group = byFile.get(key) || {
      testFile: key,
      sourceFile,
      titles: [],
    };
    if (testName && !group.titles.includes(testName)) group.titles.push(testName);
    byFile.set(key, group);
  }

  let deletedCount = 0;
  const deletedFiles = [];
  const modifiedFiles = [];
  const deletedTitles = [...virtualDeletedTitles];
  const deletedSourceFiles = [...virtualDeletedSourceFiles];
  let resolvedDiskRoot = normalizeDiskPath(snapshot.rootDir) || snapshot.rootDir || null;

  for (const group of byFile.values()) {
    const { diskRoot, absPath, relPath, exists } = resolveSafeTestFile(
      snapshot.rootDir,
      group.testFile,
      { mustExist: false },
    );
    resolvedDiskRoot = diskRoot || resolvedDiskRoot;
    if (!exists) {
      // File was never written to disk (e.g. draft-preview scenario) or already deleted:
      // still purge cached TestScenario / persisted suggestion records for its titles!
      for (const title of group.titles) {
        deletedTitles.push(title);
        deletedCount++;
      }
      if (group.titles.length === 0) {
        deletedFiles.push(relPath || group.testFile);
      }
      if (group.sourceFile) deletedSourceFiles.push(group.sourceFile);
      mirrorToEditableWorkspace(snapshot, relPath || group.testFile, "", { unlink: true });
      continue;
    }
    const originalContent = fs.readFileSync(absPath, "utf8");
    const blocks = extractUnitTestBlocks(originalContent);
    const matchedMap = new Map();
    for (const title of group.titles) {
      const target =
        findMatchingBlock(blocks, title) ||
        blocks.find((b) =>
          scenarioTitleMatchesDeleted(
            title,
            new Set([String(b.title || "").trim().toLowerCase()]),
            new Set([stripUnitCasePrefix(b.title)]),
          ),
        ) ||
        null;
      if (target && !matchedMap.has(`${target.start}:${target.end}`)) {
        matchedMap.set(`${target.start}:${target.end}`, target);
        deletedTitles.push(target.title || title);
      } else if (!target && title) {
        // Still purge DB/suggestion state even if title only existed in a draft or cached TestRun
        deletedTitles.push(title);
      }
    }
    if (group.sourceFile) deletedSourceFiles.push(group.sourceFile);
    const matchedBlocks = [...matchedMap.values()];
    if (matchedBlocks.length === 0) continue;

    const remainingCount = Math.max(0, blocks.length - matchedBlocks.length);
    let updatedContent = "";
    if (remainingCount === 0) {
      fs.unlinkSync(absPath);
      mirrorToEditableWorkspace(snapshot, relPath, "", { unlink: true });
      deletedFiles.push(relPath);
    } else {
      updatedContent = sliceOutMatchedBlocks(originalContent, matchedBlocks);
      assertValidTestSyntax(updatedContent, relPath);
      fs.writeFileSync(absPath, updatedContent, "utf8");
      mirrorToEditableWorkspace(snapshot, relPath, updatedContent);
      modifiedFiles.push(relPath);
    }

    deletedCount += matchedBlocks.length;
    persistWithVersion({
      snapshotId: snapshot.id,
      diskRoot,
      projectId: snapshot.projectId,
      sourceFile: group.sourceFile,
      relTestFile: relPath,
      originalContent,
      updatedContent,
      summary:
        matchedBlocks.length === 1
          ? `Deleted unit test case: ${matchedBlocks[0].title}`
          : `Deleted ${matchedBlocks.length} unit test cases from ${path.basename(relPath)}`,
      isExisting: true,
    });
  }

  deletedCount += virtualDeletedTitles.length;
  await cleanupDeletedUnitDbState({
    snapshotId: snapshot.id,
    diskRoot: resolvedDiskRoot,
    deletedTitles,
    deletedFiles,
    deletedSourceFiles,
  });

  return { deletedCount, deletedFiles, modifiedFiles };
}

/**
 * Deletes a single unit test case block (`it(...)` / `test(...)`) from a unit test file.
 */
export async function deleteUnitTestCase({ snapshot, sourceFile, testFile, testName }) {
  const { absPath, relPath, exists } = resolveSafeTestFile(snapshot.rootDir, testFile, { mustExist: false });
  let remainingCount = 0;
  if (exists) {
    const originalContent = fs.readFileSync(absPath, "utf8");
    const blocks = extractUnitTestBlocks(originalContent);
    const target =
      findMatchingBlock(blocks, testName) ||
      blocks.find((b) =>
        scenarioTitleMatchesDeleted(
          testName,
          new Set([String(b.title || "").trim().toLowerCase()]),
          new Set([stripUnitCasePrefix(b.title)]),
        ),
      ) ||
      null;
    if (!target) {
      throw new ServiceError(`Test case '${testName}' not found in ${relPath}.`, 404);
    }
    remainingCount = Math.max(0, blocks.length - 1);
  }
  const res = await bulkDeleteUnitTestCases({
    snapshot,
    items: [{ sourceFile, testFile, testName }],
  });
  return {
    testFile: relPath,
    deletedTestName: testName,
    remainingCount,
    deletedFile: res.deletedFiles.includes(relPath) || !exists,
  };
}

/**
 * Uses Gemini AI to diagnose and repair a failing unit test case (Integration-style AI Fix),
 * writes the repaired block onto disk with version backup, and returns the updated code.
 */
export async function aiFixUnitTestCase({
  snapshot,
  sourceFile,
  testFile,
  testName,
  failureMessage = "",
  currentCode = "",
  fullTestContent = "",
  isDraft = false,
  framework = "jest",
  model = null,
}) {
  const { diskRoot, absPath, relPath, exists } = resolveSafeTestFile(snapshot.rootDir, testFile, {
    mustExist: !isDraft && !fullTestContent,
  });
  const diskContent = exists ? fs.readFileSync(absPath, "utf8") : "";
  const originalContent = isDraft
    ? (fullTestContent || diskContent || currentCode || "")
    : (diskContent || fullTestContent || "");
  const blocks = extractUnitTestBlocks(originalContent);
  const target = findMatchingBlock(blocks, testName);

  const failingSnippet = currentCode || target?.code || originalContent;
  const sourceCode = readOptionalSource(diskRoot, sourceFile);
  const failureSummary = summarizeUnitFailure(failureMessage);

  const prompt = [
    `Fix the failing ${framework.toUpperCase()} unit test case in "${relPath}".`,
    `Test name: ${JSON.stringify(testName || target?.title || "unit test")}`,
    `Failure summary: ${failureSummary}`,
    failureMessage ? `Raw failure output:\n${String(failureMessage).slice(0, 2500)}` : "",
    sourceCode ? `Target source code (${sourceFile}):\n\`\`\`javascript\n${sourceCode}\n\`\`\`` : "",
    `Current full test file context:\n\`\`\`javascript\n${originalContent.slice(0, 10000)}\n\`\`\``,
    target
      ? `Failing test block to fix:\n\`\`\`javascript\n${failingSnippet}\n\`\`\``
      : "",
    "",
    "REQUIREMENTS:",
    "- Fix ONLY the root cause making this unit test fail (wrong mock return value, missing await, wrong assertion vs real source behavior, import/module mismatch, etc.).",
    "- Preserve existing module system (ESM import vs CommonJS require) and framework globals.",
    target
      ? "- Return ONLY a single valid `it(...)` or `test(...)` block keeping the test name intact (no markdown explanation outside code)."
      : "- Return the complete fixed test file content cleanly.",
  ]
    .filter(Boolean)
    .join("\n");

  const systemInstruction =
    "You are an expert JavaScript/TypeScript Unit Testing Engineer. Return ONLY valid executable test code with zero prose.";

  const aiRaw = await withGeminiChannel("unit_test", async () => {
    return await generateText(prompt, model || null, systemInstruction, {
      temperature: 0.15,
    });
  });

  const cleanFix = stripCodeFences(aiRaw);
  if (!cleanFix) {
    throw new ServiceError("AI Fix returned empty code.", 502);
  }
  assertValidTestSyntax(cleanFix, `AI fix for ${testName}`);

  let updatedContent;
  if (target && !/\b(?:import|require\s*\(|describe\s*\()\b/.test(cleanFix.slice(0, 120))) {
    updatedContent =
      originalContent.slice(0, target.start) +
      cleanFix +
      originalContent.slice(target.end);
  } else {
    updatedContent = cleanFix + "\n";
  }

  assertValidTestSyntax(updatedContent, relPath);
  const draftMode = Boolean(isDraft || !exists);
  if (!draftMode) {
    fs.writeFileSync(absPath, updatedContent, "utf8");
    mirrorToEditableWorkspace(snapshot, relPath, updatedContent);

    persistWithVersion({
      snapshotId: snapshot.id,
      diskRoot,
      projectId: snapshot.projectId,
      sourceFile,
      relTestFile: relPath,
      originalContent,
      updatedContent,
      framework,
      summary: `AI Fix for failing test: ${testName || path.basename(relPath)} (${failureSummary})`,
      isExisting: true,
    });
  }

  return {
    testFile: relPath,
    testName: testName || target?.title || "",
    fixedBlock: cleanFix,
    updatedContent,
    failureSummary,
    isDraft: draftMode,
  };
}
