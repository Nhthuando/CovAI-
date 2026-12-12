import { useState } from "react";
import {
  AlertOctagon,
  BookOpen,
  CheckCircle2,
  Download,
  History,
  Lock,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Square,
  Terminal,
} from "lucide-react";
import { Skeleton } from "../../common/Skeleton.jsx";
import SecurityScorePanel from "./SecurityScorePanel.jsx";
import SecurityFindingsPanel from "./SecurityFindingsPanel.jsx";
import SecurityHistoryPanel from "./SecurityHistoryPanel.jsx";
import SecurityRulesPanel from "./SecurityRulesPanel.jsx";
import { useSecurityScan } from "./useSecurityScan.js";

function SecurityLoadingSkeleton() {
  return (
    <div className="space-y-4" aria-label="Loading security scan report">
      <div className="grid grid-cols-1 lg:grid-cols-6 gap-3">
        <Skeleton className="lg:col-span-2 h-28 rounded-lg" />
        <Skeleton className="h-28 rounded-lg" />
        <Skeleton className="h-28 rounded-lg" />
        <Skeleton className="h-28 rounded-lg" />
        <Skeleton className="h-28 rounded-lg" />
      </div>
      <Skeleton className="h-10 w-full rounded-md" />
      <Skeleton className="h-44 w-full rounded-lg" />
    </div>
  );
}

export default function SecurityScanWorkspace({
  projectId,
  snapshotId = null,
  onOpenFile = null,
  canTrigger = true,
}) {
  const [includeAi, setIncludeAi] = useState(true);
  const [activeTab, setActiveTab] = useState("findings");
  const [showLogs, setShowLogs] = useState(false);

  const {
    report,
    history,
    rules,
    loading,
    historyLoading,
    rulesLoading,
    error,
    exportNotice,
    starting,
    canceling,
    exportingFormat,
    liveLogs,
    activeJobId,
    isScanActive,
    refresh,
    runScan,
    cancelActiveScan,
    exportReport,
    loadRules,
  } = useSecurityScan({ projectId, snapshotId });

  const latestJob = report?.latestJob || null;
  const summary = report?.summary || {
    total: 0,
    bySeverity: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 },
    byCategory: {},
    filesAffected: 0,
    filesScanned: null,
    score: 100,
    grade: "A",
    scannedAt: null,
  };
  const findings = report?.findings || [];
  const hasSnapshot = report?.hasSnapshot !== false;
  const latestLogMessage = liveLogs.length > 0 ? liveLogs[liveLogs.length - 1].message : "";

  return (
    <div className="h-full w-full overflow-y-auto bg-[var(--color-bg)] text-[var(--color-text)]">
      <div className="max-w-6xl mx-auto p-6 space-y-5">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[var(--color-border)] pb-4">
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] flex items-center justify-center text-[var(--color-danger)]">
              <ShieldAlert className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-base font-semibold tracking-tight text-[var(--color-text)]">
                Security Scan
              </h2>
              <p className="text-xs text-[var(--color-text-secondary)]">
                Static CWE/OWASP scanner and optional AI vulnerability review for the active snapshot
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {canTrigger && (
              <label className="inline-flex items-center gap-2 px-3 py-1.5 rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] hover:bg-[var(--color-surface-secondary)] text-xs text-[var(--color-text-secondary)] cursor-pointer select-none transition-colors duration-150">
                <input
                  type="checkbox"
                  checked={includeAi}
                  onChange={(e) => setIncludeAi(e.target.checked)}
                  disabled={starting || isScanActive}
                  className="accent-[var(--color-primary)]"
                />
                <Sparkles className="h-3.5 w-3.5 text-[var(--color-primary)]" />
                <span>Include AI Review</span>
              </label>
            )}

            <button
              type="button"
              onClick={() => void refresh()}
              disabled={!projectId || loading}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] hover:bg-[var(--color-surface-secondary)] text-xs font-medium text-[var(--color-text)] transition-colors duration-150 disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              Refresh
            </button>

            {projectId && hasSnapshot && (
              <div className="inline-flex items-center rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] overflow-hidden">
                <span className="px-2 py-1.5 text-[11px] font-mono text-[var(--color-text-muted)] border-r border-[var(--color-border)] flex items-center gap-1">
                  <Download className="h-3 w-3" />
                  Export
                </span>
                {["json", "csv", "markdown"].map((fmt) => (
                  <button
                    key={fmt}
                    type="button"
                    onClick={() => void exportReport(fmt)}
                    disabled={Boolean(exportingFormat)}
                    className="px-2 py-1.5 text-[11px] font-mono uppercase text-[var(--color-text-secondary)] hover:text-[var(--color-text)] hover:bg-[var(--color-surface-secondary)] transition-colors duration-150 disabled:opacity-50 cursor-pointer"
                  >
                    {fmt === "markdown" ? "MD" : fmt}
                  </button>
                ))}
              </div>
            )}

            {canTrigger && (
              <button
                type="button"
                onClick={() => void runScan({ includeAi })}
                disabled={!projectId || !hasSnapshot || starting || isScanActive}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-md bg-[var(--color-primary)] hover:bg-[var(--color-primary-hover)] active:scale-[0.98] text-xs font-semibold text-[var(--color-primary-foreground)] transition-colors duration-150 disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed"
              >
                <ShieldAlert className="h-3.5 w-3.5" />
                {isScanActive
                  ? `Scanning (${latestJob?.progress ?? 0}%)`
                  : starting
                    ? "Queueing..."
                    : "Run Security Scan"}
              </button>
            )}
          </div>
        </div>

        {/* Read-Only Collaborator Notice */}
        {!canTrigger && (
          <div className="rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-3.5 py-2 text-xs text-[var(--color-text-secondary)] flex items-center gap-2">
            <Lock className="h-3.5 w-3.5 text-[var(--color-text-muted)] shrink-0" />
            <span>
              Read-only project access: you can inspect security findings, scan history, and export reports.
            </span>
          </div>
        )}

        {/* Error / Export Confirmation Banner */}
        {error && (
          <div className="rounded-md border border-[var(--color-danger)]/40 bg-[var(--color-danger)]/10 px-4 py-2.5 text-xs text-[var(--color-danger)] flex items-center gap-2">
            <AlertOctagon className="h-4 w-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}
        {exportNotice && (
          <div className="rounded-md border border-[var(--color-success)]/40 bg-[var(--color-success)]/10 px-4 py-2 text-xs text-[var(--color-success)] flex items-center gap-2 font-mono">
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
            <span>{exportNotice}</span>
          </div>
        )}

        {/* Live Scan Banner */}
        {isScanActive && (
          <div className="rounded-lg border border-[var(--color-info)]/35 bg-[var(--color-info)]/10 px-4 py-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2.5 font-medium text-[var(--color-text)] min-w-0">
                <span className="relative flex h-2 w-2 shrink-0">
                  <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[var(--color-info)] opacity-75" />
                  <span className="relative inline-flex rounded-full h-2 w-2 bg-[var(--color-info)]" />
                </span>
                <span>Security scan in progress</span>
                <span className="font-mono text-[11px] text-[var(--color-text-secondary)] tabular-nums">
                  {latestJob?.progress ?? 0}%
                </span>
                {latestLogMessage && (
                  <span className="font-mono text-[11px] text-[var(--color-text-secondary)] truncate max-w-md">
                    · {latestLogMessage}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-2">
                {liveLogs.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowLogs((prev) => !prev)}
                    className="inline-flex items-center gap-1 px-2 py-1 rounded border border-[var(--color-border)] bg-[var(--color-surface)] text-[11px] font-mono text-[var(--color-text-secondary)] hover:text-[var(--color-text)] cursor-pointer"
                  >
                    <Terminal className="h-3 w-3" />
                    {showLogs ? "Hide logs" : `Logs (${liveLogs.length})`}
                  </button>
                )}
                {canTrigger && activeJobId && (
                  <button
                    type="button"
                    onClick={() => void cancelActiveScan()}
                    disabled={canceling}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded border border-[var(--color-danger)]/40 bg-[var(--color-surface)] hover:bg-[var(--color-danger)]/10 text-[11px] font-medium text-[var(--color-danger)] transition-colors duration-150 disabled:opacity-50 cursor-pointer"
                  >
                    <Square className="h-2.5 w-2.5" />
                    {canceling ? "Stopping..." : "Cancel"}
                  </button>
                )}
              </div>
            </div>

            <div className="h-1.5 w-full rounded-sm bg-[var(--color-surface-secondary)] overflow-hidden">
              <div
                className="h-full bg-[var(--color-info)] transition-all duration-300"
                style={{ width: `${Math.max(8, Math.min(100, latestJob?.progress || 10))}%` }}
              />
            </div>

            {showLogs && liveLogs.length > 0 && (
              <div className="rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] p-2.5 max-h-36 overflow-y-auto font-mono text-[11px] space-y-1">
                {liveLogs.map((entry) => (
                  <div key={entry.id} className="text-[var(--color-text-secondary)]">
                    <span className="text-[var(--color-text-muted)]">[{entry.level}] </span>
                    <span>{entry.message}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Latest Job Failed Banner */}
        {latestJob?.status === "FAILED" && latestJob?.errorMessage && (
          <div className="rounded-md border border-[var(--color-danger)]/35 bg-[var(--color-danger)]/10 px-4 py-2.5 text-xs text-[var(--color-danger)]">
            Last scan failed: {latestJob.errorMessage}
          </div>
        )}

        {/* Main Content */}
        {loading && !report ? (
          <SecurityLoadingSkeleton />
        ) : !projectId ? (
          <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-10 text-center text-xs text-[var(--color-text-secondary)]">
            Select or import a project to inspect security scan findings.
          </div>
        ) : (
          <div className="space-y-5">
            <SecurityScorePanel summary={summary} aiReview={report?.aiReview} />

            {/* Navigation Tabs: Findings vs Scan History */}
            <div className="flex items-center justify-between border-b border-[var(--color-border)]">
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setActiveTab("findings")}
                  className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium border-b-2 transition-colors duration-150 cursor-pointer ${
                    activeTab === "findings"
                      ? "border-[var(--color-primary)] text-[var(--color-text)]"
                      : "border-transparent text-[var(--color-text-secondary)] hover:text-[var(--color-text)]"
                  }`}
                >
                  <ShieldAlert className="h-3.5 w-3.5" />
                  <span>Findings</span>
                  <span className="px-1.5 py-0.2 rounded bg-[var(--color-surface-secondary)] font-mono text-[11px] tabular-nums">
                    {findings.length}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab("history")}
                  className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium border-b-2 transition-colors duration-150 cursor-pointer ${
                    activeTab === "history"
                      ? "border-[var(--color-primary)] text-[var(--color-text)]"
                      : "border-transparent text-[var(--color-text-secondary)] hover:text-[var(--color-text)]"
                  }`}
                >
                  <History className="h-3.5 w-3.5" />
                  <span>Scan History</span>
                  <span className="px-1.5 py-0.2 rounded bg-[var(--color-surface-secondary)] font-mono text-[11px] tabular-nums">
                    {history.length}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setActiveTab("rules");
                    void loadRules();
                  }}
                  className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium border-b-2 transition-colors duration-150 cursor-pointer ${
                    activeTab === "rules"
                      ? "border-[var(--color-primary)] text-[var(--color-text)]"
                      : "border-transparent text-[var(--color-text-secondary)] hover:text-[var(--color-text)]"
                  }`}
                >
                  <BookOpen className="h-3.5 w-3.5" />
                  <span>Rules Catalog</span>
                  {rules.length > 0 && (
                    <span className="px-1.5 py-0.2 rounded bg-[var(--color-surface-secondary)] font-mono text-[11px] tabular-nums">
                      {rules.length}
                    </span>
                  )}
                </button>
              </div>
            </div>

            {activeTab === "findings" ? (
              <SecurityFindingsPanel
                findings={findings}
                summary={summary}
                hasSnapshot={hasSnapshot}
                latestJob={latestJob}
                onOpenFile={onOpenFile}
              />
            ) : activeTab === "history" ? (
              <SecurityHistoryPanel history={history} loading={historyLoading} />
            ) : (
              <SecurityRulesPanel rules={rules} loading={rulesLoading} />
            )}
          </div>
        )}
      </div>
    </div>
  );
}
