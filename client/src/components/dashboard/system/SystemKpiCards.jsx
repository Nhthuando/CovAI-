import TestWorkspaceKpiSkeleton from "../shared/TestWorkspaceKpiSkeleton.jsx";
import { TEST_UI, calmProgressFillClass } from "../shared/testingUiTokens.js";
import { computeFourMetricAveragePct } from "../../../../../shared/coverageAverage.js";

const relativeTime = new Intl.RelativeTimeFormat("en", { numeric: "auto" });

function formatRunTime(timestamp) {
  const date = Date.parse(timestamp);
  if (!Number.isFinite(date)) return "";

  const minutes = Math.round((date - Date.now()) / 60_000);
  if (Math.abs(minutes) < 1) return "Just now";
  if (Math.abs(minutes) < 60) return relativeTime.format(minutes, "minute");
  if (Math.abs(minutes) < 1440)
    return relativeTime.format(Math.round(minutes / 60), "hour");
  return relativeTime.format(Math.round(minutes / 1440), "day");
}

export default function SystemKpiCards({
  telemetry,
  summary,
  loading,
  onOpenReport,
}) {
  const {
    hasRun,
    hasCodeCoverage,
    codeLinesPct = 0,
    codeStmtsPct = 0,
    codeBranchesPct = 0,
    codeFuncsPct = 0,
    codeAvgPct = null,
    passRate = 0,
    passedScenarios = 0,
    totalScenarios = 0,
    durationMs = 0,
    coveredCases = 0,
    totalCases = 0,
    coveredScreens = 0,
    partialScreens = 0,
    totalSpecs = 0,
    failedScenarios = 0,
    flakyScenarios = 0,
  } = telemetry || {};

  const computedAvgPct =
    codeAvgPct ??
    computeFourMetricAveragePct({
      branches: codeBranchesPct,
      lines: codeLinesPct,
      functions: codeFuncsPct,
      statements: codeStmtsPct,
    }) ??
    0;
  const flowCasePct =
    totalCases > 0 ? Math.round((coveredCases / totalCases) * 100) : 0;
  const hasDisplayMetric = hasCodeCoverage || totalCases > 0 || hasRun;
  const percent = hasCodeCoverage
    ? computedAvgPct
    : totalCases > 0
      ? flowCasePct
      : 0;
  const lastRunTime = formatRunTime(summary?.runStartedAt);
  const isLoading = loading && !summary;

  if (isLoading) {
    return <TestWorkspaceKpiSkeleton />;
  }

  return (
    <div className="rounded-lg bg-[var(--color-surface)] border border-[var(--color-border)] grid grid-cols-1 lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x divide-[var(--color-border)] overflow-hidden">
      {/* Primary Anchor: Measured System Test Code Coverage */}
      <div className="lg:col-span-5 px-4 py-3 flex flex-col justify-between gap-2">
        <div className="flex items-center justify-between text-xs font-medium text-[var(--color-text-secondary)] gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <span>
              {hasCodeCoverage
                ? "System code coverage"
                : "System test coverage"}
            </span>
          </div>
          <span className="font-mono tabular-nums text-[var(--color-text-muted)] text-[11px] shrink-0">
            {hasCodeCoverage
              ? `B ${Number(codeBranchesPct).toFixed(0)}% · L ${Number(codeLinesPct).toFixed(0)}% · F ${Number(codeFuncsPct).toFixed(0)}% · S ${Number(codeStmtsPct).toFixed(0)}%`
              : "B — · L — · F — · S —"}
          </span>
        </div>
        <div className="flex items-baseline justify-between gap-3">
          <div className="flex items-baseline gap-2 font-mono tabular-nums">
            <span className="text-2xl font-bold tracking-tight text-[var(--color-text)]">
              {hasCodeCoverage
                ? `${Number(percent).toFixed(1)}%`
                : totalCases > 0
                  ? `${flowCasePct}%`
                  : "—"}
            </span>
            <span className="text-xs text-[var(--color-text-muted)]">
              {hasCodeCoverage
                ? "avg (B·L·F·S)"
                : totalCases > 0
                  ? `flow cases (${coveredCases}/${totalCases})`
                  : "avg (B·L·F·S)"}
            </span>
          </div>
          <div className={`flex-1 max-w-[160px] ${TEST_UI.progressTrack}`}>
            <div
              className={calmProgressFillClass(hasDisplayMetric ? percent : 0)}
              style={{
                width: `${hasDisplayMetric ? Math.min(100, Math.max(0, Number(percent))) : 0}%`,
              }}
            />
          </div>
        </div>
      </div>

      {/* Screens & Cases */}
      <div className="lg:col-span-3 px-4 py-3 flex flex-col justify-between gap-1">
        <div className="flex items-center justify-between text-xs font-medium text-[var(--color-text-secondary)]">
          <span>Screens</span>
          <span className="font-mono tabular-nums text-[11px] text-[var(--color-text-muted)]">
            {coveredCases}/{totalCases} cases
          </span>
        </div>
        <div className="flex items-baseline gap-1.5 font-mono tabular-nums">
          <span className="text-xl font-bold text-[var(--color-text)]">
            {coveredScreens}/{totalSpecs}
          </span>
          <span className="text-[11px] text-[var(--color-text-muted)]">
            covered
          </span>
          {partialScreens > 0 && (
            <span className="text-[11px] text-[var(--color-text-muted)]">
              · {partialScreens} partial
            </span>
          )}
        </div>
      </div>

      {/* Scenarios */}
      <div className="lg:col-span-2 px-4 py-3 flex flex-col justify-between gap-1">
        <div className="flex items-center justify-between text-xs font-medium text-[var(--color-text-secondary)]">
          <span>Tests</span>
          {totalScenarios > 0 && (
            <span className="font-mono tabular-nums text-[11px] text-[var(--color-text-muted)]">
              {passRate}%
            </span>
          )}
        </div>
        <div className="flex items-baseline gap-1 font-mono tabular-nums">
          <span className="text-xl font-bold text-[var(--color-text)]">
            {passedScenarios}
          </span>
          <span className="text-[11px] text-[var(--color-text-muted)]">
            / {totalScenarios} passed
          </span>
        </div>
      </div>

      {/* Health */}
      <button
        type="button"
        onClick={onOpenReport}
        className="lg:col-span-2 px-4 py-3 flex flex-col justify-between gap-1 text-left hover:bg-[var(--color-surface-secondary)]/50 transition-colors cursor-pointer"
        title="Open Executive Report & root cause diagnostics"
      >
        <div className="flex items-center justify-between text-xs font-medium text-[var(--color-text-secondary)] gap-2">
          <span>Health</span>
          <span className="font-mono text-[11px] tabular-nums text-[var(--color-text-muted)] truncate">
            {hasRun
              ? `${(durationMs / 1000).toFixed(1)}s`
              : lastRunTime || "System Test"}
          </span>
        </div>
        <div className="flex items-center gap-2 font-mono tabular-nums">
          <span
            className={`w-1.5 h-1.5 rounded-full shrink-0 ${
              failedScenarios > 0
                ? "bg-rose-400/80"
                : flakyScenarios > 0
                  ? "bg-[var(--color-text-muted)]/70"
                  : !hasRun
                    ? "bg-[var(--color-text-muted)]"
                    : "bg-emerald-500/80"
            }`}
          />
          <span
            className={`text-sm font-medium truncate ${
              failedScenarios > 0
                ? "text-rose-300/90"
                : "text-[var(--color-text-secondary)]"
            }`}
          >
            {!hasRun
              ? "Not run yet"
              : failedScenarios > 0
                ? `${failedScenarios} failed`
                : flakyScenarios > 0
                  ? `${flakyScenarios} flaky`
                  : "All healthy"}
          </span>
        </div>
      </button>
    </div>
  );
}
