import { Skeleton } from "../../common/Skeleton.jsx";
import { TEST_UI, calmProgressFillClass } from "../shared/testingUiTokens.js";

const relativeTime = new Intl.RelativeTimeFormat("en", { numeric: "auto" });

function formatRunTime(timestamp) {
  const date = Date.parse(timestamp);
  if (!Number.isFinite(date)) return "";

  const minutes = Math.round((date - Date.now()) / 60_000);
  if (Math.abs(minutes) < 1) return "Just now";
  if (Math.abs(minutes) < 60) return relativeTime.format(minutes, "minute");
  if (Math.abs(minutes) < 1440) return relativeTime.format(Math.round(minutes / 60), "hour");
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
    passRate = 0,
    passedScenarios = 0,
    totalScenarios = 0,
    durationMs = 0,
    coveredCases = 0,
    totalCases = 0,
    coveredScreens = 0,
    totalSpecs = 0,
    failedScenarios = 0,
    flakyScenarios = 0,
  } = telemetry || {};

  const percent = hasCodeCoverage ? codeLinesPct : passRate;
  const lastRunTime = formatRunTime(summary?.runStartedAt);
  const isLoading = loading && !summary;

  if (isLoading) {
    return (
      <div className="rounded-lg bg-[var(--color-surface)] border border-[var(--color-border)] grid grid-cols-1 lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x divide-[var(--color-border)] overflow-hidden" aria-busy="true">
        {["lg:col-span-5", "lg:col-span-3", "lg:col-span-2", "lg:col-span-2"].map((colSpan, idx) => (
          <div key={idx} className={`${colSpan} px-4 py-3 space-y-2`}>
            <Skeleton className="h-3 w-24" />
            <Skeleton className="h-6 w-16" />
          </div>
        ))}
      </div>
    );
  }

  return (
    <div className="rounded-lg bg-[var(--color-surface)] border border-[var(--color-border)] grid grid-cols-1 lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x divide-[var(--color-border)] overflow-hidden">
      {/* Primary Anchor: Measured Full-Stack Code Coverage */}
      <div className="lg:col-span-5 px-4 py-3 flex flex-col justify-between gap-2">
        <div className="flex items-center justify-between text-xs font-medium text-[var(--color-text-secondary)] gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <span>{hasCodeCoverage ? "System code coverage" : "System test coverage"}</span>
          </div>
          <span className="font-mono tabular-nums text-[var(--color-text-muted)] text-[11px] shrink-0">
            {hasCodeCoverage
              ? `S ${Number(codeStmtsPct).toFixed(0)}% · B ${Number(codeBranchesPct).toFixed(0)}% · F ${Number(codeFuncsPct).toFixed(0)}%`
              : "Full Stack"}
          </span>
        </div>
        <div className="flex items-baseline justify-between gap-3">
          <div className="flex items-baseline gap-2 font-mono tabular-nums">
            <span className="text-2xl font-bold tracking-tight text-[var(--color-text)]">
              {hasCodeCoverage || hasRun ? `${Number(percent).toFixed(hasCodeCoverage ? 1 : 0)}%` : "—"}
            </span>
            <span className="text-xs text-[var(--color-text-muted)]">
              {hasCodeCoverage ? "lines" : "pass rate"}
            </span>
          </div>
          <div className={`flex-1 max-w-[160px] ${TEST_UI.progressTrack}`}>
            <div
              className={calmProgressFillClass(hasCodeCoverage || hasRun ? percent : 0)}
              style={{
                width: `${hasCodeCoverage || hasRun ? Math.min(100, Math.max(0, Number(percent))) : 0}%`,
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
              : lastRunTime || "Full Stack"}
          </span>
        </div>
        <div className="flex items-center gap-2 font-mono tabular-nums">
          <span
            className={`w-1.5 h-1.5 rounded-full shrink-0 ${
              failedScenarios > 0
                ? "bg-rose-400/80"
                : flakyScenarios > 0
                  ? "bg-amber-400/80"
                  : !hasRun
                    ? "bg-[var(--color-text-muted)]"
                    : "bg-emerald-500/80"
            }`}
          />
          <span
            className={`text-sm font-medium truncate ${
              failedScenarios > 0 ? "text-rose-300/90" : "text-[var(--color-text-secondary)]"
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
