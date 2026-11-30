import { useEffect } from "react";
import { useRunningProcess } from "../contexts/RunningProcessContext.jsx";

// Job log format written by the server for UNIT_TEST_SUGGEST: "[2/5] Generated src/a.js"
const SUGGEST_LOG_RE = /^\[(\d+)\/(\d+)\]\s+(?:Generated|Skipped)\s+(.+)$/;

export function parseSuggestLog(message) {
  if (typeof message !== "string") return null;
  const m = message.trim().match(SUGGEST_LOG_RE);
  if (!m) return null;
  return {
    completedFiles: parseInt(m[1], 10),
    totalFiles: parseInt(m[2], 10),
    currentFile: m[3].trim(),
  };
}

function analysisStepForProgress(progress) {
  if (progress <= 20) return "Preparing dependencies & isolated mock environment...";
  if (progress <= 45) return "Running Jest unit test suites & generating coverage...";
  if (progress <= 65) return "Running Vitest unit test suites & generating coverage...";
  if (progress <= 85) return "Merging multi-framework coverage & analyzing AST functions...";
  if (progress < 100) return "Saving analysis results & syncing data...";
  return "Analysis completed!";
}

/**
 * Mirrors a workspace-owned background job into the global process store so the
 * floating GlobalProcessIndicator shows it on every screen of the project.
 * Completion / failure is resolved by the store's own job pollers, which keep
 * running after the workspace unmounts.
 *
 * jobKind: "RUN" (coverage analysis) | "GENERATE" (inline tests) | "APPLY" (bulk apply)
 */
export function useGlobalJobIndicator({
  projectId,
  snapshotId,
  type = "unit",
  jobId,
  jobKind,
  progress = 0,
  statusLabel = "",
  totalCount = 0,
}) {
  const {
    startAnalysis,
    updateAnalysisProgress,
    startSuggestion,
    updateSuggestionProgress,
    startBulkApply,
    updateBulkApplyStep,
  } = useRunningProcess();

  useEffect(() => {
    if (!jobId || !jobKind || !snapshotId) return;
    if (jobKind === "RUN") {
      startAnalysis({ snapshotId, projectId, type, jobId, progress: Math.max(10, progress) });
    } else if (jobKind === "GENERATE") {
      startSuggestion({
        snapshotId,
        projectId,
        type,
        jobId,
        totalFiles: totalCount,
        initialMessage: "Queued test generation...",
      });
    } else if (jobKind === "APPLY") {
      startBulkApply({
        snapshotId,
        projectId,
        type,
        jobId,
        totalCount: totalCount,
        totalFiles: totalCount,
        totalSugs: totalCount,
        progressPct: Math.max(4, progress),
        step: "Writing test files & verifying...",
      });
    }
    // Only (re)register when a different job starts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobId, jobKind, snapshotId, projectId, type]);

  useEffect(() => {
    if (!jobId || !jobKind) return;
    if (jobKind === "RUN") {
      // Same progress-to-step wording the store poller uses, so the two never fight.
      updateAnalysisProgress(
        progress > 0 ? Math.max(10, progress) : undefined,
        type === "unit" && progress > 0 ? analysisStepForProgress(progress) : undefined,
      );
    } else if (jobKind === "GENERATE") {
      const parsed = parseSuggestLog(statusLabel);
      if (parsed) {
        updateSuggestionProgress({
          completedFiles: parsed.completedFiles,
          totalFiles: parsed.totalFiles,
          currentFile: parsed.currentFile,
        });
      }
    } else if (jobKind === "APPLY") {
      updateBulkApplyStep({
        progressPct: Math.max(4, progress),
        ...(statusLabel ? { step: statusLabel } : {}),
      });
    }
  }, [
    jobId,
    jobKind,
    progress,
    statusLabel,
    type,
    updateAnalysisProgress,
    updateSuggestionProgress,
    updateBulkApplyStep,
  ]);
}
