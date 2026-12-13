import React, { useMemo, useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Code2,
  FileCode2,
  Info,
} from "lucide-react";
import { TEST_UI } from "./testingUiTokens.js";

const CATEGORY_LABELS = {
  ERROR_FALLBACK: "Error / Catch Handler",
  UPSTREAM_ERROR_GUARD: "API Failure Guard",
  SECURITY_GUARD: "Security / Boundary Guard",
  METHOD_GUARD: "HTTP Method Guard",
  AUTH_GUARD: "Auth / Permission Guard",
  NOT_FOUND_GUARD: "Not-Found Guard",
  VALIDATION_GUARD: "Validation Guard",
  FALLBACK_DEFAULT: "Fallback Default",
  RUNTIME_ENV_GUARD: "Runtime / Startup Guard",
  UI_INTERACTION: "Untriggered UI Callback",
  UNINVOKED_FUNCTION: "Uninvoked Function",
  CONDITIONAL_BRANCH: "Conditional Branch",
  UNEXECUTED_PATH: "Unexecuted Path",
};

/**
 * Formats inline markdown backticks (`expr`) inside plain-English reason strings
 * into crisp monospace code chips without unsafe HTML injection.
 */
function renderFormattedReason(text) {
  const str = String(text || "");
  if (!str.includes("`")) return str;
  const parts = str.split(/(`[^`]+`)/g);
  return parts.map((part, idx) => {
    if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
      return (
        <code
          key={idx}
          className="px-1 py-0.2 rounded bg-[var(--color-surface-secondary)] border border-[var(--color-border)] font-mono text-[11px] text-[var(--color-text)]"
        >
          {part.slice(1, -1)}
        </code>
      );
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}

function normalizeFallbackFiles(fallbackFiles = []) {
  if (!Array.isArray(fallbackFiles)) return [];
  const rows = [];
  for (const f of fallbackFiles) {
    const filePath = f?.filePath || f?.path;
    if (!filePath) continue;
    const linesPct = Number(f.linesPct ?? f.line ?? 100);
    const branchesPct = Number(f.branchesPct ?? f.branch ?? 100);
    const funcsPct = Number(f.funcsPct ?? f.function ?? 100);
    const stmtsPct = Number(f.stmtsPct ?? f.statement ?? linesPct);
    const avgPct = Number(
      ((linesPct + branchesPct + funcsPct + stmtsPct) / 4).toFixed(1),
    );
    if (
      linesPct < 99.95 ||
      branchesPct < 99.95 ||
      funcsPct < 99.95 ||
      stmtsPct < 99.95
    ) {
      const lowMetrics = [];
      if (branchesPct < 99.95) lowMetrics.push(`Branches ${branchesPct.toFixed(1)}%`);
      if (linesPct < 99.95) lowMetrics.push(`Lines ${linesPct.toFixed(1)}%`);
      if (funcsPct < 99.95) lowMetrics.push(`Functions ${funcsPct.toFixed(1)}%`);
      if (stmtsPct < 99.95) lowMetrics.push(`Statements ${stmtsPct.toFixed(1)}%`);
      rows.push({
        filePath: String(filePath).replace(/\\/g, "/"),
        avgPct,
        linesPct,
        branchesPct,
        funcsPct,
        stmtsPct,
        lowSummary: lowMetrics.join(" · "),
      });
    }
  }
  rows.sort((a, b) => a.avgPct - b.avgPct);
  return rows;
}

export default function CoverageGapInsightsPanel({
  pillarLabel = "Test",
  hasExecuted = false,
  avgCoveragePct = null,
  coverageGaps = null,
  fallbackFiles = [],
  defaultVisibleFiles = 5,
}) {
  const [showAllFiles, setShowAllFiles] = useState(false);

  const gapFiles = useMemo(
    () => (Array.isArray(coverageGaps?.files) ? coverageGaps.files : []),
    [coverageGaps],
  );

  const metricOnlyFallbacks = useMemo(
    () => (gapFiles.length === 0 ? normalizeFallbackFiles(fallbackFiles) : []),
    [gapFiles.length, fallbackFiles],
  );

  if (!hasExecuted || avgCoveragePct == null || !Number.isFinite(Number(avgCoveragePct))) {
    return null;
  }

  const numericAvg = Number(avgCoveragePct);
  const isFullCoverage =
    numericAvg >= 99.95 && gapFiles.length === 0 && metricOnlyFallbacks.length === 0;

  if (isFullCoverage) {
    return (
      <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-4 py-3 flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 text-xs text-[var(--color-text-secondary)]">
          <CheckCircle2 size={15} className="text-emerald-400/80 shrink-0" />
          <span>
            <strong className="text-[var(--color-text)] font-semibold">
              100% Code Coverage Achieved:
            </strong>{" "}
            Every measured branch, line, function, and statement in the{" "}
            {pillarLabel} scope was executed.
          </span>
        </div>
        <span className={TEST_UI.badgePass}>100.0% avg</span>
      </div>
    );
  }

  const visibleFiles = showAllFiles
    ? gapFiles
    : gapFiles.slice(0, defaultVisibleFiles);
  const hiddenFileCount = Math.max(0, gapFiles.length - visibleFiles.length);

  return (
    <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] overflow-hidden">
      {/* Header */}
      <div className="px-4 py-3 border-b border-[var(--color-border)] flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Info size={15} className="text-[var(--color-text-secondary)] shrink-0" />
          <h3 className="text-xs font-semibold text-[var(--color-text)] m-0">
            Why Coverage Is {numericAvg.toFixed(1)}% — Uncovered Code & Root Reasons
          </h3>
        </div>
        <div className="flex items-center gap-2 font-mono tabular-nums">
          <span className={TEST_UI.badgeNeutral}>
            {(gapFiles.length || metricOnlyFallbacks.length)}{" "}
            {(gapFiles.length || metricOnlyFallbacks.length) === 1
              ? "file with gaps"
              : "files with gaps"}
          </span>
          <span className={TEST_UI.badgeMuted}>
            {(100 - numericAvg).toFixed(1)}% remaining
          </span>
        </div>
      </div>

      {/* Concise Plain-English Overview */}
      <div className="px-4 py-2.5 border-b border-[var(--color-border)] bg-[var(--color-bg)]/50 text-xs text-[var(--color-text-secondary)] leading-relaxed">
        {coverageGaps?.summaryText ||
          (metricOnlyFallbacks.length > 0
            ? `${metricOnlyFallbacks.length} measured file${metricOnlyFallbacks.length > 1 ? "s have" : " has"} unexecuted branches or lines (${100 - numericAvg > 0 ? `${(100 - numericAvg).toFixed(1)}% gap` : "partial coverage"}). Re-run ${pillarLabel} coverage once to inspect exact line numbers and AST root-cause explanations.`
            : `Coverage is ${numericAvg.toFixed(1)}% because specific defensive branches, error handlers, or conditional paths were not triggered during ${pillarLabel} execution.`)}
      </div>

      {/* Detailed AST-Analyzed Per-File Gap Breakdown */}
      {visibleFiles.length > 0 ? (
        <div className="divide-y divide-[var(--color-border)]">
          {visibleFiles.map((file) => (
            <div key={`${file.tier || "default"}:${file.filePath}`} className="p-4 space-y-3">
              {/* File title & B·L·F·S metrics */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 min-w-0">
                  <FileCode2
                    size={14}
                    className="text-[var(--color-text-muted)] shrink-0"
                  />
                  <span className="text-xs font-mono font-semibold text-[var(--color-text)] break-all">
                    {file.filePath}
                  </span>
                  {file.tier && (
                    <span className={TEST_UI.badgeMuted}>
                      {String(file.tier).toUpperCase()}
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-2 font-mono tabular-nums text-[11px]">
                  <span
                    className={
                      file.branchesPct < 100
                        ? "text-[var(--color-text)] font-medium"
                        : "text-[var(--color-text-muted)]"
                    }
                  >
                    B {Number(file.branchesPct ?? 0).toFixed(1)}%
                  </span>
                  <span className="text-[var(--color-border-strong)]">·</span>
                  <span
                    className={
                      file.linesPct < 100
                        ? "text-[var(--color-text)] font-medium"
                        : "text-[var(--color-text-muted)]"
                    }
                  >
                    L {Number(file.linesPct ?? 0).toFixed(1)}%
                  </span>
                  <span className="text-[var(--color-border-strong)]">·</span>
                  <span
                    className={
                      file.funcsPct < 100
                        ? "text-[var(--color-text)] font-medium"
                        : "text-[var(--color-text-muted)]"
                    }
                  >
                    F {Number(file.funcsPct ?? 0).toFixed(1)}%
                  </span>
                  <span className="text-[var(--color-border-strong)]">·</span>
                  <span
                    className={
                      file.stmtsPct < 100
                        ? "text-[var(--color-text)] font-medium"
                        : "text-[var(--color-text-muted)]"
                    }
                  >
                    S {Number(file.stmtsPct ?? 0).toFixed(1)}%
                  </span>
                  <span className={TEST_UI.badgeNeutral}>
                    Avg {Number(file.avgPct ?? 0).toFixed(1)}%
                  </span>
                </div>
              </div>

              {/* Uncovered Items in this File */}
              {Array.isArray(file.items) && file.items.length > 0 && (
                <div className="space-y-2 pl-0 sm:pl-5">
                  {file.items.map((item, idx) => (
                    <div
                      key={`${item.location}:${idx}`}
                      className="rounded-md border border-[var(--color-border)] bg-[var(--color-bg)]/70 px-3 py-2 space-y-1.5"
                    >
                      <div className="flex flex-wrap items-start gap-2 text-xs">
                        <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-[var(--color-surface-secondary)] border border-[var(--color-border)] font-mono tabular-nums text-[10px] font-semibold text-[var(--color-text)] shrink-0">
                          {item.location}
                        </span>
                        {item.category && (
                          <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-[var(--color-surface)] border border-[var(--color-border)] font-mono text-[10px] text-[var(--color-text-muted)] shrink-0">
                            {CATEGORY_LABELS[item.category] || item.category}
                          </span>
                        )}
                        <span className="text-[var(--color-text-secondary)] leading-snug flex-1 min-w-[200px]">
                          {renderFormattedReason(item.reason)}
                        </span>
                      </div>

                      {item.codePreview && (
                        <div className="flex items-center gap-1.5 px-2 py-1 rounded bg-[var(--color-surface)] border border-[var(--color-border)]/70 font-mono text-[11px] text-[var(--color-text-muted)] overflow-x-auto">
                          <Code2 size={11} className="shrink-0 opacity-70" />
                          <code className="whitespace-nowrap">{item.codePreview}</code>
                        </div>
                      )}
                    </div>
                  ))}

                  {file.hiddenGapItems > 0 && (
                    <div className="text-[11px] font-mono text-[var(--color-text-muted)] pt-0.5">
                      + {file.hiddenGapItems} additional uncovered path
                      {file.hiddenGapItems > 1 ? "s" : ""} in {file.filePath}
                    </div>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      ) : metricOnlyFallbacks.length > 0 ? (
        <div className="divide-y divide-[var(--color-border)]">
          {metricOnlyFallbacks.slice(0, showAllFiles ? 50 : defaultVisibleFiles).map((file) => (
            <div
              key={file.filePath}
              className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs"
            >
              <div className="flex items-center gap-2 min-w-0">
                <FileCode2 size={13} className="text-[var(--color-text-muted)] shrink-0" />
                <span className="font-mono font-medium text-[var(--color-text)] break-all">
                  {file.filePath}
                </span>
              </div>
              <div className="flex items-center gap-2 font-mono tabular-nums text-[11px] text-[var(--color-text-secondary)]">
                <span>{file.lowSummary}</span>
                <span className={TEST_UI.badgeNeutral}>
                  Avg {file.avgPct.toFixed(1)}%
                </span>
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {/* Expand/Collapse Footer for Large Projects */}
      {gapFiles.length > defaultVisibleFiles && (
        <div className="px-4 py-2.5 border-t border-[var(--color-border)] bg-[var(--color-bg)]/40 flex justify-center">
          <button
            type="button"
            onClick={() => setShowAllFiles((v) => !v)}
            className={TEST_UI.btnSecondary}
          >
            {showAllFiles ? (
              <>
                <ChevronUp size={12} />
                <span>Show Top {defaultVisibleFiles} Files</span>
              </>
            ) : (
              <>
                <ChevronDown size={12} />
                <span>
                  Show All {gapFiles.length} Files ({hiddenFileCount} more)
                </span>
              </>
            )}
          </button>
        </div>
      )}
    </div>
  );
}
