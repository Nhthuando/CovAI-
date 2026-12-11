import fs from "fs";
import path from "path";
import prisma from "../config/prisma.js";
import { resolveSnapshotRootDir } from "../utils/snapshotWorkspace.js";
import { getJobById, addJobLog } from "./job.service.js";
import { updateJobStatus } from "./jobUpdate.service.js";
import { scanLocalVulnerabilities, scanAiVulnerabilities } from "./securityScanner.service.js";
import { operationSnapshot, stagePreparedPublication } from "./projectOperationWorkspace.service.js";

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "coverage",
  ".covai-temp",
  ".next",
  ".nuxt",
  "__pycache__",
]);

const SCANNABLE_EXTENSIONS = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".jsx",
  ".tsx",
  ".py",
  ".java",
  ".go",
]);

const MAX_SCAN_FILES = 200;
const MAX_FILE_BYTES = 512 * 1024;

const toPosixRelative = (baseDir, targetPath) =>
  path.relative(baseDir, targetPath).replace(/\\/g, "/");

const isWithinRoot = (baseReal, candidateReal) => {
  const rel = path.relative(baseReal, candidateReal);
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

// Read scannable source files and package manifests from a snapshot directory.
export const loadSourceFilesForSecurityScan = (rawRootDir) => {
  const resolvedRoot = resolveSnapshotRootDir(rawRootDir) || rawRootDir;
  if (!resolvedRoot || !fs.existsSync(resolvedRoot)) return [];

  let baseReal;
  try {
    baseReal = fs.realpathSync(resolvedRoot);
  } catch {
    baseReal = path.resolve(resolvedRoot);
  }

  const results = [];
  const walkSync = (dir) => {
    if (results.length >= MAX_SCAN_FILES) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (results.length >= MAX_SCAN_FILES) break;
      if (IGNORED_DIRS.has(entry.name)) continue;

      const fullPath = path.join(dir, entry.name);
      let candidateReal;
      try {
        candidateReal = fs.realpathSync(fullPath);
      } catch {
        continue;
      }
      if (!isWithinRoot(baseReal, candidateReal)) continue;

      if (entry.isDirectory()) {
        walkSync(candidateReal);
        continue;
      }

      if (!entry.isFile()) continue;

      const ext = path.extname(entry.name).toLowerCase();
      const isManifest = entry.name === "package.json";
      if (!isManifest && !SCANNABLE_EXTENSIONS.has(ext)) continue;

      try {
        const stat = fs.statSync(candidateReal);
        if (stat.size > MAX_FILE_BYTES) continue;
        const content = fs.readFileSync(candidateReal, "utf-8");
        results.push({
          path: toPosixRelative(baseReal, candidateReal),
          content,
        });
      } catch {
        // Skip unreadable files
      }
    }
  };

  walkSync(baseReal);
  return results;
};

const parseJobPayload = (payloadJson) => {
  if (!payloadJson || typeof payloadJson !== "string") return {};
  try {
    return JSON.parse(payloadJson) || {};
  } catch {
    return {};
  }
};

const deduplicateFindings = (findings) => {
  const seen = new Set();
  const output = [];
  for (const finding of findings) {
    const key = `${finding.type || "UNKNOWN"}::${finding.file || "unknown"}::${finding.line ?? "null"}::${finding.description || ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    output.push(finding);
  }
  return output;
};

export const processSecurityAnalysisJob = async (jobId) => {
  try {
    await updateJobStatus({ jobId, status: "RUNNING", progress: 10 });
    const job = await getJobById(jobId);
    const payload = parseJobPayload(job?.payloadJson);
    const includeAi = payload.includeAi !== false;

    await addJobLog(jobId, "INFO", "Loading source code from Snapshot...");
    const snapshot = operationSnapshot(
      await prisma.projectSnapshot.findUnique({
        where: { id: job.snapshotId },
        select: { id: true, rootDir: true },
      }),
    );
    const sourceFiles = loadSourceFilesForSecurityScan(snapshot?.rootDir);

    await addJobLog(
      jobId,
      "INFO",
      `Loaded ${sourceFiles.length} file(s) for security scanning (limit ${MAX_SCAN_FILES}).`,
    );
    await updateJobStatus({ jobId, progress: 30 });

    // 1. Local static rule scan
    await addJobLog(jobId, "INFO", "Scanning Secrets and Dangerous APIs (Static Rules)...");
    const localFindings = scanLocalVulnerabilities(sourceFiles);
    await addJobLog(
      jobId,
      "INFO",
      `Static scan completed with ${localFindings.length} finding(s).`,
    );

    await updateJobStatus({ jobId, progress: 50 });

    // 2. Optional AI security scan
    let aiFindings = [];
    if (includeAi) {
      await addJobLog(jobId, "INFO", "Analyzing logic vulnerabilities with AI...");
      aiFindings = await scanAiVulnerabilities(sourceFiles, {
        userId: job.userId || null,
      });
      await addJobLog(
        jobId,
        "INFO",
        `AI security review completed with ${aiFindings.length} finding(s).`,
      );
    } else {
      await addJobLog(jobId, "INFO", "AI security review skipped (static-only mode).");
    }

    await updateJobStatus({ jobId, progress: 80 });

    // 3. Merge, deduplicate & atomically publish inside operation guard
    const allFindings = deduplicateFindings([...localFindings, ...aiFindings]);

    await stagePreparedPublication(async (tx) => {
      await tx.vulnerability.deleteMany({ where: { snapshotId: job.snapshotId } });
      if (allFindings.length > 0) {
        await tx.vulnerability.createMany({
          data: allFindings.map((f) => ({
            snapshotId: job.snapshotId,
            type: f.type || "UNKNOWN",
            severity: f.severity || "MEDIUM",
            file: f.file || "unknown",
            line: f.line || null,
            description: f.description || "",
          })),
        });
      }
    });

    if (allFindings.length > 0) {
      await addJobLog(jobId, "INFO", `Saved ${allFindings.length} security findings.`);
    } else {
      await addJobLog(jobId, "INFO", "No security vulnerabilities detected.");
    }

    await updateJobStatus({ jobId, status: "SUCCESS", progress: 100 });
  } catch (error) {
    console.error(`[SecurityScanJob ${jobId}] Failed:`, error);
    await addJobLog(jobId, "ERROR", `Scan process failed: ${error.message}`).catch(() => {});
    await updateJobStatus({
      jobId,
      status: "FAILED",
      errorMessage: error.message,
    }).catch(() => {});
    if (error?.statusCode === 404) {
      throw error;
    }
  }
};
