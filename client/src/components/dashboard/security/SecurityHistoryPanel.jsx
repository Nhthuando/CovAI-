import { Clock, History, Loader2, ShieldAlert, Sparkles } from "lucide-react";
import { GRADE_META, formatDateTime, formatDuration } from "./securityScanUtils.js";

const STATUS_BADGE = {
  SUCCESS:
    "border-[var(--color-success)]/35 bg-[var(--color-success)]/10 text-[var(--color-success)]",
  FAILED:
    "border-[var(--color-danger)]/35 bg-[var(--color-danger)]/10 text-[var(--color-danger)]",
  CANCELED:
    "border-[var(--color-border-strong)] bg-[var(--color-surface-secondary)] text-[var(--color-text-secondary)]",
  RUNNING:
    "border-[var(--color-info)]/35 bg-[var(--color-info)]/10 text-[var(--color-info)]",
  QUEUED:
    "border-[var(--color-warning)]/35 bg-[var(--color-warning)]/10 text-[var(--color-warning)]",
};

export default function SecurityHistoryPanel({ history = [], loading = false }) {
  if (loading && history.length === 0) {
    return (
      <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-8 flex items-center justify-center gap-2 text-xs text-[var(--color-text-secondary)]">
        <Loader2 className="h-4 w-4 animate-spin" />
        Loading scan history...
      </div>
    );
  }

  if (history.length === 0) {
    return (
      <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-10 text-center space-y-2">
        <History className="h-7 w-7 mx-auto text-[var(--color-text-muted)]" />
        <div className="text-sm font-medium text-[var(--color-text)]">
          No previous security scan runs
        </div>
        <div className="text-xs text-[var(--color-text-secondary)]">
          Run history appears here once SECURITY_ANALYSIS jobs execute on this project.
        </div>
      </div>
    );
  }

  return (
    <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] overflow-hidden">
      <div className="overflow-x-auto">
        <table className="w-full text-left border-collapse text-xs">
          <thead>
            <tr className="border-b border-[var(--color-border)] bg-[var(--color-surface-secondary)] text-[11px] font-mono uppercase tracking-wider text-[var(--color-text-muted)]">
              <th className="py-2.5 px-4 font-medium">Run / Status</th>
              <th className="py-2.5 px-4 font-medium">Score</th>
              <th className="py-2.5 px-4 font-medium">Findings</th>
              <th className="py-2.5 px-4 font-medium">Mode</th>
              <th className="py-2.5 px-4 font-medium">Duration</th>
              <th className="py-2.5 px-4 font-medium">Started</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--color-border)]">
            {history.map((run) => {
              const statusClass = STATUS_BADGE[run.status] || STATUS_BADGE.CANCELED;
              const gradeMeta = run.grade ? GRADE_META[run.grade] : null;
              return (
                <tr
                  key={run.id}
                  className="hover:bg-[var(--color-surface-secondary)]/50 transition-colors duration-150"
                >
                  <td className="py-2.5 px-4">
                    <div className="flex items-center gap-2">
                      <span
                        className={`inline-flex items-center px-2 py-0.5 rounded border text-[11px] font-mono font-medium ${statusClass}`}
                      >
                        {run.status}
                      </span>
                      <span className="font-mono text-[11px] text-[var(--color-text-muted)]">
                        #{String(run.id).slice(-6)}
                      </span>
                    </div>
                    {run.errorMessage && (
                      <div className="mt-1 text-[11px] text-[var(--color-danger)] truncate max-w-xs">
                        {run.errorMessage}
                      </div>
                    )}
                  </td>
                  <td className="py-2.5 px-4 font-mono tabular-nums">
                    {typeof run.score === "number" ? (
                      <div className="flex items-center gap-1.5">
                        <span className="font-semibold text-[var(--color-text)]">
                          {run.score}/100
                        </span>
                        {gradeMeta && (
                          <span
                            className={`px-1.5 py-0.5 rounded border text-[10px] font-semibold ${gradeMeta.className}`}
                          >
                            {run.grade}
                          </span>
                        )}
                      </div>
                    ) : (
                      <span className="text-[var(--color-text-muted)]">—</span>
                    )}
                  </td>
                  <td className="py-2.5 px-4 font-mono tabular-nums text-[var(--color-text)]">
                    {typeof run.totalFindings === "number" ? (
                      <span>
                        {run.totalFindings}
                        {typeof run.filesScanned === "number" && (
                          <span className="text-[var(--color-text-muted)]">
                            {" "}
                            / {run.filesScanned} files
                          </span>
                        )}
                      </span>
                    ) : (
                      <span className="text-[var(--color-text-muted)]">—</span>
                    )}
                  </td>
                  <td className="py-2.5 px-4">
                    {run.includeAi ? (
                      <span className="inline-flex items-center gap-1 text-[11px] font-mono text-[var(--color-primary)]">
                        <Sparkles className="h-3 w-3" />
                        Static + AI
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1 text-[11px] font-mono text-[var(--color-text-secondary)]">
                        <ShieldAlert className="h-3 w-3" />
                        Static only
                      </span>
                    )}
                  </td>
                  <td className="py-2.5 px-4 font-mono tabular-nums text-[var(--color-text-secondary)]">
                    <span className="inline-flex items-center gap-1">
                      <Clock className="h-3 w-3 text-[var(--color-text-muted)]" />
                      {formatDuration(run.startedAt, run.finishedAt, run.durationMs)}
                    </span>
                  </td>
                  <td className="py-2.5 px-4 font-mono text-[11px] text-[var(--color-text-muted)]">
                    {formatDateTime(run.startedAt || run.createdAt)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
