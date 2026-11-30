import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ServiceError } from "../utils/serviceError.js";

/**
 * Pull Request Remediation Preview (read-only).
 *
 * Builds a proposal of test additions for the source files a Pull Request changed.
 * Nothing is written to the workspace and nothing is pushed to GitHub here: the
 * caller (UI) decides whether to apply the proposal as a separate user action.
 */

export const MAX_PROPOSED_FILES = 3;
export const MAX_SOURCE_CHARS = 60_000;
const MAX_DIFF_CELLS = 4_000_000;

const SOURCE_EXT = /\.(?:[cm]?js|[cm]?ts)$/i;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const IGNORED_SEGMENT =
  /(?:^|\/)(?:node_modules|dist|build|out|coverage|\.next|__mocks__|__fixtures__|fixtures|migrations|scripts)(?:\/|$)/i;
const CONFIG_FILE = /(?:^|\/)[^/]*\.config\.[cm]?[jt]s$|(?:^|\/)\.[^/]+rc\.[cm]?js$/i;

const normalizePath = (value) => String(value || "").replace(/\\/g, "/").replace(/^\.\//, "");

/** Counts the lines of a text; an empty string has zero lines. */
export function splitLines(text) {
  const value = String(text ?? "");
  if (!value) return [];
  const lines = value.replace(/\r\n/g, "\n").split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * Line diff (LCS) between two texts. Returns display rows plus +/- counts.
 * Rows: { type: "add"|"del"|"ctx", oldLine, newLine, text }.
 */
export function computeLineDiff(original, proposed) {
  const a = splitLines(original);
  const b = splitLines(proposed);
  const rows = [];

  if (a.length * b.length > MAX_DIFF_CELLS) {
    // Too large for the quadratic table: show it as a full replacement.
    a.forEach((text, i) => rows.push({ type: "del", oldLine: i + 1, newLine: null, text }));
    b.forEach((text, i) => rows.push({ type: "add", oldLine: null, newLine: i + 1, text }));
  } else {
    const table = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
    for (let i = a.length - 1; i >= 0; i -= 1) {
      for (let j = b.length - 1; j >= 0; j -= 1) {
        table[i][j] =
          a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) {
        rows.push({ type: "ctx", oldLine: i + 1, newLine: j + 1, text: a[i] });
        i += 1;
        j += 1;
      } else if (table[i + 1][j] >= table[i][j + 1]) {
        rows.push({ type: "del", oldLine: i + 1, newLine: null, text: a[i] });
        i += 1;
      } else {
        rows.push({ type: "add", oldLine: null, newLine: j + 1, text: b[j] });
        j += 1;
      }
    }
    for (; i < a.length; i += 1) rows.push({ type: "del", oldLine: i + 1, newLine: null, text: a[i] });
    for (; j < b.length; j += 1) rows.push({ type: "add", oldLine: null, newLine: j + 1, text: b[j] });
  }

  return {
    rows,
    additions: rows.filter((row) => row.type === "add").length,
    deletions: rows.filter((row) => row.type === "del").length,
  };
}

/** Parses a GitHub unified patch into display rows (adds hunk header rows). */
export function parseUnifiedPatch(patch) {
  const rows = [];
  if (!patch) return rows;
  let oldLine = 0;
  let newLine = 0;
  for (const raw of String(patch).replace(/\r\n/g, "\n").split("\n")) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      rows.push({ type: "hunk", oldLine: null, newLine: null, text: raw });
    } else if (raw.startsWith("+")) {
      rows.push({ type: "add", oldLine: null, newLine, text: raw.slice(1) });
      newLine += 1;
    } else if (raw.startsWith("-")) {
      rows.push({ type: "del", oldLine, newLine: null, text: raw.slice(1) });
      oldLine += 1;
    } else if (raw.startsWith("\\")) {
      continue;
    } else if (rows.length) {
      rows.push({ type: "ctx", oldLine, newLine, text: raw.startsWith(" ") ? raw.slice(1) : raw });
      oldLine += 1;
      newLine += 1;
    }
  }
  return rows;
}

/** Added line numbers (new file) taken from a unified patch. */
export function addedLineNumbers(patch) {
  return parseUnifiedPatch(patch)
    .filter((row) => row.type === "add")
    .map((row) => row.newLine);
}

/** Shapes the PR's changed files for the UI (adds parsed diff rows). */
export function shapeChangedFiles(files = []) {
  return files.map((file) => ({
    path: normalizePath(file.path),
    status: file.status || "modified",
    additions: Number(file.additions) || 0,
    deletions: Number(file.deletions) || 0,
    patch: file.patch || "",
    diff: parseUnifiedPatch(file.patch),
  }));
}

export function isTestFilePath(filePath) {
  const p = normalizePath(filePath);
  return TEST_FILE.test(p) || /(?:^|\/)(?:__tests__|tests?|e2e|cypress|playwright)\//i.test(p);
}

/** True for changed JS/TS business sources that can receive generated unit tests. */
export function isRemediationCandidate(file) {
  const p = normalizePath(file?.path);
  if (!p || file?.status === "removed") return false;
  if (!SOURCE_EXT.test(p) || /\.d\.ts$/i.test(p)) return false;
  if (isTestFilePath(p) || IGNORED_SEGMENT.test(p) || CONFIG_FILE.test(p)) return false;
  return (Number(file.additions) || 0) > 0;
}

const baseNameOf = (filePath) => path.posix.basename(filePath, path.posix.extname(filePath));

/** True when the repository tree already holds a test for the source file. */
export function hasExistingTest(sourcePath, treePaths = []) {
  const base = baseNameOf(normalizePath(sourcePath)).toLowerCase();
  return treePaths.some((candidate) => {
    const p = normalizePath(candidate);
    if (!TEST_FILE.test(p) && !/(?:^|\/)__tests__\//i.test(p)) return false;
    const testBase = path.posix.basename(p).replace(/\.(?:test|spec)\.[cm]?[jt]sx?$/i, "").replace(/\.[cm]?[jt]sx?$/i, "").toLowerCase();
    return testBase === base;
  });
}

/**
 * Picks the changed files that need a test proposal.
 * Returns { targets, withTests, overflow } where overflow files exceeded the cap.
 */
export function selectRemediationTargets(files = [], treePaths = [], max = MAX_PROPOSED_FILES) {
  const candidates = files.filter(isRemediationCandidate);
  const lacking = [];
  const withTests = [];
  for (const file of candidates) {
    (hasExistingTest(file.path, treePaths) ? withTests : lacking).push(file);
  }
  // Largest additions first so the cap keeps the most relevant change.
  lacking.sort((x, y) => (y.additions || 0) - (x.additions || 0));
  return {
    targets: lacking.slice(0, max),
    withTests,
    overflow: lacking.slice(max),
    candidateCount: candidates.length,
  };
}

/** Detects the unit-test framework from package.json text/object. */
export function detectTestFramework(packageJson) {
  let pkg = packageJson;
  if (typeof pkg === "string") {
    try {
      pkg = JSON.parse(pkg);
    } catch {
      pkg = null;
    }
  }
  const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
  const testScript = String(pkg?.scripts?.test || "");
  const has = (name) => Object.prototype.hasOwnProperty.call(deps, name);
  let framework = "unknown";
  if (/\bvitest\b/.test(testScript) || (has("vitest") && !/\bjest\b/.test(testScript))) {
    framework = "vitest";
  } else if (/\bjest\b/.test(testScript) || has("jest")) {
    framework = "jest";
  } else if (/\bmocha\b/.test(testScript) || has("mocha")) {
    framework = "mocha";
  } else if (has("jasmine")) {
    framework = "jasmine";
  } else if (has("vitest")) {
    framework = "vitest";
  }
  const generationFramework = framework === "vitest" ? "vitest" : "jest";
  return { framework, generationFramework, supported: framework === "jest" || framework === "vitest" };
}

/** Nearest package.json (same dir or any ancestor) present in the repository tree. */
export function findNearestPackageJson(sourcePath, treePaths = []) {
  const known = new Set(treePaths.map(normalizePath));
  let dir = path.posix.dirname(normalizePath(sourcePath));
  for (;;) {
    const candidate = dir === "." || dir === "" ? "package.json" : `${dir}/package.json`;
    if (known.has(candidate)) return candidate;
    if (dir === "." || dir === "" || dir === "/") return null;
    dir = path.posix.dirname(dir);
  }
}

/** Places the new test file following the repository's existing convention. */
export function resolveTestPath(sourcePath, treePaths = []) {
  const source = normalizePath(sourcePath);
  const dir = path.posix.dirname(source);
  const ext = path.posix.extname(source) || ".js";
  const base = baseNameOf(source);
  const tests = treePaths.map(normalizePath).filter((p) => TEST_FILE.test(p) || /(?:^|\/)__tests__\//i.test(p));
  if (tests.some((p) => /(?:^|\/)__tests__\//i.test(p))) {
    return path.posix.join(dir === "." ? "" : dir, "__tests__", `${base}.test${ext}`);
  }
  const rootDirTests = tests.find((p) => /^(?:tests?)\//i.test(p));
  if (rootDirTests && !tests.some((p) => path.posix.dirname(p) === dir)) {
    const root = rootDirTests.split("/")[0];
    return path.posix.join(root, `${base}.test${ext}`);
  }
  return path.posix.join(dir === "." ? "" : dir, `${base}.test${ext}`);
}

/** Final proposal row: counts always come from the real original-vs-proposed diff. */
export function buildProposal({ path: filePath, sourcePath, framework, original = "", proposed = "", explanation = "" }) {
  const diff = computeLineDiff(original, proposed);
  return {
    path: normalizePath(filePath),
    sourcePath: normalizePath(sourcePath),
    framework,
    isNew: !String(original || "").length,
    original: original || "",
    proposed: proposed || "",
    additions: diff.additions,
    deletions: diff.deletions,
    diff: diff.rows,
    explanation,
  };
}

/**
 * Default generator: reuses the unit-test engine (prompt, parsing, sanitizing,
 * quota-aware Gemini call) on an isolated temp workspace holding only the PR file.
 */
export async function generateTestWithUnitEngine({
  userId,
  framework,
  sourcePath,
  sourceCode,
  testPath,
  packageJson,
  uncoveredLines,
}) {
  const [{ generateAiUnitTestSuite }, quota] = await Promise.all([
    import("./unitTestGenerator.service.js"),
    import("./aiQuota.service.js"),
  ]);
  const tmpRoot = path.join(process.cwd(), ".covai-temp", `pr-remediation-${randomUUID()}`);
  const reservation = await quota.reserveAiQuota({
    userId,
    requestKey: `pr-remediation:${randomUUID()}`,
  });
  try {
    fs.mkdirSync(path.join(tmpRoot, path.posix.dirname(sourcePath)), { recursive: true });
    fs.writeFileSync(
      path.join(tmpRoot, "package.json"),
      packageJson || JSON.stringify({ name: "pr-remediation", private: true }),
    );
    fs.writeFileSync(path.join(tmpRoot, sourcePath), sourceCode);
    const result = await generateAiUnitTestSuite({
      userId,
      framework,
      snapshot: { rootDir: tmpRoot },
      sourceFileToInspect: sourcePath,
      sourceCode,
      coverageDetails: {
        uncoveredLines,
        failedLines: [],
        functions: [],
        summary: { linesPct: 0, branchesPct: 0, functionsPct: 0, statementsPct: 0 },
      },
      isTest: false,
      filePath: sourcePath,
      targetTestFile: testPath,
      skipVerification: true,
    });
    await quota.consumeAiQuota(reservation.id).catch((err) => {
      console.warn("[prRemediation] Could not mark AI quota consumed:", err?.message);
    });
    const code = result?.fullUpdatedContent || result?.testCode || result?.suggestedTestCode || "";
    if (!code.trim()) throw new ServiceError("AI returned an empty test file", 502, "EMPTY_PROPOSAL");
    return { code, explanation: result?.explanation || "" };
  } catch (err) {
    await quota.releaseAiQuota(reservation.id).catch((releaseErr) => {
      console.warn("[prRemediation] Could not release AI quota:", releaseErr?.message);
    });
    throw err;
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

/**
 * Builds the remediation preview for one Pull Request.
 * `deps` lets tests replace GitHub and AI access.
 */
export async function buildPullRequestRemediationPreview({ userId, repoUrl, number }, deps) {
  const { github, generate = generateTestWithUnitEngine, maxFiles = MAX_PROPOSED_FILES } = deps;
  const warnings = [];

  const pr = await github.getPullRequest(userId, repoUrl, number);
  const files = await github.listPullRequestFiles(userId, repoUrl, number);
  const changedFiles = shapeChangedFiles(files);
  if (pr.changedFiles && pr.changedFiles > files.length) {
    warnings.push(`GitHub returned ${files.length} of ${pr.changedFiles} changed files; only those were analysed.`);
  }

  const emptyResult = (extra = {}) => ({
    pr,
    changedFiles,
    proposals: [],
    maxFiles,
    framework: null,
    warnings,
    ...extra,
  });

  if (!pr.headSha) {
    warnings.push("Pull Request head commit is unavailable, so no tests were proposed.");
    return emptyResult();
  }

  let tree = { paths: [], truncated: false };
  try {
    tree = await github.listTreePaths(userId, repoUrl, pr.headSha);
  } catch (err) {
    console.warn("[prRemediation] Could not read repository tree:", err?.message);
    warnings.push("Repository tree could not be read; existing tests were not checked.");
  }
  if (tree.truncated) warnings.push("Repository tree is truncated; existing-test detection may be incomplete.");

  const { targets, withTests, overflow, candidateCount } = selectRemediationTargets(files, tree.paths, maxFiles);
  if (candidateCount === 0) {
    warnings.push("No changed JavaScript/TypeScript source files need tests in this Pull Request.");
  } else if (!targets.length) {
    warnings.push("Every changed source file already has a test file, so nothing was proposed.");
  }
  if (withTests.length && targets.length) {
    warnings.push(`${withTests.length} changed file(s) already have tests and were skipped.`);
  }
  if (overflow.length) {
    warnings.push(
      `Limited to ${maxFiles} files per preview; ${overflow.length} more file(s) skipped: ${overflow
        .map((file) => file.path)
        .join(", ")}.`,
    );
  }
  if (!targets.length) return emptyResult();

  // Each file uses the nearest package.json above it (monorepo layouts such as client/ and server/).
  const packageCache = new Map();
  const loadPackageJson = async (manifestPath) => {
    if (!manifestPath) return null;
    if (!packageCache.has(manifestPath)) {
      packageCache.set(
        manifestPath,
        github.getFileContent(userId, repoUrl, manifestPath, pr.headSha).catch((err) => {
          console.warn("[prRemediation] Could not read", manifestPath, err?.message);
          return null;
        }),
      );
    }
    return packageCache.get(manifestPath);
  };

  const settled = await Promise.allSettled(
    targets.map(async (file) => {
      const source = await github.getFileContent(userId, repoUrl, file.path, pr.headSha);
      if (source == null) throw new ServiceError("File is not available on the PR head", 404);
      if (source.length > MAX_SOURCE_CHARS) throw new ServiceError("File is too large for AI test generation", 413);
      const manifestPath = findNearestPackageJson(file.path, tree.paths);
      const packageJson = await loadPackageJson(manifestPath);
      const detected = detectTestFramework(packageJson);
      const testPath = resolveTestPath(file.path, tree.paths);
      const out = await generate({
        userId,
        framework: detected.generationFramework,
        sourcePath: file.path,
        sourceCode: source,
        testPath,
        packageJson,
        uncoveredLines: addedLineNumbers(file.patch),
      });
      const proposal = buildProposal({
        path: testPath,
        sourcePath: file.path,
        framework: detected.generationFramework,
        original: "",
        proposed: out.code,
        explanation: out.explanation,
      });
      return { proposal, detected, manifestPath };
    }),
  );

  const proposals = [];
  const detections = [];
  settled.forEach((entry, index) => {
    if (entry.status === "fulfilled") {
      proposals.push(entry.value.proposal);
      detections.push({ path: entry.value.proposal.path, manifestPath: entry.value.manifestPath, ...entry.value.detected });
    } else {
      console.warn(`[prRemediation] Generation failed for ${targets[index].path}:`, entry.reason?.message);
      warnings.push(`Could not generate tests for ${targets[index].path}: ${entry.reason?.message || "unknown error"}`);
    }
  });

  const unknown = detections.filter((d) => d.framework === "unknown");
  if (unknown.length) {
    warnings.push("No test framework detected in package.json for some files; proposed tests use Jest.");
  }
  for (const d of detections.filter((x) => x.framework !== "unknown" && !x.supported)) {
    warnings.push(`Detected ${d.framework} for ${d.path}, which is not supported for generation; proposed tests use Jest.`);
  }

  return emptyResult({ proposals, framework: detections[0] || null, detections });
}
