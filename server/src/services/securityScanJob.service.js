import prisma from "../config/prisma.js";
import { getJobById, addJobLog } from "./job.service.js";
import { updateJobStatus } from "./jobUpdate.service.js";
import * as jobCancellation from "./jobCancellation.service.js";
import { scanLocalVulnerabilities, scanAiVulnerabilities } from "./securityScanner.service.js";
import { operationSnapshot, stagePreparedPublication } from "./projectOperationWorkspace.service.js";
import {
  MAX_SCAN_FILES,
  loadSourceFilesForSecurityScan,
  loadSourceFilesWithStats,
} from "./securityScan/fileLoader.service.js";
import {
  buildFindingFingerprint,
  computeSecurityScore,
} from "./securityScan/scoring.service.js";

export { loadSourceFilesForSecurityScan };

const parseJobPayload = (payloadJson) => {
  if (!payloadJson) return {};
  if (typeof payloadJson === "object") return payloadJson;
  if (typeof payloadJson !== "string") return {};
  try {
    let parsed = JSON.parse(payloadJson);
    if (typeof parsed === "string") {
      parsed = JSON.parse(parsed);
    }
    return parsed && typeof parsed === "object" ? parsed : {};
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
    const {
      files: sourceFiles,
      totalEligibleFiles,
      truncated: filesTruncated,
    } = loadSourceFilesWithStats(snapshot?.rootDir);

    await addJobLog(
      jobId,
      "INFO",
      filesTruncated
        ? `Loaded ${sourceFiles.length} of ${totalEligibleFiles} eligible file(s) (priority-capped at ${MAX_SCAN_FILES}).`
        : `Loaded ${sourceFiles.length} file(s) for security scanning (limit ${MAX_SCAN_FILES}).`,
    );
    await updateJobStatus({ jobId, progress: 30 });

    if (jobCancellation.isJobCanceled?.(jobId)) {
      await addJobLog(jobId, "WARN", "Security scan canceled before static analysis.");
      return;
    }

    // 1. Local static rule scan (1-arg call preserved for staticAnalysisPublication contract)
    await addJobLog(jobId, "INFO", "Scanning Secrets and Dangerous APIs (Static Rules)...");
    const localFindings = scanLocalVulnerabilities(sourceFiles);
    await addJobLog(
      jobId,
      "INFO",
      `Static scan completed with ${localFindings.length} finding(s).`,
    );

    await updateJobStatus({ jobId, progress: 50 });

    if (jobCancellation.isJobCanceled?.(jobId)) {
      await addJobLog(jobId, "WARN", "Security scan canceled before AI review.");
      return;
    }

    // 2. Optional AI security scan
    let aiFindings = [];
    let aiMeta = {
      status: includeAi ? "COMPLETED" : "SKIPPED",
      error: null,
      filesReviewed: 0,
      detailedFindings: [],
    };

    if (includeAi) {
      await addJobLog(jobId, "INFO", "Analyzing logic vulnerabilities with AI...");
      const aiResult = await scanAiVulnerabilities(sourceFiles, {
        userId: job.userId || null,
        onResultMeta: (meta) => {
          if (meta && typeof meta === "object") {
            aiMeta = { ...aiMeta, ...meta };
          }
        },
      });
      aiFindings = Array.isArray(aiResult) ? aiResult : [];
      if (aiMeta.status === "QUOTA_EXCEEDED" || aiMeta.status === "FAILED") {
        await addJobLog(
          jobId,
          "WARN",
          `AI security review ${aiMeta.status.toLowerCase()}: ${aiMeta.error || "unavailable"}. Continuing with static findings.`,
        );
      } else {
        await addJobLog(
          jobId,
          "INFO",
          `AI security review completed with ${aiFindings.length} finding(s).`,
        );
      }
    } else {
      await addJobLog(jobId, "INFO", "AI security review skipped (static-only mode).");
    }

    await updateJobStatus({ jobId, progress: 80 });

    if (jobCancellation.isJobCanceled?.(jobId)) {
      await addJobLog(jobId, "WARN", "Security scan canceled prior to publishing results.");
      return;
    }

    // 3. Merge, enrich metadata & atomically publish inside operation guard
    const allFindings = deduplicateFindings([...localFindings, ...aiFindings]);
    const findingMeta = {};

    for (const f of aiFindings) {
      const fp = buildFindingFingerprint(f);
      findingMeta[fp] = { source: "AI" };
    }
    for (const detailed of aiMeta.detailedFindings || []) {
      const fp = buildFindingFingerprint(detailed);
      findingMeta[fp] = {
        ...(findingMeta[fp] || {}),
        source: "AI",
        ...(detailed.cwe ? { cwe: detailed.cwe } : {}),
        ...(detailed.owasp ? { owasp: detailed.owasp } : {}),
        ...(detailed.remediation ? { remediation: detailed.remediation } : {}),
      };
    }

    const metrics = computeSecurityScore(allFindings);
    const resultJson = JSON.stringify({
      filesScanned: sourceFiles.length,
      totalEligibleFiles,
      filesTruncated,
      localCount: localFindings.length,
      aiCount: aiFindings.length,
      totalFindings: allFindings.length,
      score: metrics.score,
      grade: metrics.grade,
      bySeverity: metrics.bySeverity,
      aiReview: {
        enabled: includeAi,
        status: aiMeta.status,
        error: aiMeta.error || null,
        filesReviewed: aiMeta.filesReviewed || 0,
      },
      findingMeta,
    });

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

    await updateJobStatus({ jobId, status: "SUCCESS", progress: 100, resultJson });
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
