import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { io } from "socket.io-client";
import {
  AlertOctagon,
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  Info,
  Loader2,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import {
  SOCKET_URL,
  attachSocketAuthRecovery,
  socketAuth,
} from "../../../lib/authSession.js";
import {
  getSecurityScanReportApi,
  triggerSecurityScanApi,
} from "../../../services/securityScan.service.js";

const SEVERITIES = ["ALL", "CRITICAL", "HIGH", "MEDIUM", "LOW"];

const SEVERITY_BADGE_STYLES = {
  CRITICAL:
    "border-rose-500/40 bg-rose-500/10 text-rose-400",
  HIGH:
    "border-amber-500/40 bg-amber-500/10 text-amber-400",
  MEDIUM:
    "border-sky-500/40 bg-sky-500/10 text-sky-400",
  LOW:
    "border-[var(--color-border-primary)] bg-[var(--color-bg-tertiary)] text-[var(--color-text-secondary)]",
};

const ACTIVE_JOB_STATUSES = new Set(["QUEUED", "RUNNING"]);

function formatDateTime(value) {
  if (!value) return "Never";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Unknown";
  return date.toLocaleString();
}

export default function SecurityScanWorkspace({
  projectId,
  snapshotId = null,
  onOpenFile = null,
  canTrigger = true,
}) {
  const [report, setReport] = useState(null);
  const [loading, setLoading] = useState(Boolean(projectId));
  const [error, setError] = useState("");
  const [starting, setStarting] = useState(false);
  const [includeAi, setIncludeAi] = useState(true);
  const [severityFilter, setSeverityFilter] = useState("ALL");
  const [searchQuery, setSearchQuery] = useState("");
  const [liveLog, setLiveLog] = useState("");
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadReport = useCallback(
    async ({ silent = false } = {}) => {
      if (!projectId) {
        setReport(null);
        setLoading(false);
        return;
      }
      if (!silent) setLoading(true);
      setError("");
      try {
        const data = await getSecurityScanReportApi(projectId, snapshotId);
        if (!mountedRef.current) return;
        setReport(data);
      } catch (err) {
        if (!mountedRef.current) return;
        setError(err?.message || "Failed to load security scan report");
      } finally {
        if (mountedRef.current && !silent) {
          setLoading(false);
        }
      }
    },
    [projectId, snapshotId],
  );

  useEffect(() => {
    let cancelled = false;
    if (!projectId) return undefined;
    getSecurityScanReportApi(projectId, snapshotId)
      .then((data) => {
        if (cancelled) return;
        setError("");
        setReport(data);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err?.message || "Failed to load security scan report");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, snapshotId]);

  const latestJob = report?.latestJob || null;
  const activeJobId =
    latestJob && ACTIVE_JOB_STATUSES.has(latestJob.status) ? latestJob.id : null;

  useEffect(() => {
    if (!projectId || !activeJobId) return undefined;

    const timer = setInterval(() => {
      void loadReport({ silent: true });
    }, 2500);

    const socket = io(SOCKET_URL, {
      auth: socketAuth,
      transports: ["websocket", "polling"],
    });
    attachSocketAuthRecovery(socket);

    const handleConnect = () => {
      socket.emit("join:project", projectId);
    };

    const handleJobLog = (payload) => {
      if (!payload || payload.jobId !== activeJobId) return;
      if (payload.message) {
        setLiveLog(String(payload.message));
      }
      if (
        typeof payload.message === "string" &&
        (payload.message.includes("Saved ") ||
          payload.message.includes("No security vulnerabilities") ||
          payload.message.includes("Scan process failed"))
      ) {
        void loadReport({ silent: true });
      }
    };

    const handleJobUpdated = (payload) => {
      if (!payload || payload.id !== activeJobId) return;
      if (!ACTIVE_JOB_STATUSES.has(payload.status)) {
        void loadReport({ silent: true });
      }
    };

    socket.on("connect", handleConnect);
    socket.on("job:log", handleJobLog);
    socket.on("job_updated", handleJobUpdated);
    if (socket.connected) {
      handleConnect();
    }

    return () => {
      clearInterval(timer);
      socket.off("connect", handleConnect);
      socket.off("job:log", handleJobLog);
      socket.off("job_updated", handleJobUpdated);
      socket.disconnect();
    };
  }, [projectId, activeJobId, loadReport]);

  const handleRunScan = async () => {
    if (!projectId || starting || activeJobId || !canTrigger) return;
    setStarting(true);
    setError("");
    setLiveLog("");
    try {
      await triggerSecurityScanApi(projectId, {
        snapshotId: report?.snapshotId || snapshotId,
        includeAi,
      });
      await loadReport({ silent: true });
    } catch (err) {
      setError(err?.message || "Failed to start security scan");
    } finally {
      if (mountedRef.current) {
        setStarting(false);
      }
    }
  };

  const summary = report?.summary || {
    total: 0,
    bySeverity: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 },
    filesAffected: 0,
    scannedAt: null,
  };

  const filteredFindings = useMemo(() => {
    const items = report?.findings || [];
    const term = searchQuery.trim().toLowerCase();
    return items.filter((item) => {
      if (severityFilter !== "ALL" && item.severity !== severityFilter) {
        return false;
      }
      if (!term) return true;
      return (
        String(item.type || "").toLowerCase().includes(term) ||
        String(item.file || "").toLowerCase().includes(term) ||
        String(item.description || "").toLowerCase().includes(term)
      );
    });
  }, [report?.findings, severityFilter, searchQuery]);

  const isRunning = Boolean(activeJobId) || starting;

  return (
    <div className="min-h-full bg-[var(--color-bg-primary)] text-[var(--color-text-primary)] p-5 md:p-6">
      <div className="max-w-6xl mx-auto space-y-5">
        {/* Header */}
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between pb-4 border-b border-[var(--color-border-primary)]">
          <div className="space-y-1">
            <div className="flex items-center gap-2.5">
              <div className="h-8 w-8 rounded-md border border-[var(--color-border-primary)] bg-[var(--color-bg-secondary)] flex items-center justify-center">
                <ShieldAlert className="h-4 w-4 text-rose-400" />
              </div>
              <div>
                <h1 className="text-lg font-semibold tracking-tight text-[var(--color-text-primary)]">
                  Security Scan
                </h1>
                <p className="text-xs text-[var(--color-text-secondary)]">
                  Static rule scanner and optional AI vulnerability review for the active snapshot
                </p>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <label className="inline-flex items-center gap-2 px-3 py-1.5 rounded-md border border-[var(--color-border-primary)] bg-[var(--color-bg-secondary)] text-xs text-[var(--color-text-secondary)] cursor-pointer select-none">
              <input
                type="checkbox"
                checked={includeAi}
                onChange={(e) => setIncludeAi(e.target.checked)}
                disabled={isRunning}
                className="accent-[var(--color-accent-primary)]"
              />
              <Sparkles className="h-3.5 w-3.5 text-[var(--color-accent-primary)]" />
              <span>Include AI Review</span>
            </label>

            <button
              type="button"
              onClick={() => void loadReport()}
              disabled={loading}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-[var(--color-border-primary)] bg-[var(--color-bg-secondary)] hover:bg-[var(--color-bg-tertiary)] text-xs font-medium text-[var(--color-text-primary)] transition-colors duration-150 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              Refresh
            </button>

            <button
              type="button"
              onClick={() => void handleRunScan()}
              disabled={!projectId || isRunning || !canTrigger}
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-md bg-[var(--color-accent-primary)] hover:opacity-90 text-xs font-semibold text-white transition-colors duration-150 active:scale-[0.98] disabled:opacity-50"
            >
              {isRunning ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <ShieldAlert className="h-3.5 w-3.5" />
              )}
              {isRunning ? "Scanning..." : "Run Security Scan"}
            </button>
          </div>
        </div>

        {/* Status / Error Banners */}
        {error && (
          <div className="rounded-md border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-xs text-rose-300 flex items-center gap-2">
            <AlertOctagon className="h-4 w-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {activeJobId && (
          <div className="rounded-md border border-[var(--color-accent-primary)]/40 bg-[var(--color-bg-secondary)] px-4 py-3 flex flex-col gap-1.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-center gap-2.5 text-xs">
              <span className="relative flex h-2.5 w-2.5">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
                <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-emerald-400" />
              </span>
              <span className="font-medium text-[var(--color-text-primary)]">
                Security scan {latestJob?.status === "QUEUED" ? "queued" : "running"}
              </span>
              {liveLog && (
                <span className="text-[var(--color-text-secondary)] truncate max-w-md font-mono">
                  {liveLog}
                </span>
              )}
            </div>
            <span className="font-mono text-xs tabular-nums text-[var(--color-text-secondary)]">
              {latestJob?.progress ?? 0}%
            </span>
          </div>
        )}

        {latestJob?.status === "FAILED" && latestJob?.errorMessage && (
          <div className="rounded-md border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-xs text-rose-300">
            Last scan failed: <span className="font-mono">{latestJob.errorMessage}</span>
          </div>
        )}

        {/* KPI Cards */}
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
          <div className="rounded-lg border border-[var(--color-border-primary)] bg-[var(--color-bg-secondary)] p-3.5">
            <div className="text-[11px] uppercase tracking-wider text-[var(--color-text-secondary)]">
              Total Findings
            </div>
            <div className="mt-1 text-2xl font-semibold font-mono tabular-nums text-[var(--color-text-primary)]">
              {summary.total}
            </div>
          </div>
          <div className="rounded-lg border border-[var(--color-border-primary)] bg-[var(--color-bg-secondary)] p-3.5">
            <div className="text-[11px] uppercase tracking-wider text-rose-400">
              Critical
            </div>
            <div className="mt-1 text-2xl font-semibold font-mono tabular-nums text-rose-400">
              {summary.bySeverity?.CRITICAL || 0}
            </div>
          </div>
          <div className="rounded-lg border border-[var(--color-border-primary)] bg-[var(--color-bg-secondary)] p-3.5">
            <div className="text-[11px] uppercase tracking-wider text-amber-400">
              High
            </div>
            <div className="mt-1 text-2xl font-semibold font-mono tabular-nums text-amber-400">
              {summary.bySeverity?.HIGH || 0}
            </div>
          </div>
          <div className="rounded-lg border border-[var(--color-border-primary)] bg-[var(--color-bg-secondary)] p-3.5">
            <div className="text-[11px] uppercase tracking-wider text-sky-400">
              Medium / Low
            </div>
            <div className="mt-1 text-2xl font-semibold font-mono tabular-nums text-sky-400">
              {(summary.bySeverity?.MEDIUM || 0) + (summary.bySeverity?.LOW || 0)}
            </div>
          </div>
          <div className="rounded-lg border border-[var(--color-border-primary)] bg-[var(--color-bg-secondary)] p-3.5">
            <div className="text-[11px] uppercase tracking-wider text-[var(--color-text-secondary)]">
              Files Affected
            </div>
            <div className="mt-1 text-2xl font-semibold font-mono tabular-nums text-[var(--color-text-primary)]">
              {summary.filesAffected || 0}
            </div>
            <div className="mt-0.5 text-[11px] font-mono text-[var(--color-text-muted)] truncate">
              Last scan: {formatDateTime(summary.scannedAt)}
            </div>
          </div>
        </div>

        {/* Filter Bar */}
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-wrap items-center gap-1.5">
            {SEVERITIES.map((sev) => {
              const count =
                sev === "ALL" ? summary.total : summary.bySeverity?.[sev] || 0;
              const active = severityFilter === sev;
              return (
                <button
                  key={sev}
                  type="button"
                  onClick={() => setSeverityFilter(sev)}
                  className={`px-2.5 py-1 rounded-md border text-xs font-mono tabular-nums transition-colors duration-150 ${
                    active
                      ? "border-[var(--color-accent-primary)] bg-[var(--color-bg-tertiary)] text-[var(--color-text-primary)]"
                      : "border-[var(--color-border-primary)] bg-[var(--color-bg-secondary)] text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)]"
                  }`}
                >
                  {sev} ({count})
                </button>
              );
            })}
          </div>

          <div className="relative w-full sm:w-72">
            <Search className="h-3.5 w-3.5 text-[var(--color-text-muted)] absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter by file, rule, or message..."
              className="w-full pl-8 pr-3 py-1.5 rounded-md border border-[var(--color-border-primary)] bg-[var(--color-bg-secondary)] text-xs text-[var(--color-text-primary)] placeholder:text-[var(--color-text-muted)] focus:outline-none focus:border-[var(--color-accent-primary)]"
            />
          </div>
        </div>

        {/* Findings List */}
        {loading && !report ? (
          <div className="rounded-lg border border-[var(--color-border-primary)] bg-[var(--color-bg-secondary)] p-10 text-center text-xs text-[var(--color-text-secondary)] flex items-center justify-center gap-2">
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading security report...
          </div>
        ) : !projectId ? (
          <div className="rounded-lg border border-[var(--color-border-primary)] bg-[var(--color-bg-secondary)] p-10 text-center text-xs text-[var(--color-text-secondary)]">
            Select or import a project to inspect security scan findings.
          </div>
        ) : filteredFindings.length === 0 ? (
          <div className="rounded-lg border border-[var(--color-border-primary)] bg-[var(--color-bg-secondary)] p-10 text-center space-y-2">
            <ShieldCheck className="h-8 w-8 mx-auto text-emerald-400" />
            <div className="text-sm font-medium text-[var(--color-text-primary)]">
              {summary.total === 0
                ? latestJob
                  ? "No security vulnerabilities detected"
                  : "No security scan executed yet"
                : "No findings match the active filter"}
            </div>
            <div className="text-xs text-[var(--color-text-secondary)]">
              {summary.total === 0 && !latestJob
                ? 'Click "Run Security Scan" to inspect this snapshot for secrets, injection sinks, and unsafe dependencies.'
                : summary.total === 0
                  ? "All static rules passed on the scanned snapshot files."
                  : "Try clearing the search box or switching severity filters."}
            </div>
          </div>
        ) : (
          <div className="rounded-lg border border-[var(--color-border-primary)] bg-[var(--color-bg-secondary)] divide-y divide-[var(--color-border-primary)] overflow-hidden">
            {filteredFindings.map((finding) => {
              const sevStyle =
                SEVERITY_BADGE_STYLES[finding.severity] || SEVERITY_BADGE_STYLES.LOW;
              const SevIcon =
                finding.severity === "CRITICAL"
                  ? AlertOctagon
                  : finding.severity === "HIGH"
                    ? AlertTriangle
                    : finding.severity === "MEDIUM"
                      ? Info
                      : CheckCircle2;

              return (
                <div
                  key={finding.id}
                  className="p-4 hover:bg-[var(--color-bg-tertiary)]/50 transition-colors duration-150 space-y-2"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] font-mono font-semibold ${sevStyle}`}
                      >
                        <SevIcon className="h-3 w-3" />
                        {finding.severity}
                      </span>
                      <span className="font-mono text-xs font-semibold text-[var(--color-text-primary)]">
                        {finding.type}
                      </span>
                    </div>

                    <button
                      type="button"
                      onClick={() => onOpenFile?.(finding.file, finding.line || null)}
                      disabled={!onOpenFile || !finding.file}
                      className="inline-flex items-center gap-1.5 font-mono text-xs text-[var(--color-accent-primary)] hover:underline disabled:no-underline disabled:text-[var(--color-text-secondary)]"
                      title={onOpenFile ? "Open file in editor" : finding.file}
                    >
                      <span>
                        {finding.file}
                        {finding.line ? `:${finding.line}` : ""}
                      </span>
                      {onOpenFile && finding.file && (
                        <ExternalLink className="h-3 w-3" />
                      )}
                    </button>
                  </div>

                  <p className="text-xs leading-relaxed text-[var(--color-text-secondary)]">
                    {finding.description}
                  </p>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
