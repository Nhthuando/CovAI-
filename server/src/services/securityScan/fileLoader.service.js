import fs from "node:fs";
import path from "node:path";
import { resolveSnapshotRootDir } from "../../utils/snapshotWorkspace.js";

export const MAX_SCAN_FILES = 400;
export const MAX_FILE_BYTES = 512 * 1024;

export const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "coverage",
  ".covai-temp",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  "__pycache__",
  ".venv",
  "venv",
  "vendor",
  "target",
]);

export const SCANNABLE_EXTENSIONS = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".jsx",
  ".tsx",
  ".py",
  ".java",
  ".go",
  ".rb",
  ".php",
  ".cs",
  ".sql",
  ".sh",
  ".yml",
  ".yaml",
]);

const SKIPPED_FILENAMES = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  ".env.example",
  ".env.sample",
  ".env.template",
]);

const TEST_OR_FIXTURE_PATH_RE =
  /(?:^|\/)(?:__tests__|__mocks__|fixtures?|tests?|spec|e2e)(?:\/|$)|\.(?:test|spec|stories)\.[a-z0-9]+$/i;

const LOCALIZATION_PATH_RE =
  /(?:^|\/)(?:i18n|locales?|translations?|lang|messages)(?:\/|$)/i;

const HIGH_RISK_AI_PATH_RE =
  /(?:auth|security|login|session|token|jwt|oauth|middleware|policy|permission|rbac|guard|admin|webhook|payment|controller|route|api|db|prisma|query|sql|upload|file|proxy|fetch|exec)/i;

const HIGH_PRIORITY_SCAN_PATH_RE =
  /(?:^|\/)(?:server|backend|api|apps\/api|src\/(?:routes|controllers|services|middlewares|auth|db|config))\/|(?:package\.json|^Dockerfile|\.env)/i;

const ENV_FILE_RE = /^\.env(?:\.(?!example$|sample$|template$)[a-z0-9_.-]+)?$/i;
const DOCKERFILE_RE = /^Dockerfile(?:\.[a-z0-9_.-]+)?$/i;

export const toPosixRelative = (baseDir, targetPath) =>
  path.relative(baseDir, targetPath).replace(/\\/g, "/");

export const isWithinRoot = (baseReal, candidateReal) => {
  const rel = path.relative(baseReal, candidateReal);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

export const isTestOrFixturePath = (relPath) =>
  TEST_OR_FIXTURE_PATH_RE.test(String(relPath || "").replace(/\\/g, "/"));

export const isLocalizationPath = (relPath) =>
  LOCALIZATION_PATH_RE.test(String(relPath || "").replace(/\\/g, "/"));

const isLikelyMinifiedOrBinary = (fileName, content) => {
  if (!content) return false;
  if (fileName.endsWith(".min.js") || fileName.endsWith(".bundle.js")) {
    return true;
  }
  if (content.includes("\u0000")) {
    return true;
  }
  const lines = content.split(/\r?\n/);
  if (lines.length <= 3 && content.length > 4000) {
    return true;
  }
  const avgLineLen = content.length / Math.max(lines.length, 1);
  return avgLineLen > 600;
};

const isSupportedScanFile = (fileName) => {
  if (SKIPPED_FILENAMES.has(fileName)) return false;
  if (fileName === "package.json") return true;
  if (DOCKERFILE_RE.test(fileName)) return true;
  if (ENV_FILE_RE.test(fileName)) return true;
  const ext = path.extname(fileName).toLowerCase();
  return SCANNABLE_EXTENSIONS.has(ext);
};

/**
 * Walks a snapshot directory and returns priority-selected files along with
 * truncation metrics for Security Posture visibility on large monorepos.
 */
export const loadSourceFilesWithStats = (rawRootDir, options = {}) => {
  const maxFiles =
    Number.isInteger(options.maxFiles) && options.maxFiles > 0
      ? options.maxFiles
      : MAX_SCAN_FILES;
  const maxBytes =
    Number.isInteger(options.maxBytes) && options.maxBytes > 0
      ? options.maxBytes
      : MAX_FILE_BYTES;

  const resolvedRoot = resolveSnapshotRootDir(rawRootDir) || rawRootDir;
  if (!resolvedRoot || !fs.existsSync(resolvedRoot)) {
    return { files: [], totalEligibleFiles: 0, truncated: false };
  }

  let baseReal;
  try {
    baseReal = fs.realpathSync(resolvedRoot);
  } catch {
    baseReal = path.resolve(resolvedRoot);
  }

  const highPriorityFiles = [];
  const standardFiles = [];
  const lowPriorityFiles = [];
  let totalEligibleFiles = 0;

  const walkSync = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;

      const fullPath = path.join(dir, entry.name);
      let candidateReal;
      try {
        candidateReal = fs.realpathSync(fullPath);
      } catch {
        continue;
      }
      if (!isWithinRoot(baseReal, candidateReal)) continue;

      let stat;
      try {
        stat = fs.statSync(candidateReal);
      } catch {
        continue;
      }

      if (stat.isDirectory()) {
        walkSync(candidateReal);
        continue;
      }

      if (!stat.isFile()) continue;
      if (!isSupportedScanFile(entry.name)) continue;
      if (stat.size > maxBytes) continue;

      try {
        const content = fs.readFileSync(candidateReal, "utf-8");
        if (isLikelyMinifiedOrBinary(entry.name, content)) continue;
        const relPath = toPosixRelative(baseReal, candidateReal);
        totalEligibleFiles += 1;
        const item = { path: relPath, content };
        if (isTestOrFixturePath(relPath) || isLocalizationPath(relPath)) {
          lowPriorityFiles.push(item);
        } else if (HIGH_PRIORITY_SCAN_PATH_RE.test(relPath) || HIGH_RISK_AI_PATH_RE.test(relPath)) {
          highPriorityFiles.push(item);
        } else {
          standardFiles.push(item);
        }
      } catch {
        // Skip unreadable files
      }
    }
  };

  walkSync(baseReal);

  const combined = [];
  for (const bucket of [highPriorityFiles, standardFiles, lowPriorityFiles]) {
    for (const item of bucket) {
      if (combined.length >= maxFiles) break;
      combined.push(item);
    }
    if (combined.length >= maxFiles) break;
  }

  return {
    files: combined.sort((a, b) => a.path.localeCompare(b.path)),
    totalEligibleFiles,
    truncated: totalEligibleFiles > combined.length,
  };
};

/**
 * Loads scannable source files from a snapshot directory safely.
 * Returns objects with strictly `{ path, content }` (POSIX relative paths)
 * for downstream scanner and contract compatibility.
 */
export const loadSourceFilesForSecurityScan = (rawRootDir, options = {}) =>
  loadSourceFilesWithStats(rawRootDir, options).files;

/**
 * Ranks source files by security-review relevance for AI analysis budget allocation.
 */
export const rankFilesForAiReview = (sourceFiles = [], limit = 12) => {
  if (!Array.isArray(sourceFiles) || sourceFiles.length === 0) return [];

  const scored = [];
  for (const fileObj of sourceFiles) {
    if (!fileObj || typeof fileObj.content !== "string" || !fileObj.content.trim()) {
      continue;
    }
    const relPath = String(fileObj.path || "").replace(/\\/g, "/").replace(/^\/+/, "");
    const baseName = path.posix.basename(relPath);
    if (baseName === "package.json" || relPath.endsWith(".json") || relPath.endsWith(".md")) {
      continue;
    }
    if (isTestOrFixturePath(relPath)) {
      continue;
    }

    let score = 1;
    if (HIGH_RISK_AI_PATH_RE.test(relPath)) score += 10;
    if (/server\/|backend\/|api\//i.test(relPath)) score += 4;
    if (/\.(?:js|ts|mjs|cjs|py|go|java|php|rb)$/.test(relPath)) score += 2;
    if (/(?:req\.|res\.|jwt|exec|query|fetch|axios|cookie|cors)/i.test(fileObj.content)) {
      score += 5;
    }
    scored.push({ fileObj, relPath, score });
  }

  scored.sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath));
  return scored.slice(0, limit).map((item) => item.fileObj);
};
