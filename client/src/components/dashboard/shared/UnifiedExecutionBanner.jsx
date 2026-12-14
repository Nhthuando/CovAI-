import React, { useEffect, useRef, useState } from "react";
import { CheckCircle2, ChevronRight, Clock, Loader2, Terminal } from "lucide-react";
import { getJobDetailApi } from "../../../services/job.service.js";

function formatElapsedSeconds(totalSeconds) {
  const safe = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function resolveLogToneClass(entry) {
  const level = String(entry?.level || "").toUpperCase();
  const text =
    typeof entry === "string"
      ? entry
      : typeof entry?.message === "string"
        ? entry.message
        : JSON.stringify(entry?.message ?? "");
  if (level === "ERROR" || /\b(?:ERROR|FAILED|FAIL|FATAL|Exception)\b/.test(text)) {
    return "text-[var(--color-danger)]";
  }
  if (level === "WARN" || level === "WARNING" || /\bWARN(?:ING)?\b/.test(text)) {
    return "text-[var(--color-warning)]";
  }
  if (/\b(?:PASSED|SUCCEEDED|SUCCESS|100%)\b/.test(text)) {
    return "text-[var(--color-success)]";
  }
  return "text-[var(--color-text-secondary)]";
}

function extractLogText(entry) {
  if (typeof entry === "string") return entry;
  if (typeof entry?.message === "string") return entry.message;
  if (entry?.message !== undefined) return JSON.stringify(entry.message);
  return String(entry ?? "");
}

/**
 * Unified Sleek Industrial execution & generation progress banner with
 * theme-aware collapsible Live Console Logs across Unit, Integration, and System Test.
 */
export default function UnifiedExecutionBanner({
  title = "Processing Task...",
  subtitle = "",
  progress = 0,
  jobId = null,
  startedAt = null,
  elapsedText = null,
  logs = null,
  defaultShowLogs = false,
  showLogs: controlledShowLogs,
  onToggleLogs = null,
  steps = null,
  activeJobStatus = "RUNNING",
  onCancel = null,
  isCanceling = false,
  cancelLabel = "Cancel",
  extraActions = null,
}) {
  const [internalShowLogs, setInternalShowLogs] = useState(defaultShowLogs);
  const [now, setNow] = useState(() => Date.now());
  const [mountedAt] = useState(() => Date.now());
  const [fetchedLogs, setFetchedLogs] = useState([]);
  const [fetchedStartedAt, setFetchedStartedAt] = useState(null);
  const logsEndRef = useRef(null);

  const isLogsVisible =
    typeof controlledShowLogs === "boolean" ? controlledShowLogs : internalShowLogs;

  const handleToggleLogs = () => {
    if (typeof onToggleLogs === "function") {
      onToggleLogs(!isLogsVisible);
    } else {
      setInternalShowLogs((prev) => !prev);
    }
  };

  useEffect(() => {
    if (elapsedText) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [elapsedText]);

  const shouldPollJobLogs = Boolean(jobId) && !Array.isArray(logs);
  useEffect(() => {
    if (!shouldPollJobLogs) return undefined;
    let active = true;
    const pullLogs = async () => {
      try {
        const res = await getJobDetailApi(jobId, { includeLogs: true });
        if (!active) return;
        const job = res?.job || res?.data?.job || res?.data || null;
        if (Array.isArray(job?.logs)) {
          setFetchedLogs(job.logs);
        }
        if (job?.startedAt || job?.createdAt) {
          setFetchedStartedAt(job.startedAt || job.createdAt);
        }
      } catch {
        // Non-fatal background log poll
      }
    };
    pullLogs();
    const interval = setInterval(pullLogs, 1500);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [jobId, shouldPollJobLogs]);

  const effectiveLogs = Array.isArray(logs) ? logs : fetchedLogs;

  useEffect(() => {
    if (isLogsVisible && logsEndRef.current) {
      logsEndRef.current.scrollIntoView({ block: "nearest" });
    }
  }, [isLogsVisible, effectiveLogs.length]);

  const clampedPct = Math.max(4, Math.min(100, Math.round(Number(progress) || 0)));
  const resolvedDuration = (() => {
    if (elapsedText) return elapsedText;
    const rawStart = startedAt || fetchedStartedAt;
    const parsedStart = rawStart ? new Date(rawStart).getTime() : mountedAt;
    const base = Number.isFinite(parsedStart) ? parsedStart : mountedAt;
    return formatElapsedSeconds((now - base) / 1000);
  })();

  return (
    <div
      role="status"
      aria-live="polite"
      className="w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] overflow-hidden no-print"
    >
      <div className="px-4 py-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0 flex-1">
          <div className="w-7 h-7 rounded-md bg-[var(--color-surface-secondary)] border border-[var(--color-border)] text-[var(--color-primary)] flex items-center justify-center shrink-0">
            <Loader2 size={14} className="animate-spin" aria-hidden="true" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold text-[var(--color-text)] truncate">
                {title}
              </span>
              {jobId && (
                <span className="px-1.5 py-0.5 rounded text-[10px] font-mono tabular-nums bg-[var(--color-surface-secondary)] text-[var(--color-text-muted)] border border-[var(--color-border)] shrink-0">
                  #{String(jobId).slice(0, 8)}
                </span>
              )}
            </div>
            <div className="text-[11px] font-mono tabular-nums text-[var(--color-text-secondary)] truncate mt-0.5">
              {subtitle || "Processing..."} ({clampedPct}%)
            </div>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <span
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-[var(--color-surface-secondary)] border border-[var(--color-border)] font-mono tabular-nums text-[11px] text-[var(--color-text-muted)]"
            aria-live="off"
          >
            <Clock size={11} aria-hidden="true" />
            <span>{resolvedDuration}</span>
          </span>

          {extraActions}

          <button
            type="button"
            onClick={handleToggleLogs}
            className="px-2.5 py-1 rounded-md border border-[var(--color-border)] bg-[var(--color-surface-secondary)] hover:bg-[var(--color-surface-muted)] text-[11px] font-medium text-[var(--color-text-secondary)] hover:text-[var(--color-text)] transition-colors duration-150 active:scale-[0.98] inline-flex items-center gap-1.5 cursor-pointer"
          >
            <Terminal size={11} aria-hidden="true" />
            <span className="font-mono tabular-nums">
              {isLogsVisible
                ? "Hide logs"
                : `View logs (${effectiveLogs.length})`}
            </span>
          </button>

          {typeof onCancel === "function" && (
            <button
              type="button"
              disabled={isCanceling}
              onClick={onCancel}
              className="px-2.5 py-1 rounded-md border border-[var(--color-danger)]/30 bg-[var(--color-danger)]/10 hover:bg-[var(--color-danger)]/15 text-[11px] font-medium text-[var(--color-danger)] transition-colors duration-150 active:scale-[0.98] cursor-pointer disabled:opacity-50"
            >
              {isCanceling ? "Canceling..." : cancelLabel}
            </button>
          )}
        </div>
      </div>

      {/* Crisp 1.5px Progress Bar */}
      <div
        className="h-1.5 bg-[var(--color-surface-secondary)] border-t border-[var(--color-border)] overflow-hidden"
        aria-hidden="true"
      >
        <div
          className="h-full bg-[var(--color-primary)] transition-[width] duration-300"
          style={{ width: `${clampedPct}%` }}
        />
      </div>

      {/* Optional Stepper Row */}
      {Array.isArray(steps) && steps.length > 0 && (
        <div className="px-4 py-2.5 border-t border-[var(--color-border)] bg-[var(--color-bg)]/40 flex flex-wrap items-center gap-2 sm:gap-3">
          {steps.map((st, i, arr) => {
            const isCurrent =
              !st.done &&
              activeJobStatus !== "FAILED" &&
              activeJobStatus !== "CANCELED" &&
              (i === 0 || arr[i - 1].done);
            return (
              <React.Fragment key={`${st.label}-${i}`}>
                <div className="flex items-center gap-1.5 font-mono text-[11px]">
                  <span
                    className={`w-5 h-5 rounded-md flex items-center justify-center text-[10px] font-semibold transition-colors ${
                      st.done
                        ? "bg-[var(--color-text)] text-[var(--color-bg)] border border-transparent"
                        : isCurrent
                          ? "bg-[var(--color-surface-secondary)] text-[var(--color-text)] border border-[var(--color-border-strong)]"
                          : "bg-[var(--color-surface)] text-[var(--color-text-muted)] border border-[var(--color-border)]"
                    }`}
                  >
                    {st.done ? (
                      <CheckCircle2 size={12} />
                    ) : isCurrent ? (
                      <Loader2 size={11} className="animate-spin" />
                    ) : (
                      i + 1
                    )}
                  </span>
                  <span
                    className={
                      st.done || isCurrent
                        ? "font-semibold text-[var(--color-text)]"
                        : "text-[var(--color-text-muted)]"
                    }
                  >
                    {st.label}
                  </span>
                </div>
                {i < arr.length - 1 && (
                  <ChevronRight
                    size={12}
                    className="text-[var(--color-border-strong)] shrink-0 hidden sm:inline"
                  />
                )}
              </React.Fragment>
            );
          })}
        </div>
      )}

      {/* Theme-Aware Collapsible Live Console Output */}
      {isLogsVisible && (
        <div className="p-3 border-t border-[var(--color-border)] bg-[var(--color-surface-secondary)]">
          <div className="rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] p-2.5 font-mono text-[11px] max-h-48 overflow-y-auto custom-scrollbar space-y-0.5">
            {effectiveLogs.length === 0 ? (
              <div className="text-[var(--color-text-muted)] py-1 px-1">
                Waiting for execution log events...
              </div>
            ) : (
              effectiveLogs.slice(-80).map((entry, idx) => {
                const startIndex = Math.max(0, effectiveLogs.length - 80);
                const lineNum = startIndex + idx + 1;
                return (
                  <div
                    key={entry?.id || `${lineNum}-${idx}`}
                    className="leading-relaxed hover:bg-[var(--color-surface-secondary)] px-1.5 py-0.5 rounded flex items-start gap-2.5"
                  >
                    <span className="text-[var(--color-text-muted)] select-none text-[10px] tabular-nums w-6 shrink-0 text-right">
                      {lineNum}
                    </span>
                    <span className={`${resolveLogToneClass(entry)} break-all`}>
                      {extractLogText(entry)}
                    </span>
                  </div>
                );
              })
            )}
            <div ref={logsEndRef} />
          </div>
        </div>
      )}
    </div>
  );
}
