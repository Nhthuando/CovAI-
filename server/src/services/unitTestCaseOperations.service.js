import fs from "node:fs";
import path from "node:path";
import prisma from "../config/prisma.js";
import { ServiceError } from "../utils/serviceError.js";
import { inside, normalizeDiskPath } from "../utils/snapshotWorkspace.js";
import { resolveProjectRoot } from "../utils/projectRootResolver.js";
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

async function cleanupDeletedUnitDbState({ snapshotId, deletedTitles = [], deletedFiles = [] }) {
  if (!snapshotId || (deletedTitles.length === 0 && deletedFiles.length === 0)) return;
  const uniqueTitles = [...new Set(deletedTitles.map((t) => String(t || "").trim()).filter(Boolean))];
  const lowerTitleSet = new Set(uniqueTitles.map((t) => t.toLowerCase()));
  const lowerFileSet = new Set(
    deletedFiles.map((f) => String(f || "").replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase()).filter(Boolean),
  );

  try {
    if (uniqueTitles.length > 0 && typeof prisma?.testScenario?.findMany === "function") {
      const latestUnitRun = await prisma.testRun
        .findFirst({
          where: { snapshotId, type: { in: ["JEST", "VITEST"] } },
          orderBy: { createdAt: "desc" },
          select: { id: true, totalTests: true, passedTests: true, failedTests: true },
        })
        .catch(() => null);
      if (latestUnitRun) {
        const matchingRows = await prisma.testScenario
          .findMany({
            where: { testRunId: latestUnitRun.id, title: { in: uniqueTitles } },
            select: { id: true, status: true },
          })
          .catch(() => []);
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
              where: { id: latestUnitRun.id },
              data: {
                totalTests: Math.max(0, (latestUnitRun.totalTests || 0) - matchingRows.length),
                passedTests: Math.max(0, (latestUnitRun.passedTests || 0) - removedPassed),
                failedTests: Math.max(0, (latestUnitRun.failedTests || 0) - removedFailed),
              },
              select: { id: true },
            })
            .catch(() => {});
        }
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
  for (const item of items) {
    const testFile = String(item?.testFile || "").trim();
    const testName = String(item?.testName || item?.title || "").trim();
    if (!testFile || !testName) continue;
    const key = testFile.replace(/\\/g, "/").replace(/^\/+/, "");
    const group = byFile.get(key) || {
      testFile: key,
      sourceFile: item?.sourceFile || "",
      titles: [],
    };
    if (!group.titles.includes(testName)) group.titles.push(testName);
    byFile.set(key, group);
  }

  let deletedCount = 0;
  const deletedFiles = [];
  const modifiedFiles = [];
  const deletedTitles = [];

  for (const group of byFile.values()) {
    const { diskRoot, absPath, relPath, exists } = resolveSafeTestFile(
      snapshot.rootDir,
      group.testFile,
      { mustExist: false },
    );
    if (!exists) continue;
    const originalContent = fs.readFileSync(absPath, "utf8");
    const blocks = extractUnitTestBlocks(originalContent);
    const matchedMap = new Map();
    for (const title of group.titles) {
      const target = findMatchingBlock(blocks, title);
      if (target && !matchedMap.has(`${target.start}:${target.end}`)) {
        matchedMap.set(`${target.start}:${target.end}`, target);
        deletedTitles.push(target.title || title);
      }
    }
    const matchedBlocks = [...matchedMap.values()];
    if (matchedBlocks.length === 0) continue;

    const remainingCount = Math.max(0, blocks.length - matchedBlocks.length);
    let updatedContent = "";
    if (remainingCount === 0) {
      fs.unlinkSync(absPath);
      deletedFiles.push(relPath);
    } else {
      updatedContent = sliceOutMatchedBlocks(originalContent, matchedBlocks);
      assertValidTestSyntax(updatedContent, relPath);
      fs.writeFileSync(absPath, updatedContent, "utf8");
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

  await cleanupDeletedUnitDbState({
    snapshotId: snapshot.id,
    deletedTitles,
    deletedFiles,
  });

  return { deletedCount, deletedFiles, modifiedFiles };
}

/**
 * Deletes a single unit test case block (`it(...)` / `test(...)`) from a unit test file.
 */
export async function deleteUnitTestCase({ snapshot, sourceFile, testFile, testName }) {
  const { absPath, relPath } = resolveSafeTestFile(snapshot.rootDir, testFile, { mustExist: true });
  const originalContent = fs.readFileSync(absPath, "utf8");
  const blocks = extractUnitTestBlocks(originalContent);
  const target = findMatchingBlock(blocks, testName);
  if (!target) {
    throw new ServiceError(`Test case '${testName}' not found in ${relPath}.`, 404);
  }
  const res = await bulkDeleteUnitTestCases({
    snapshot,
    items: [{ sourceFile, testFile, testName }],
  });
  return {
    testFile: relPath,
    deletedTestName: testName,
    remainingCount: Math.max(0, blocks.length - 1),
    deletedFile: res.deletedFiles.includes(relPath),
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
