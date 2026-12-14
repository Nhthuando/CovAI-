import { useMemo, useState } from "react";
import {
  CheckCircle2,
  XCircle,
  Download,
  Printer,
  Play,
  Loader2,
  Camera,
  AlertTriangle,
  Wrench,
} from "lucide-react";
import { downloadSystemAssessmentPdf } from "../../../services/systemTest.service.js";
import SystemTestDimensionsTable from "./SystemTestDimensionsTable.jsx";
import SystemTestReportCharts from "./SystemTestReportCharts.jsx";
import CoverageGapInsightsPanel from "../shared/CoverageGapInsightsPanel.jsx";
import { summarizeSystemFailure } from "./systemCaseCoverage.js";
import { measuredCoverage, formatMetric, coverageGoal } from "./systemMeasuredCoverage.js";

function computeGrade(score) {
  if (score >= 90)
    return {
      grade: "A",
      color: "text-emerald-400 border-emerald-500/30 bg-emerald-500/10",
    };
  if (score >= 80)
    return {
      grade: "B",
      color:
        "text-[var(--color-text-secondary)] border-[var(--color-border)] bg-[var(--color-surface-secondary)]",
    };
  if (score >= 65)
    return {
      grade: "C",
      color:
        "text-[var(--color-text-secondary)] border-[var(--color-border)] bg-[var(--color-surface-secondary)]",
    };
  if (score >= 45)
    return {
      grade: "D",
      color:
        "text-[var(--color-text-secondary)] border-[var(--color-border)] bg-[var(--color-surface-secondary)]",
    };
  return {
    grade: "F",
    color: "text-rose-400 border-rose-500/30 bg-rose-500/10",
  };
}

function isFailingStatus(status = "") {
  return [
    "FAIL",
    "FAILED",
    "ERROR",
    "TIMEDOUT",
    "INTERRUPTED",
    "FLAKY",
  ].includes(String(status || "").toUpperCase());
}

export default function SystemReportEmbed({
  snapshotId,
  assessment = null,
  specGroups = [],
  executedTestFiles = [],
  summary = null,
  telemetry = null,
  hasRun = false,
  isPeakReport = false,
  canUseAi = true,
  canRunTests = true,
  fixingTarget = null,
  isRunning = false,
  onRunCoverage,
  onOpenFullReport,
  onAIFixScenario,
  onInspectScenario,
  onRunScenario,
}) {
  const [downloadingPdf, setDownloadingPdf] = useState(false);
  const [pdfError, setPdfError] = useState("");

  const stats = useMemo(() => {
    const scenarios = specGroups.flatMap((g) => g.scenarios || []);
    const total = Number(summary?.totalTests ?? scenarios.length ?? 0);
    const passed = Number(
      summary?.passedTests ??
        scenarios.filter((s) =>
          ["PASS", "PASSED"].includes(String(s.status || "").toUpperCase()),
        ).length,
    );
    const failed = Number(
      summary?.failedTests ??
        scenarios.filter((s) =>
          ["FAIL", "FAILED", "ERROR", "TIMEDOUT"].includes(
            String(s.status || "").toUpperCase(),
          ),
        ).length,
    );
    const flaky = Number(
      summary?.flakyTests ??
        scenarios.filter(
          (s) => String(s.status || "").toUpperCase() === "FLAKY",
        ).length,
    );
    const passRate = total > 0 ? Math.round((passed / total) * 100) : 0;

    const covObj =
      summary?.coverageSummary ||
      assessment?.presentation?.coverage ||
      assessment?.coverage ||
      null;
    const coverage = measuredCoverage(covObj);
    const codeAvgPct = coverage.average;
    const codeBreakdown = coverage.measured ? coverage.breakdown : null;

    const totalRequiredCases = specGroups.reduce(
      (acc, g) => acc + Number(g.caseCov?.totalRequired ?? 0),
      0,
    );
    const coveredCases = specGroups.reduce(
      (acc, g) => acc + Number(g.caseCov?.passedCasesCount ?? 0),
      0,
    );
    const caseRate =
      totalRequiredCases > 0
        ? Math.round((coveredCases / totalRequiredCases) * 100)
        : 0;

    const coveredScreens = Number(
      telemetry?.coveredScreens ??
        specGroups.filter((g) => {
          const scs = g.scenarios || [];
          if (scs.length === 0) return false;
          const allPassed = scs.every((s) =>
            ["PASS", "PASSED"].includes(String(s.status || "").toUpperCase()),
          );
          const casesMet =
            !g.caseCov?.totalRequired ||
            g.caseCov.passedCasesCount >= g.caseCov.totalRequired;
          return allPassed && casesMet;
        }).length,
    );
    const totalSpecs = Number(telemetry?.totalSpecs ?? specGroups.length ?? 0);
    const screenRate =
      totalSpecs > 0 ? Math.round((coveredScreens / totalSpecs) * 100) : 0;

    return {
      total,
      passed,
      failed,
      flaky,
      passRate,
      totalRequiredCases,
      coveredCases,
      caseRate,
      coveredScreens,
      totalSpecs,
      screenRate,
      codeAvgPct,
      codeBreakdown,
      durationMs: Number(summary?.durationMs ?? 0),
    };
  }, [specGroups, summary, telemetry, assessment]);

  const qualityScore = useMemo(() => {
    if (!hasRun && stats.total === 0) return 0;
    if (stats.codeAvgPct != null) {
      return Math.round(
        stats.passRate * 0.4 +
          stats.caseRate * 0.35 +
          Number(stats.codeAvgPct) * 0.25,
      );
    }
    return Math.round(stats.passRate * 0.5 + stats.caseRate * 0.5);
  }, [hasRun, stats]);

  const gradeMeta = computeGrade(qualityScore);
  const verdict = !hasRun
    ? "PENDING_ANALYSIS"
    : stats.failed > 0
      ? "REGRESSION_DETECTED"
      : stats.caseRate === 100 && stats.passRate === 100
        ? "PRODUCTION_READY"
        : "PARTIAL_COVERAGE";
  const avgDurationMs =
    stats.total > 0 ? Math.round(stats.durationMs / stats.total) : 0;

  const executedScenarios = useMemo(() => {
    const items = [];
    for (const group of specGroups) {
      for (const sc of group.scenarios || []) {
        const statusUpper = String(sc.status || "").toUpperCase();
        if (
          statusUpper &&
          statusUpper !== "NOT_RUN" &&
          statusUpper !== "PENDING"
        ) {
          items.push({ group, sc, statusUpper });
        }
      }
    }
    return items;
  }, [specGroups]);

  const failingScenarios = useMemo(() => {
    const items = [];
    const seen = new Set();
    const makeKey = (file, title) =>
      `${String(file || "").replace(/\\/g, "/").trim().toLowerCase()}::${String(title || "").trim().toLowerCase()}`;

    if (isPeakReport && summary && Number(summary.failedTests ?? 0) === 0 && Number(summary.flakyTests ?? 0) === 0) {
      return items;
    }

    if (isPeakReport && Array.isArray(summary?.scenarios) && summary.scenarios.length > 0) {
      for (const sc of summary.scenarios) {
        if (isFailingStatus(sc.status)) {
          const group = { filePath: sc.file || sc.testFile || "unknown", scenarios: summary.scenarios };
          const key = makeKey(sc.file || sc.testFile, sc.title || sc.testName || sc.id);
          if (!seen.has(key)) {
            seen.add(key);
            items.push({ group, sc });
          }
        }
      }
      return items;
    }

    for (const group of specGroups) {
      for (const sc of group.scenarios || []) {
        if (isFailingStatus(sc.status)) {
          const key = makeKey(sc.testFile || group.filePath, sc.title || sc.testName || sc.id);
          if (!seen.has(key)) {
            seen.add(key);
            items.push({ group, sc });
          }
        }
      }
    }

    // Fallback: include any failing/flaky scenarios from executedTestFiles that
    // were not matched into specGroups so Executive Report never shows 0 failed
    // when summary reports failures.
    for (const tf of executedTestFiles || []) {
      const group = { filePath: tf.filePath || "unknown", scenarios: tf.scenarios || [] };
      for (const sc of tf.scenarios || []) {
        if (isFailingStatus(sc.status)) {
          const key = makeKey(sc.testFile || tf.filePath, sc.title || sc.testName || sc.id);
          if (!seen.has(key)) {
            seen.add(key);
            items.push({ group, sc });
          }
        }
      }
    }

    return items;
  }, [specGroups, executedTestFiles, isPeakReport, summary]);

  const handleDownloadPdf = async () => {
    if (!assessment?.id || !snapshotId) return;
    setDownloadingPdf(true);
    setPdfError("");
    try {
      await downloadSystemAssessmentPdf(snapshotId, assessment.id);
    } catch (err) {
      setPdfError(
        err.response?.data?.message ||
          err.message ||
          "Could not export PDF report.",
      );
    } finally {
      setDownloadingPdf(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* Executive Score Header Card (matches Integration Report) */}
      <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-4 flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1.5 min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold tracking-tight text-[var(--color-text)] m-0">
              System Test Report
            </h2>
            {isPeakReport && stats.total > 0 && (
              <span
                className="px-1.5 py-0.5 rounded-md text-[10px] font-mono tabular-nums bg-[var(--color-surface-secondary)] text-[var(--color-text-secondary)] border border-[var(--color-border)]"
                title="Preserves the highest System Test run snapshot achieved for this workspace."
              >
                Peak snapshot{stats.codeAvgPct != null ? ` · ${Number(stats.codeAvgPct).toFixed(1)}% avg` : ` · ${stats.passRate}% pass`}
              </span>
            )}
            <span
              className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-[11px] font-medium border ${
                verdict === "REGRESSION_DETECTED"
                  ? "bg-rose-500/[0.06] text-rose-300/85 border-rose-500/20"
                  : "bg-[var(--color-surface-secondary)] text-[var(--color-text-secondary)] border-[var(--color-border)]"
              }`}
            >
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  verdict === "PRODUCTION_READY"
                    ? "bg-emerald-500/65"
                    : verdict === "REGRESSION_DETECTED"
                      ? "bg-rose-400/75"
                      : verdict === "PENDING_ANALYSIS"
                        ? "bg-[var(--color-border-strong)]"
                        : "bg-[var(--color-text-muted)]/70"
                }`}
              />
              {verdict === "PENDING_ANALYSIS"
                ? "Pending analysis"
                : verdict === "PRODUCTION_READY"
                  ? "Production ready"
                  : verdict === "REGRESSION_DETECTED"
                    ? "Regression detected"
                    : "Partial coverage"}
            </span>
          </div>
          <p className="text-xs text-[var(--color-text-muted)] tabular-nums font-mono">
            {hasRun
              ? `${stats.passed}/${stats.total} scenarios passed · ${stats.coveredCases}/${stats.totalRequiredCases} E2E cases verified${stats.codeAvgPct != null ? ` · ${Number(stats.codeAvgPct).toFixed(1)}% avg (B·L·F·S)` : ""}`
              : "Run the suite to measure pass rate, E2E flow coverage, and B·L·F·S code coverage"}
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {assessment?.id && (
            <button
              type="button"
              onClick={handleDownloadPdf}
              disabled={downloadingPdf}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-[var(--color-border)] bg-[var(--color-surface-secondary)] hover:bg-[var(--color-surface-hover)] text-xs font-medium text-[var(--color-text)] cursor-pointer transition-colors disabled:opacity-50"
            >
              {downloadingPdf ? (
                <Loader2 size={13} className="animate-spin" />
              ) : (
                <Download size={13} />
              )}
              <span>Download PDF</span>
            </button>
          )}

          {assessment && onOpenFullReport && (
            <button
              type="button"
              onClick={onOpenFullReport}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-[var(--color-border)] bg-[var(--color-surface-secondary)] hover:bg-[var(--color-surface-hover)] text-xs font-medium text-[var(--color-text)] cursor-pointer transition-colors"
            >
              <Printer size={13} />
              <span>Printable report</span>
            </button>
          )}

          {canRunTests && onRunCoverage && (
            <button
              type="button"
              onClick={onRunCoverage}
              disabled={isRunning}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-md bg-[var(--color-primary)]/90 hover:bg-[var(--color-primary)] text-[var(--color-primary-foreground)] text-xs font-semibold cursor-pointer transition-colors disabled:opacity-50"
            >
              {isRunning ? (
                <Loader2 size={12} className="animate-spin" />
              ) : (
                <Play size={12} fill="currentColor" />
              )}
              <span>Run full suite</span>
            </button>
          )}
        </div>
      </div>

      {pdfError && (
        <div className="px-4 py-2.5 rounded-md border border-rose-500/30 bg-rose-500/10 text-xs text-rose-300">
          {pdfError}
        </div>
      )}

      {/* Executive Score & Telemetry Strip (aligned with Integration Report) */}
      <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] grid grid-cols-1 lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x divide-[var(--color-border)] overflow-hidden">
        <div className="lg:col-span-4 p-4 flex items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="text-xs font-medium text-[var(--color-text-secondary)]">
              Quality score
            </div>
            <div className="flex items-baseline gap-1.5 font-mono tabular-nums">
              <span className="text-3xl font-bold tracking-tight text-[var(--color-text)]">
                {hasRun ? qualityScore : "—"}
              </span>
              {hasRun && (
                <span className="text-xs text-[var(--color-text-muted)]">
                  / 100
                </span>
              )}
            </div>
            <div className="text-[11px] text-[var(--color-text-muted)]">
              {hasRun
                ? "E2E case coverage, pass rate & runtime instrumentation"
                : "Run System Test to compute quality score"}
            </div>
          </div>

          {hasRun && (
            <div
              className={`w-12 h-12 rounded-md border flex flex-col items-center justify-center shrink-0 font-mono tabular-nums ${gradeMeta.color}`}
            >
              <span className="text-[10px] opacity-80 leading-none">Grade</span>
              <span className="text-base font-bold leading-tight mt-0.5">
                {gradeMeta.grade}
              </span>
            </div>
          )}
        </div>

        <div className="lg:col-span-8 grid grid-cols-2 sm:grid-cols-5 divide-y sm:divide-y-0 sm:divide-x divide-[var(--color-border)]">
          <div className="p-3.5 flex flex-col justify-between gap-1.5">
            <span className="text-[11px] font-medium text-[var(--color-text-secondary)]">
              Code cov (B·L·F·S)
              <span className="block font-mono tabular-nums">{coverageGoal(stats.codeAvgPct)}</span>
            </span>
            <div className="flex items-baseline gap-1.5 font-mono tabular-nums">
              <span className="text-lg font-bold text-[var(--color-text)]">
                {stats.codeAvgPct != null
                  ? `${Number(stats.codeAvgPct).toFixed(1)}%`
                  : "—"}
              </span>
            </div>
            <div className="text-[10px] text-[var(--color-text-muted)] font-mono tabular-nums truncate">
              {stats.codeBreakdown
                ? `B ${formatMetric(stats.codeBreakdown.branches)} · L ${formatMetric(stats.codeBreakdown.lines)} · F ${formatMetric(stats.codeBreakdown.functions)} · S ${formatMetric(stats.codeBreakdown.statements)}`
                : "Not measured yet"}
            </div>
          </div>

          <div className="p-3.5 flex flex-col justify-between gap-1.5">
            <span className="text-[11px] font-medium text-[var(--color-text-secondary)]">
              Screen coverage
            </span>
            <div className="flex items-baseline gap-1.5 font-mono tabular-nums">
              <span className="text-lg font-bold text-[var(--color-text)]">
                {hasRun ? `${stats.screenRate}%` : "—"}
              </span>
              <span className="text-[11px] text-[var(--color-text-muted)]">
                {stats.coveredScreens}/{stats.totalSpecs}
              </span>
            </div>
            <div className="w-full bg-[var(--color-surface-secondary)] h-1 rounded-sm overflow-hidden">
              <div
                className="bg-[var(--color-primary)]/70 h-full transition-all"
                style={{ width: `${hasRun ? stats.screenRate : 0}%` }}
              />
            </div>
          </div>

          <div className="p-3.5 flex flex-col justify-between gap-1">
            <span className="text-[11px] font-medium text-[var(--color-text-secondary)]">
              E2E flow cases
            </span>
            <div className="flex items-baseline gap-1.5 font-mono tabular-nums">
              <span className="text-lg font-bold text-[var(--color-text)]">
                {stats.caseRate}%
              </span>
              <span className="text-[11px] text-[var(--color-text-muted)]">
                {stats.coveredCases}/{stats.totalRequiredCases}
              </span>
            </div>
            <div className="text-[11px] text-[var(--color-text-muted)] truncate">
              Across {specGroups.length} screen(s)
            </div>
          </div>

          <div className="p-3.5 flex flex-col justify-between gap-1">
            <span className="text-[11px] font-medium text-[var(--color-text-secondary)]">
              Pass rate
            </span>
            <div className="font-mono tabular-nums">
              <span
                className={`text-lg font-bold ${!hasRun ? "text-[var(--color-text-muted)]" : stats.passRate === 100 ? "text-[var(--color-text)]" : "text-rose-300/85"}`}
              >
                {hasRun ? `${stats.passRate}%` : "—"}
              </span>
            </div>
            <div className="text-[11px] text-[var(--color-text-muted)] font-mono tabular-nums truncate">
              {hasRun
                ? `${stats.passed} pass / ${stats.failed} fail`
                : "Not run yet"}
            </div>
          </div>

          <div className="p-3.5 flex flex-col justify-between gap-1 col-span-2 sm:col-span-1">
            <span className="text-[11px] font-medium text-[var(--color-text-secondary)]">
              Duration
            </span>
            <div className="font-mono tabular-nums">
              <span className="text-lg font-bold text-[var(--color-text)]">
                {(stats.durationMs / 1000).toFixed(1)}s
              </span>
            </div>
            <div className="text-[11px] text-[var(--color-text-muted)] font-mono tabular-nums">
              ~{avgDurationMs}ms / case
            </div>
          </div>
        </div>
      </div>

      {/* Explicit B · L · F · S Breakdown Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {[
          {
            key: "branches",
            label: "Branches (B)",
            value: stats.codeBreakdown?.branches,
          },
          {
            key: "lines",
            label: "Lines (L)",
            value: stats.codeBreakdown?.lines,
          },
          {
            key: "functions",
            label: "Functions (F)",
            value: stats.codeBreakdown?.functions,
          },
          {
            key: "statements",
            label: "Statements (S)",
            value: stats.codeBreakdown?.statements,
          },
        ].map((metric) => {
          const measured =
            metric.value !== null &&
            metric.value !== undefined &&
            Number.isFinite(Number(metric.value));
          const pct = measured ? Number(metric.value) : 0;
          return (
            <div
              key={metric.key}
              className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-3.5 space-y-2"
            >
              <div className="flex items-center justify-between text-xs">
                <span className="text-[var(--color-text-secondary)]">
                  {metric.label}
                </span>
                <span className="font-mono font-semibold tabular-nums text-[var(--color-text)]">
                  {measured ? `${pct.toFixed(1)}%` : "—"}
                </span>
              </div>
              <div className="w-full h-1.5 rounded-sm bg-[var(--color-surface-secondary)] overflow-hidden">
                <div
                  className="h-full bg-[var(--color-primary)]/75 transition-all"
                  style={{
                    width: `${measured ? Math.min(100, Math.max(0, pct)) : 0}%`,
                  }}
                />
              </div>
            </div>
          );
        })}
      </div>

      {/* Uncovered Code & Why System Coverage Is Below 100% */}
      <CoverageGapInsightsPanel
        pillarLabel="System Test"
        hasExecuted={hasRun && stats.codeAvgPct != null}
        avgCoveragePct={stats.codeAvgPct}
        coverageGaps={
          summary?.coverageSummary?.coverageGaps ||
          assessment?.presentation?.coverage?.coverageGaps ||
          assessment?.coverage?.coverageGaps ||
          null
        }
      />

      {/* Assessment Dimensions (Measured Frontend / Backend Tiers & Independent Runs) */}
      {(assessment || summary?.coverageSummary?.tiers) && (
        <div className="space-y-4">
          <SystemTestDimensionsTable
            assessment={
              assessment || {
                id: "latest-run",
                coverage: summary.coverageSummary,
                runs:
                  Array.isArray(summary?.testRuns) &&
                  summary.testRuns.length > 0
                    ? [
                        {
                          index: 1,
                          testRun: summary.testRuns[0],
                          measurement: summary.coverageSummary,
                        },
                      ]
                    : [],
              }
            }
          />
          {assessment?.presentation && (
            <SystemTestReportCharts report={assessment.presentation} />
          )}
        </div>
      )}

      {/* Failing / Flaky Scenarios & Root Causes */}
      <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] overflow-hidden">
        <div className="px-4 py-3 border-b border-[var(--color-border)] flex items-center justify-between">
          <div className="flex items-center gap-2">
            {failingScenarios.length > 0 ? (
              <XCircle size={14} className="text-rose-400" />
            ) : (
              <CheckCircle2 size={14} className="text-emerald-400" />
            )}
            <h3 className="text-xs font-semibold text-[var(--color-text)]">
              Failing and flaky scenarios ({failingScenarios.length})
            </h3>
          </div>
        </div>

        {failingScenarios.length === 0 ? (
          <div className="p-6 text-center text-xs text-[var(--color-text-muted)]">
            {hasRun
              ? stats.failed > 0 || stats.flaky > 0
                ? `${stats.failed + stats.flaky} scenario(s) failed or were flaky in the latest run, but detailed scenario records were unavailable. Rerun the suite to capture full diagnostics.`
                : "All scenarios passed"
              : "No failures yet. Run the suite to see root causes"}
          </div>
        ) : (
          <div className="divide-y divide-[var(--color-border)]">
            {failingScenarios.map(({ group, sc }, idx) => {
              const selKey = `${sc.testFile || group.filePath}::${sc.title || sc.id}`;
              const isFixing =
                fixingTarget === selKey || fixingTarget === sc.id;
              const isFlaky = String(sc.status || "").toUpperCase() === "FLAKY";
              const summaryText =
                sc.failureSummary ||
                summarizeSystemFailure(sc.failureMessages || "");
              const rawLog = Array.isArray(sc.failureMessages)
                ? sc.failureMessages.join("\n\n")
                : String(sc.failureMessages || "");
              const hasEvidence =
                sc.evidence?.hasScreenshot ||
                sc.evidence?.hasDomSnapshot ||
                Boolean(sc.failureBreakpoint);

              return (
                <div key={`${selKey}-${idx}`} className="p-4 space-y-2">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="space-y-1 min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span
                          className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium border ${
                            isFlaky
                              ? "bg-[var(--color-surface-secondary)] text-[var(--color-text-secondary)] border-[var(--color-border)]"
                              : "bg-rose-500/10 text-rose-400 border-rose-500/25"
                          }`}
                        >
                          {isFlaky ? (
                            <AlertTriangle size={10} />
                          ) : (
                            <XCircle size={10} />
                          )}
                          <span>{isFlaky ? "Flaky" : "Failed"}</span>
                        </span>
                        <span className="text-xs font-semibold text-[var(--color-text)]">
                          {sc.title}
                        </span>
                      </div>
                      <div className="text-[11px] font-mono text-[var(--color-text-muted)]">
                        {sc.testFile || group.filePath}
                        {sc.failureBreakpoint?.url
                          ? ` · ${sc.failureBreakpoint.url}`
                          : ""}
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      {canUseAi && onAIFixScenario && (
                        <button
                          type="button"
                          onClick={() => onAIFixScenario(sc, group)}
                          disabled={isFixing}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-[var(--color-border)] bg-[var(--color-surface-secondary)] hover:bg-[var(--color-surface-muted)] text-[var(--color-text-secondary)] text-[11px] font-semibold cursor-pointer transition-colors disabled:opacity-50"
                        >
                          {isFixing ? (
                            <Loader2 size={11} className="animate-spin" />
                          ) : (
                            <Wrench size={11} />
                          )}
                          <span>AI fix</span>
                        </button>
                      )}

                      {hasEvidence && onInspectScenario && (
                        <button
                          type="button"
                          onClick={() => onInspectScenario(sc)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-[var(--color-border)] bg-[var(--color-bg)] hover:bg-[var(--color-surface-secondary)] text-[11px] text-[var(--color-text-secondary)] hover:text-[var(--color-text)] cursor-pointer transition-colors"
                        >
                          <Camera size={11} />
                          <span>Evidence</span>
                        </button>
                      )}

                      {canRunTests && onRunScenario && (
                        <button
                          type="button"
                          onClick={() => onRunScenario(sc, group)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-[var(--color-border)] bg-[var(--color-surface-secondary)] hover:bg-[var(--color-surface-hover)] text-[11px] text-[var(--color-text)] cursor-pointer transition-colors"
                        >
                          <Play size={10} fill="currentColor" />
                          <span>Rerun</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {summaryText && (
                    <p className="text-xs text-rose-300 leading-snug">
                      {summaryText}
                    </p>
                  )}

                  {rawLog && (
                    <details className="text-[11px] text-[var(--color-text-muted)]">
                      <summary className="cursor-pointer hover:text-[var(--color-text-secondary)] select-none">
                        Technical details
                      </summary>
                      <pre className="mt-1.5 max-h-40 overflow-auto rounded bg-[var(--color-bg)] p-2.5 font-mono text-[10px] text-[var(--color-text-secondary)] whitespace-pre-wrap break-words border border-[var(--color-border)]">
                        {rawLog}
                      </pre>
                    </details>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Executed Scenarios Breakdown */}
      {hasRun && executedScenarios.length > 0 && (
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] overflow-hidden">
          <div className="px-4 py-3 border-b border-[var(--color-border)] flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <CheckCircle2
                size={14}
                className={
                  failingScenarios.length > 0
                    ? "text-[var(--color-text-secondary)]"
                    : "text-emerald-400"
                }
              />
              <h3 className="text-xs font-semibold text-[var(--color-text)]">
                Executed scenarios ({executedScenarios.length})
              </h3>
            </div>
            <span className="text-[11px] font-mono tabular-nums text-[var(--color-text-muted)]">
              {stats.passed} passed · {stats.failed} failed
            </span>
          </div>
          <div className="divide-y divide-[var(--color-border)]">
            {executedScenarios.map(({ group, sc, statusUpper }, idx) => {
              const isPassed =
                statusUpper === "PASS" || statusUpper === "PASSED";
              const isFlaky = statusUpper === "FLAKY";
              const hasEvidence =
                sc.evidence?.hasScreenshot ||
                sc.evidence?.hasDomSnapshot ||
                Boolean(sc.executionDetails?.attempts?.length) ||
                Boolean(sc.failureBreakpoint);
              const screenLabel =
                sc.screenName ||
                group.screenName ||
                group.displayName ||
                sc.testFile ||
                group.filePath;
              const durationText =
                typeof sc.durationMs === "number" &&
                Number.isFinite(sc.durationMs)
                  ? `${(sc.durationMs / 1000).toFixed(1)}s`
                  : "—";

              return (
                <div
                  key={`${sc.id || sc.title || "sc"}-${idx}`}
                  className="px-4 py-3 flex flex-wrap items-center justify-between gap-3"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span
                        className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium border ${
                          isPassed
                            ? "bg-emerald-500/10 text-emerald-400 border-emerald-500/25"
                            : isFlaky
                              ? "bg-[var(--color-surface-secondary)] text-[var(--color-text-secondary)] border-[var(--color-border)]"
                              : "bg-rose-500/10 text-rose-400 border-rose-500/25"
                        }`}
                      >
                        {isPassed ? (
                          <CheckCircle2 size={10} />
                        ) : isFlaky ? (
                          <AlertTriangle size={10} />
                        ) : (
                          <XCircle size={10} />
                        )}
                        <span>
                          {isPassed ? "Passed" : isFlaky ? "Flaky" : "Failed"}
                        </span>
                      </span>
                      <span className="text-xs font-medium text-[var(--color-text)] truncate">
                        {sc.title}
                      </span>
                    </div>
                    <div className="text-[11px] font-mono text-[var(--color-text-muted)] truncate">
                      {screenLabel}
                      {sc.testFile && screenLabel !== sc.testFile
                        ? ` · ${sc.testFile}`
                        : ""}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="text-[11px] font-mono tabular-nums text-[var(--color-text-muted)]">
                      {durationText}
                    </span>
                    {hasEvidence && onInspectScenario && (
                      <button
                        type="button"
                        onClick={() => onInspectScenario(sc)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-[var(--color-border)] bg-[var(--color-bg)] hover:bg-[var(--color-surface-secondary)] text-[11px] text-[var(--color-text-secondary)] hover:text-[var(--color-text)] cursor-pointer transition-colors"
                      >
                        <Camera size={11} />
                        <span>Details</span>
                      </button>
                    )}
                    {canRunTests && onRunScenario && (
                      <button
                        type="button"
                        onClick={() => onRunScenario(sc, group)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-[var(--color-border)] bg-[var(--color-surface-secondary)] hover:bg-[var(--color-surface-hover)] text-[11px] text-[var(--color-text)] cursor-pointer transition-colors"
                      >
                        <Play size={10} fill="currentColor" />
                        <span>Rerun</span>
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
