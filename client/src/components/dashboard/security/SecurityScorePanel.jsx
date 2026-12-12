import { AlertCircle, CheckCircle2, Sparkles } from "lucide-react";
import { GRADE_META, formatDateTime } from "./securityScanUtils.js";

export default function SecurityScorePanel({ summary, aiReview }) {
  const bySeverity = summary?.bySeverity || {
    CRITICAL: 0,
    HIGH: 0,
    MEDIUM: 0,
    LOW: 0,
  };
  const score = typeof summary?.score === "number" ? summary.score : 100;
  const grade = summary?.grade || "A";
  const gradeMeta = GRADE_META[grade] || GRADE_META.A;
  const categories = Object.entries(summary?.byCategory || {});

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 lg:grid-cols-6 gap-3">
        {/* Security Score Card */}
        <div className="lg:col-span-2 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-4 flex flex-col justify-between gap-3">
          <div className="flex items-start justify-between gap-2">
            <div>
              <div className="text-[11px] font-mono uppercase tracking-wider text-[var(--color-text-muted)]">
                Security Posture
              </div>
              <div className="mt-1 flex items-baseline gap-2">
                <span className="text-2xl font-mono font-bold tabular-nums text-[var(--color-text)]">
                  {score}
                </span>
                <span className="text-xs font-mono text-[var(--color-text-muted)]">
                  / 100
                </span>
              </div>
            </div>
            <span
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-xs font-mono font-semibold ${gradeMeta.className}`}
            >
              <span>Grade {grade}</span>
              <span className="opacity-75">· {gradeMeta.label}</span>
            </span>
          </div>

          <div className="space-y-1.5">
            <div className="h-1.5 w-full rounded-sm bg-[var(--color-surface-secondary)] overflow-hidden">
              <div
                className={`h-full transition-all duration-300 ${gradeMeta.barClass}`}
                style={{ width: `${Math.max(4, Math.min(100, score))}%` }}
              />
            </div>
            <div className="flex items-center justify-between text-[11px] font-mono text-[var(--color-text-muted)] tabular-nums">
              <span>Last scan: {formatDateTime(summary?.scannedAt)}</span>
              {typeof summary?.filesScanned === "number" && (
                <span>
                  {summary.filesTruncated && typeof summary?.totalEligibleFiles === "number"
                    ? `${summary.filesScanned}/${summary.totalEligibleFiles} files`
                    : `${summary.filesScanned} scanned`}
                </span>
              )}
            </div>
          </div>
        </div>

        {/* Severity & File KPIs */}
        <div className="lg:col-span-4 grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-4">
            <div className="text-[11px] font-mono uppercase tracking-wider text-[var(--color-text-muted)]">
              Total Findings
            </div>
            <div className="mt-1.5 text-2xl font-mono font-semibold tabular-nums text-[var(--color-text)]">
              {summary?.total ?? 0}
            </div>
            <div className="mt-1 text-[11px] font-mono text-[var(--color-text-muted)] tabular-nums">
              {summary?.filesAffected ?? 0} file(s) affected
            </div>
          </div>

          <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-4">
            <div className="text-[11px] font-mono uppercase tracking-wider text-[var(--color-text-muted)]">
              Critical
            </div>
            <div className="mt-1.5 text-2xl font-mono font-semibold tabular-nums text-[var(--color-danger)]">
              {bySeverity.CRITICAL ?? 0}
            </div>
            <div className="mt-1 text-[11px] text-[var(--color-text-muted)]">
              Immediate remediation
            </div>
          </div>

          <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-4">
            <div className="text-[11px] font-mono uppercase tracking-wider text-[var(--color-text-muted)]">
              High
            </div>
            <div className="mt-1.5 text-2xl font-mono font-semibold tabular-nums text-[var(--color-warning)]">
              {bySeverity.HIGH ?? 0}
            </div>
            <div className="mt-1 text-[11px] text-[var(--color-text-muted)]">
              Exploitable risk
            </div>
          </div>

          <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-4">
            <div className="text-[11px] font-mono uppercase tracking-wider text-[var(--color-text-muted)]">
              Medium / Low
            </div>
            <div className="mt-1.5 text-2xl font-mono font-semibold tabular-nums text-[var(--color-info)]">
              {(bySeverity.MEDIUM ?? 0) + (bySeverity.LOW ?? 0)}
            </div>
            <div className="mt-1 text-[11px] font-mono text-[var(--color-text-muted)] tabular-nums">
              {bySeverity.MEDIUM ?? 0}M · {bySeverity.LOW ?? 0}L
            </div>
          </div>
        </div>
      </div>

      {/* AI Review Status & Category Strip */}
      {(aiReview || categories.length > 0) && (
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
          {aiReview ? (
            <div className="flex items-center gap-2 min-w-0">
              {aiReview.status === "FAILED" ||
              aiReview.status === "QUOTA_EXCEEDED" ||
              aiReview.status === "PARSE_EMPTY" ? (
                <AlertCircle className="h-3.5 w-3.5 text-[var(--color-warning)] shrink-0" />
              ) : aiReview.enabled ? (
                <Sparkles className="h-3.5 w-3.5 text-[var(--color-primary)] shrink-0" />
              ) : (
                <CheckCircle2 className="h-3.5 w-3.5 text-[var(--color-text-muted)] shrink-0" />
              )}
              <span className="text-[var(--color-text-secondary)] truncate">
                {aiReview.enabled
                  ? aiReview.status === "COMPLETED"
                    ? `AI security review analyzed ${aiReview.filesReviewed || 0} high-risk file(s).`
                    : aiReview.status === "QUOTA_EXCEEDED"
                      ? `AI review quota reached (${aiReview.error || "429"}); showing static findings.`
                      : aiReview.status === "FAILED"
                        ? `AI review unavailable (${aiReview.error || "error"}); showing static findings.`
                        : aiReview.status === "PARSE_EMPTY"
                          ? `AI review returned an unreadable response across ${aiReview.filesReviewed || 0} file(s); showing static findings.`
                          : aiReview.status === "SKIPPED"
                            ? "AI review skipped (no eligible source files selected)."
                            : `AI review finished (${aiReview.status}).`
                  : "Static-only scan mode (AI review disabled)."}
                {typeof summary?.localCount === "number" && (
                  <span className="ml-2 font-mono text-[11px] text-[var(--color-text-muted)] tabular-nums">
                    (Static: {summary.localCount} · AI: {summary.aiCount ?? 0})
                  </span>
                )}
              </span>
            </div>
          ) : (
            <div />
          )}

          {categories.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {categories.slice(0, 5).map(([cat, count]) => (
                <span
                  key={cat}
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-[var(--color-border)] bg-[var(--color-surface-secondary)] text-[11px] font-mono text-[var(--color-text-secondary)] tabular-nums"
                >
                  <span>{cat}</span>
                  <span className="font-semibold text-[var(--color-text)]">{count}</span>
                </span>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
