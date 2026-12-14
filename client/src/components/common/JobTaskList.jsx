import { useState, useMemo, useEffect, useRef } from "react";
import { io } from "socket.io-client";
import {
  X,
  Loader2,
  CheckCircle2,
  XCircle,
  Clock,
  Ban,
  Search,
  Terminal,
  AlertCircle,
  ListOrdered,
  ChevronDown,
  ChevronUp,
  Pause,
  Play,
  Copy,
  Check,
} from "lucide-react";
import {
  JOB_DOMAIN_BADGES,
  JOB_DOMAIN_TABS,
  getJobTypeMeta,
} from "../../lib/floatingJobQueuePrefs.js";
import {
  cancelJobApi,
  pauseJobApi,
  resumeJobApi,
  getJobDetailApi,
} from "../../services/job.service.js";
import { useToast } from "../dashboard/ToastContext.jsx";
import {
  SOCKET_URL,
  attachSocketAuthRecovery,
  socketAuth,
} from "../../lib/authSession.js";
import { useAuth } from "../../hooks/useAuth.js";
import { stripAnsi } from "../../utils/stripAnsi.js";

const ACTIVE_STATUSES = new Set(["QUEUED", "RUNNING"]);
const VISIBLE_ACTIVE_STATUSES = new Set(["QUEUED", "RUNNING", "PAUSED"]);

const STATUS_BADGE = {
  QUEUED: {
    label: "Queued",
    textClass: "text-[var(--color-text-muted)]",
    dotClass: "bg-[var(--color-text-muted)]",
    iconClass: "text-[var(--color-text-muted)]",
    icon: Clock,
  },
  RUNNING: {
    label: "Running",
    textClass: "text-[var(--color-text)]",
    dotClass: "bg-[var(--color-text)]",
    iconClass: "text-[var(--color-text)]",
    icon: Loader2,
  },
  SUCCESS: {
    label: "Completed",
    textClass: "text-[var(--color-text-secondary)]",
    dotClass: "bg-emerald-500/70",
    iconClass: "text-[var(--color-text-secondary)]",
    icon: CheckCircle2,
  },
  PARTIAL: {
    label: "Partial",
    textClass: "text-[var(--color-warning)]",
    dotClass: "bg-[var(--color-warning)]",
    iconClass: "text-[var(--color-warning)]",
    icon: AlertCircle,
  },
  FAILED: {
    label: "Failed",
    textClass: "text-[var(--color-danger)]",
    dotClass: "bg-[var(--color-danger)]",
    iconClass: "text-[var(--color-danger)]",
    icon: XCircle,
  },
  CANCELED: {
    label: "Canceled",
    textClass: "text-[var(--color-text-muted)]",
    dotClass: "bg-[var(--color-border-strong)]",
    iconClass: "text-[var(--color-text-muted)]",
    icon: Ban,
  },
  PAUSED: {
    label: "Paused",
    textClass: "text-[var(--color-warning)]",
    dotClass: "bg-[var(--color-warning)]",
    iconClass: "text-[var(--color-warning)]",
    icon: Pause,
  },
};

function formatTimeAgo(dateStr) {
  if (!dateStr) return "—";
  const ts = new Date(dateStr).getTime();
  if (Number.isNaN(ts)) return "—";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return new Date(ts).toLocaleDateString();
}

export function formatDurationMs(ms, { roundSeconds = false } = {}) {
  const secs = Math.max(0, ms / 1000);
  if (secs < 60) {
    return roundSeconds ? `${Math.round(secs)}s` : `${secs.toFixed(1)}s`;
  }
  const mins = Math.floor(secs / 60);
  const remSecs = Math.round(secs % 60);
  if (mins < 60) return `${mins}m ${remSecs}s`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hrs}h ${remMins}m`;
}

function formatDuration(job) {
  if (typeof job?.computeTimeMs === "number" && job.computeTimeMs > 0) {
    return formatDurationMs(job.computeTimeMs);
  }
  const start = job?.startedAt ? new Date(job.startedAt).getTime() : null;
  const endRaw = job?.finishedAt || job?.completedAt;
  const end = endRaw ? new Date(endRaw).getTime() : ACTIVE_STATUSES.has(job?.status) ? Date.now() : null;
  if (!start || !end || Number.isNaN(start) || Number.isNaN(end)) return "—";
  return formatDurationMs(end - start);
}

function formatEta(job) {
  if (!ACTIVE_STATUSES.has(job?.status)) return null;
  const etaDate = job?.estimatedFinishAt ? new Date(job.estimatedFinishAt) : null;
  const hasValidEtaDate = Boolean(etaDate && !Number.isNaN(etaDate.getTime()));

  let remainingMs = null;
  if (typeof job?.estimatedRemainingMs === "number" && Number.isFinite(job.estimatedRemainingMs)) {
    remainingMs = Math.max(0, job.estimatedRemainingMs);
  } else if (hasValidEtaDate) {
    remainingMs = Math.max(0, etaDate.getTime() - Date.now());
  } else if (typeof job?.estimatedDurationMs === "number" && Number.isFinite(job.estimatedDurationMs)) {
    remainingMs = Math.max(0, job.estimatedDurationMs);
  }

  const remainingLabel = remainingMs !== null
    ? remainingMs < 1000
      ? "Finishing..."
      : `~${formatDurationMs(remainingMs, { roundSeconds: true })} left`
    : null;
  const clockLabel = hasValidEtaDate
    ? `ETA ${etaDate.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`
    : null;

  if (remainingLabel && clockLabel) return `${remainingLabel} (${clockLabel})`;
  return remainingLabel || clockLabel;
}

/**
 * Shared task list used by the floating Job Queue modal and the Activity Log "Task Queue" tab:
 * stat strip, domain tabs, All/Active/Completed/Failed filter, search, cancel and execution logs.
 */
export default function JobTaskList({
  jobs,
  loading,
  error,
  currentProjectId,
  domainFilter,
  onDomainFilterChange,
  onRefresh,
}) {
  const { showToast } = useToast();
  const { userId } = useAuth();
  const [statusFilter, setStatusFilter] = useState("ALL");
  const [searchQuery, setSearchQuery] = useState("");
  const [cancelingId, setCancelingId] = useState(null);
  const [mutatingJobId, setMutatingJobId] = useState(null);
  const [expandedJobId, setExpandedJobId] = useState(null);
  const [detailTab, setDetailTab] = useState("logs");
  const [autoScrollOutput, setAutoScrollOutput] = useState(true);
  const [copiedOutputId, setCopiedOutputId] = useState(null);
  const [jobDetailsMap, setJobDetailsMap] = useState({});
  const [loadingDetailId, setLoadingDetailId] = useState(null);
  const outputContainerRef = useRef(null);
  const setDomainFilter = onDomainFilterChange;

  const expandedJob = useMemo(
    () => (expandedJobId ? jobs.find((j) => j.id === expandedJobId) || null : null),
    [expandedJobId, jobs],
  );
  const expandedProjectId = expandedJob?.projectId || currentProjectId || null;

  useEffect(() => {
    if (!expandedJobId || expandedJob?.isLocal) return undefined;
    const socket = io(SOCKET_URL, {
      auth: socketAuth,
      transports: ["websocket", "polling"],
      reconnectionAttempts: 10,
      reconnectionDelay: 1000,
    });
    attachSocketAuthRecovery(socket, {
      onReauthenticated: () => {
        if (userId) socket.emit("subscribe_notifications", userId);
        if (expandedProjectId) socket.emit("project:subscribe", { projectId: expandedProjectId });
      },
    });
    socket.on("connect", () => {
      if (userId) socket.emit("subscribe_notifications", userId);
      if (expandedProjectId) socket.emit("project:subscribe", { projectId: expandedProjectId });
    });

    socket.on("job:log", (evt) => {
      if (!evt || evt.jobId !== expandedJobId) return;
      setJobDetailsMap((prev) => {
        const cur = prev[expandedJobId] || { id: expandedJobId, logs: [], output: { stdout: "", stderr: "" } };
        const existingLogs = Array.isArray(cur.logs) ? cur.logs : [];
        if (evt.id && existingLogs.some((l) => l.id === evt.id)) return prev;
        const nextLogs = [{ id: evt.id || `${evt.createdAt}-${existingLogs.length}`, level: evt.level || "INFO", message: evt.message, createdAt: evt.createdAt || new Date().toISOString() }, ...existingLogs].slice(0, 500);
        return { ...prev, [expandedJobId]: { ...cur, logs: nextLogs } };
      });
    });

    socket.on("job:output", (evt) => {
      if (!evt || evt.jobId !== expandedJobId || !evt.chunk) return;
      const streamKey = evt.stream === "stderr" ? "stderr" : "stdout";
      const MAX_LIVE_BUFFER = 200 * 1024;
      setJobDetailsMap((prev) => {
        const cur = prev[expandedJobId] || { id: expandedJobId, logs: [], output: { stdout: "", stderr: "" } };
        const curOut = cur.output || { stdout: "", stderr: "" };
        const merged = `${curOut[streamKey] || ""}${evt.chunk}`;
        const capped = merged.length > MAX_LIVE_BUFFER ? merged.slice(-MAX_LIVE_BUFFER) : merged;
        return {
          ...prev,
          [expandedJobId]: {
            ...cur,
            output: { ...curOut, [streamKey]: capped },
          },
        };
      });
    });

    return () => {
      socket.disconnect();
    };
  }, [expandedJobId, expandedJob?.isLocal, expandedProjectId, userId]);

  useEffect(() => {
    if (autoScrollOutput && detailTab === "output" && outputContainerRef.current) {
      outputContainerRef.current.scrollTop = outputContainerRef.current.scrollHeight;
    }
  }, [autoScrollOutput, detailTab, jobDetailsMap, expandedJobId]);

  const handleCancelJob = async (jobId) => {
    try {
      setCancelingId(jobId);
      await cancelJobApi(jobId);
      await onRefresh(true);
    } catch (err) {
      console.error("[JobTaskList] Cancel job failed:", err);
      showToast({
        type: "error",
        title: "Cancel Failed",
        message: err?.message || "Could not cancel job",
      });
    } finally {
      setCancelingId(null);
    }
  };

  const handlePauseJob = async (jobId) => {
    try {
      setMutatingJobId(jobId);
      await pauseJobApi(jobId);
      await onRefresh(true);
    } catch (err) {
      console.error("[JobTaskList] Pause job failed:", err);
      showToast({ type: "error", title: "Pause Failed", message: err?.message || "Could not pause job" });
    } finally {
      setMutatingJobId(null);
    }
  };

  const handleResumeJob = async (jobId) => {
    try {
      setMutatingJobId(jobId);
      await resumeJobApi(jobId);
      await onRefresh(true);
    } catch (err) {
      console.error("[JobTaskList] Resume job failed:", err);
      showToast({ type: "error", title: "Resume Failed", message: err?.message || "Could not resume job" });
    } finally {
      setMutatingJobId(null);
    }
  };

  const handleToggleDetails = async (job) => {
    if (expandedJobId === job.id) {
      setExpandedJobId(null);
      return;
    }
    setExpandedJobId(job.id);
    if (job.isLocal) return;
    if (!jobDetailsMap[job.id] || VISIBLE_ACTIVE_STATUSES.has(job.status)) {
      setLoadingDetailId(job.id);
      try {
        const res = await getJobDetailApi(job.id, { summary: true, includeLogs: true, includeOutput: true });
        if (res?.job) {
          setJobDetailsMap((prev) => ({ ...prev, [job.id]: res.job }));
        }
      } catch (err) {
        console.warn("[JobTaskList] Could not load job logs:", err?.message);
      } finally {
        setLoadingDetailId(null);
      }
    }
  };

  const stats = useMemo(() => {
    const domainCounts = { all: jobs.length, import: 0, unit: 0, integration: 0, system: 0, ai_eval: 0, other: 0 };
    let active = 0;
    let completed = 0;
    let failed = 0;
    let canceled = 0;
    let paused = 0;

    for (const job of jobs) {
      const meta = getJobTypeMeta(job.type, job);
      if (domainCounts[meta.domain] !== undefined) {
        domainCounts[meta.domain] += 1;
      }
      if (job.status === "PAUSED") paused += 1;
      else if (ACTIVE_STATUSES.has(job.status)) active += 1;
      else if (["SUCCESS", "PARTIAL"].includes(job.status)) completed += 1;
      else if (job.status === "FAILED") failed += 1;
      else if (job.status === "CANCELED") canceled += 1;
    }

    return { domainCounts, active, paused, completed, failed, canceled };
  }, [jobs]);

  const filteredJobs = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    return jobs.filter((job) => {
      const meta = getJobTypeMeta(job.type, job);
      if (domainFilter !== "all" && meta.domain !== domainFilter) return false;
      if (statusFilter === "ACTIVE" && !VISIBLE_ACTIVE_STATUSES.has(job.status)) return false;
      if (statusFilter === "COMPLETED" && !["SUCCESS", "PARTIAL"].includes(job.status)) return false;
      if (statusFilter === "FAILED" && job.status !== "FAILED") return false;
      if (!needle) return true;
      return (
        meta.label.toLowerCase().includes(needle) ||
        String(job.localDescription || job.message || "").toLowerCase().includes(needle) ||
        String(job.type || "").toLowerCase().includes(needle) ||
        String(job.project?.name || "").toLowerCase().includes(needle) ||
        String(job.id || "").toLowerCase().includes(needle)
      );
    });
  }, [jobs, domainFilter, statusFilter, searchQuery]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
  {/* Compact Flush Stat Strip */}
  <div className="grid grid-cols-2 sm:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-[var(--color-border)] border-b border-[var(--color-border)] bg-[var(--color-bg)]">
    <div className="flex items-center justify-between px-5 py-2">
      <span className="text-[11px] text-[var(--color-text-muted)]">Active / Paused</span>
      <span className="text-xs font-semibold font-mono tabular-nums text-[var(--color-text)]">{stats.active + stats.paused}</span>
    </div>
    <div className="flex items-center justify-between px-5 py-2">
      <span className="text-[11px] text-[var(--color-text-muted)]">Completed</span>
      <span className="text-xs font-semibold font-mono tabular-nums text-[var(--color-text)]">{stats.completed}</span>
    </div>
    <div className="flex items-center justify-between px-5 py-2">
      <span className="text-[11px] text-[var(--color-text-muted)]">Failed</span>
      <span className={`text-xs font-semibold font-mono tabular-nums ${stats.failed > 0 ? "text-rose-300/90" : "text-[var(--color-text-secondary)]"}`}>
        {stats.failed}
      </span>
    </div>
    <div className="flex items-center justify-between px-5 py-2">
      <span className="text-[11px] text-[var(--color-text-muted)]">Total</span>
      <span className="text-xs font-semibold font-mono tabular-nums text-[var(--color-text)]">{jobs.length}</span>
    </div>
  </div>

  {/* Domain Underline Tabs */}
  <div className="flex items-center gap-5 overflow-x-auto border-b border-[var(--color-border)] bg-[var(--color-surface)] px-5">
    {JOB_DOMAIN_TABS.map((tab) => {
      const count = stats.domainCounts[tab.id] ?? 0;
      const isActive = domainFilter === tab.id;
      return (
        <button
          key={tab.id}
          type="button"
          onClick={() => setDomainFilter(tab.id)}
          className={`inline-flex items-center gap-1.5 border-b-2 py-2.5 text-xs font-medium whitespace-nowrap cursor-pointer transition-colors duration-150 ${
            isActive
              ? "border-[var(--color-text)] text-[var(--color-text)]"
              : "border-transparent text-[var(--color-text-muted)] hover:text-[var(--color-text-secondary)]"
          }`}
        >
          <span>{tab.label}</span>
          <span className={`text-[11px] font-mono tabular-nums ${isActive ? "text-[var(--color-text-secondary)]" : "text-[var(--color-text-muted)]/70"}`}>
            {count}
          </span>
        </button>
      );
    })}
  </div>

  {/* Secondary Filter Toolbar: Status Segmented Control + Search */}
  <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-[var(--color-border)] bg-[var(--color-bg)] px-5 py-2.5">
    <div className="inline-flex items-center rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] p-0.5">
      {[
        { id: "ALL", label: "All" },
        { id: "ACTIVE", label: "Active" },
        { id: "COMPLETED", label: "Completed" },
        { id: "FAILED", label: "Failed" },
      ].map((st) => (
        <button
          key={st.id}
          type="button"
          onClick={() => setStatusFilter(st.id)}
          className={`rounded px-2.5 py-1 text-[11px] font-medium cursor-pointer transition-colors duration-150 ${
            statusFilter === st.id
              ? "bg-[var(--color-surface-secondary)] text-[var(--color-text)]"
              : "text-[var(--color-text-muted)] hover:text-[var(--color-text-secondary)]"
          }`}
        >
          {st.label}
        </button>
      ))}
    </div>

    <div className="flex items-center gap-2 rounded-md border border-[var(--color-border)] bg-[var(--color-bg)] px-2.5 h-7 w-full sm:w-64 focus-within:border-[var(--color-border-strong)]">
      <Search size={12} className="shrink-0 text-[var(--color-text-muted)]" />
      <input
        type="text"
        value={searchQuery}
        onChange={(e) => setSearchQuery(e.target.value)}
        placeholder="Filter by task, type, ID..."
        className="w-full bg-transparent text-xs text-[var(--color-text)] placeholder-[var(--color-text-muted)] focus:outline-none"
      />
      {searchQuery && (
        <button
          type="button"
          onClick={() => setSearchQuery("")}
          className="text-[var(--color-text-muted)] hover:text-[var(--color-text)] cursor-pointer"
          aria-label="Clear search"
        >
          <X size={12} />
        </button>
      )}
    </div>
  </div>

  {/* Jobs List Body — Flat Divided Rows */}
  <div className="flex-1 overflow-y-auto bg-[var(--color-bg)] divide-y divide-[var(--color-border)]">
    {error && (
      <div className="m-4 flex items-center gap-2 rounded-md border border-rose-500/20 bg-rose-500/[0.04] px-3.5 py-2.5 text-xs text-rose-300/85">
        <AlertCircle size={14} className="shrink-0" />
        <span>{error}</span>
      </div>
    )}

    {loading && jobs.length === 0 ? (
      <div className="flex items-center justify-center py-16 text-xs text-[var(--color-text-muted)] gap-2">
        <Loader2 size={15} className="animate-spin text-[var(--color-text-secondary)]" />
        <span>Loading job queue...</span>
      </div>
    ) : filteredJobs.length === 0 ? (
      <div className="flex flex-col items-center justify-center py-16 px-4 text-center">
        <ListOrdered size={22} className="mb-2 text-[var(--color-text-muted)]" />
        <p className="text-xs font-medium text-[var(--color-text-secondary)]">
          No tasks match the current filter
        </p>
        <p className="mt-1 text-[11px] text-[var(--color-text-muted)]">
          Queued or completed jobs from Import, Unit, Integration, System, Chatbot Evaluation, and Other appear here.
        </p>
      </div>
    ) : (
      filteredJobs.map((job) => {
        const meta = getJobTypeMeta(job.type, job);
        const domainBadge = JOB_DOMAIN_BADGES[meta.domain] || JOB_DOMAIN_BADGES.import;
        const statusCfg = STATUS_BADGE[job.status] || STATUS_BADGE.QUEUED;
        const StatusIcon = statusCfg.icon;
        const isActive = VISIBLE_ACTIVE_STATUSES.has(job.status);
        const eta = formatEta(job);
        const progressPct = Math.min(
          100,
          Math.max(0, Number(job.progress ?? (["SUCCESS", "PARTIAL"].includes(job.status) ? 100 : 0))),
        );
        const isExpanded = expandedJobId === job.id;
        const detail = jobDetailsMap[job.id];
        const errText = job.errorMessage || job.error || detail?.errorMessage;

        return (
          <div
            key={job.id}
            className={`px-5 py-3.5 transition-colors duration-150 ${
              isExpanded ? "bg-[var(--color-surface)]" : "bg-[var(--color-bg)] hover:bg-[var(--color-surface)]"
            }`}
          >
            <div className="flex items-start justify-between gap-4">
              {/* Left: Status icon + Title + Meta */}
              <div className="flex items-start gap-3 min-w-0 flex-1">
                <div className="mt-0.5 shrink-0">
                  <StatusIcon
                    size={15}
                    className={`${statusCfg.iconClass} ${job.status === "RUNNING" ? "animate-spin" : ""}`}
                  />
                </div>

                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[13px] font-medium text-[var(--color-text)]">
                      {meta.label}
                    </span>
                    <span className="rounded border border-[var(--color-border)] bg-[var(--color-surface-secondary)] px-1.5 py-0.2 text-[10px] font-medium text-[var(--color-text-secondary)]">
                      {domainBadge.label}
                    </span>
                    <span className="text-[11px] font-mono text-[var(--color-text-muted)]">
                      #{String(job.id).slice(0, 8)}
                    </span>
                    {job.project?.name && !currentProjectId && (
                      <span className="rounded border border-[var(--color-border)] bg-[var(--color-surface)] px-1.5 py-0.2 text-[10px] font-mono text-[var(--color-text-secondary)]">
                        {job.project.name}
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 text-xs text-[var(--color-text-muted)] truncate">
                    {job.localDescription || job.message || meta.description}
                  </p>
                </div>
              </div>

              {/* Right: Timing + Status + Actions */}
              <div className="flex items-center gap-3 shrink-0">
                <div className="hidden sm:flex items-center gap-2 text-[11px] font-mono tabular-nums text-[var(--color-text-muted)]">
                  <span>{formatTimeAgo(job.createdAt)}</span>
                  <span className="opacity-40">·</span>
                  <span>{formatDuration(job)}</span>
                  {eta && <><span className="opacity-40">·</span><span className="text-[var(--color-text-secondary)]">{eta}</span></>}
                  {job.status === "QUEUED" && job.queuePosition && <span className="text-[var(--color-text-muted)]">#{job.queuePosition}</span>}
                </div>

                <span className={`inline-flex items-center gap-1.5 text-[11px] font-medium ${statusCfg.textClass}`}>
                  <span className={`h-1.5 w-1.5 rounded-full ${statusCfg.dotClass}`} />
                  <span>{statusCfg.label}</span>
                </span>

                {!job.isLocal && job.status === "PAUSED" && (
                  <button
                    type="button"
                    onClick={() => handleResumeJob(job.id)}
                    disabled={mutatingJobId === job.id}
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--color-warning)]/30 bg-[var(--color-warning)]/10 px-2 py-1 text-[11px] font-medium text-[var(--color-warning)] hover:bg-[var(--color-warning)]/15 disabled:opacity-50 cursor-pointer transition-colors duration-150"
                  >
                    <Play size={11} />
                    {mutatingJobId === job.id ? "Resuming..." : "Resume"}
                  </button>
                )}

                {!job.isLocal && ACTIVE_STATUSES.has(job.status) && job.type !== "INGEST" && (
                  <button
                    type="button"
                    onClick={() => handlePauseJob(job.id)}
                    disabled={mutatingJobId === job.id}
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--color-warning)]/30 bg-[var(--color-warning)]/10 px-2 py-1 text-[11px] font-medium text-[var(--color-warning)] hover:bg-[var(--color-warning)]/15 disabled:opacity-50 cursor-pointer transition-colors duration-150"
                  >
                    <Pause size={11} />
                    {mutatingJobId === job.id ? "Pausing..." : "Pause"}
                  </button>
                )}

                {!job.isLocal && isActive && (
                  <button
                    type="button"
                    onClick={() => handleCancelJob(job.id)}
                    disabled={cancelingId === job.id || mutatingJobId === job.id}
                    className="rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-2 py-1 text-[11px] font-medium text-[var(--color-danger)] hover:bg-[var(--color-danger)]/10 hover:border-[var(--color-danger)]/30 disabled:opacity-50 cursor-pointer transition-colors duration-150"
                  >
                    {cancelingId === job.id ? "Canceling..." : "Cancel"}
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => handleToggleDetails(job)}
                  className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium cursor-pointer transition-colors duration-150 ${
                    isExpanded
                      ? "border-[var(--color-border-strong)] bg-[var(--color-surface-secondary)] text-[var(--color-text)]"
                      : "border-[var(--color-border)] bg-[var(--color-surface)] text-[var(--color-text-secondary)] hover:text-[var(--color-text)] hover:border-[var(--color-border-strong)]"
                  }`}
                >
                  <Terminal size={11} />
                  <span>Logs</span>
                  {isExpanded ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
                </button>
              </div>
            </div>

            {/* Mobile timing line */}
            <div className="mt-1.5 pl-7 flex sm:hidden items-center gap-2 text-[11px] font-mono tabular-nums text-[var(--color-text-muted)]">
              <span>{formatTimeAgo(job.createdAt)}</span>
              <span className="opacity-40">·</span>
              <span>{formatDuration(job)}</span>
              {eta && <><span className="opacity-40">·</span><span>{eta}</span></>}
            </div>

            {isActive && (
              <div className="mt-2.5 pl-7 flex items-center gap-2.5">
                <div className="h-1 flex-1 overflow-hidden rounded-full bg-[var(--color-surface-secondary)]">
                  <div
                    className="h-full bg-[var(--color-text)] transition-all duration-300"
                    style={{ width: `${progressPct}%` }}
                  />
                </div>
                <span className="text-[11px] font-mono tabular-nums text-[var(--color-text-secondary)]">
                  {progressPct}%
                </span>
              </div>
            )}

            {errText && !isExpanded && (
              <div className="mt-2 ml-7 rounded-md border border-[var(--color-danger)]/25 bg-[var(--color-danger)]/[0.06] px-2.5 py-1.5 text-[11px] text-[var(--color-danger)] truncate">
                {errText}
              </div>
            )}

            {isExpanded && (
              <div className="mt-3 ml-7 space-y-2">
                {errText && (
                  <div className="rounded-md border border-[var(--color-danger)]/25 bg-[var(--color-danger)]/[0.06] px-3 py-2 text-[11px] font-mono text-[var(--color-danger)] whitespace-pre-wrap break-words">
                    {errText}
                  </div>
                )}
                <div className="overflow-hidden rounded-md border border-[var(--color-border)] bg-[var(--color-bg)]">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--color-border)] bg-[var(--color-surface-secondary)] px-3 py-1.5 text-[11px] text-[var(--color-text-muted)]">
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setDetailTab("logs")}
                        className={`px-2 py-0.5 rounded font-medium transition-colors cursor-pointer ${
                          job.isLocal || detailTab === "logs"
                            ? "bg-[var(--color-surface)] text-[var(--color-text)] border border-[var(--color-border)]"
                            : "text-[var(--color-text-muted)] hover:text-[var(--color-text-secondary)]"
                        }`}
                      >
                        Execution Logs ({detail?.logs?.length || 0})
                      </button>
                      {!job.isLocal && (
                        <button
                          type="button"
                          onClick={() => setDetailTab("output")}
                          className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded font-medium transition-colors cursor-pointer ${
                            detailTab === "output"
                              ? "bg-[var(--color-surface)] text-[var(--color-text)] border border-[var(--color-border)]"
                              : "text-[var(--color-text-muted)] hover:text-[var(--color-text-secondary)]"
                          }`}
                        >
                          {job.status === "RUNNING" && (
                            <span className="relative flex h-1.5 w-1.5">
                              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-[var(--color-success)] opacity-75" />
                              <span className="relative inline-flex rounded-full h-1.5 w-1.5 bg-[var(--color-success)]" />
                            </span>
                          )}
                          <span>Live Runner Output</span>
                        </button>
                      )}
                    </div>
                    <div className="flex items-center gap-2 font-mono tabular-nums">
                      {!job.isLocal && detailTab === "output" && (
                        <>
                          <button
                            type="button"
                            onClick={() => setAutoScrollOutput((v) => !v)}
                            className={`px-1.5 py-0.5 rounded border text-[10px] cursor-pointer transition-colors ${
                              autoScrollOutput
                                ? "border-[var(--color-primary)]/40 text-[var(--color-primary)] bg-[var(--color-primary)]/10"
                                : "border-[var(--color-border)] text-[var(--color-text-muted)]"
                            }`}
                          >
                            Auto-scroll
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              const combined = stripAnsi(
                                [detail?.output?.stdout, detail?.output?.stderr].filter(Boolean).join("\n"),
                              );
                              if (combined) {
                                navigator.clipboard?.writeText(combined).catch(() => {});
                                setCopiedOutputId(job.id);
                                setTimeout(() => setCopiedOutputId(null), 1500);
                              }
                            }}
                            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border border-[var(--color-border)] text-[10px] text-[var(--color-text-secondary)] hover:text-[var(--color-text)] cursor-pointer"
                          >
                            {copiedOutputId === job.id ? <Check size={10} /> : <Copy size={10} />}
                            <span>{copiedOutputId === job.id ? "Copied" : "Copy"}</span>
                          </button>
                        </>
                      )}
                      {loadingDetailId === job.id && (
                        <span className="inline-flex items-center gap-1 text-[var(--color-text-secondary)]">
                          <Loader2 size={10} className="animate-spin" /> Loading...
                        </span>
                      )}
                    </div>
                  </div>
                  {job.isLocal ? (
                    <p className="px-3 py-2.5 text-[11px] text-[var(--color-text-secondary)] whitespace-pre-wrap break-words">
                      {job.message || job.localDescription || "This local workspace task does not have runner logs."}
                    </p>
                  ) : detailTab === "output" ? (
                    detail?.output?.stdout || detail?.output?.stderr ? (
                      <div
                        ref={outputContainerRef}
                        className="max-h-60 overflow-y-auto px-3 py-2 space-y-2 font-mono text-[11px] leading-relaxed"
                      >
                        {detail?.output?.stdout && (
                          <pre className="m-0 whitespace-pre-wrap break-words text-[var(--color-text-secondary)]">
                            {stripAnsi(detail.output.stdout)}
                          </pre>
                        )}
                        {detail?.output?.stderr && (
                          <pre className="m-0 whitespace-pre-wrap break-words text-[var(--color-danger)] border-t border-[var(--color-border)] pt-2">
                            {stripAnsi(detail.output.stderr)}
                          </pre>
                        )}
                      </div>
                    ) : (
                      <p className="px-3 py-2.5 text-[11px] text-[var(--color-text-muted)] font-mono">
                        {loadingDetailId === job.id
                          ? "Fetching live output..."
                          : job.status === "RUNNING"
                            ? "Waiting for runner stdout/stderr..."
                            : "No stdout/stderr output recorded for this job."}
                      </p>
                    )
                  ) : detail?.logs?.length ? (
                    <div className="max-h-52 overflow-y-auto px-3 py-2 space-y-1 font-mono text-[11px] leading-relaxed">
                      {[...detail.logs].reverse().map((entry) => (
                        <div key={entry.id} className="flex items-start gap-3">
                          <span className="w-20 shrink-0 text-[var(--color-text-muted)] tabular-nums select-none">
                            {new Date(entry.createdAt).toLocaleTimeString()}
                          </span>
                          <span
                            className={`min-w-0 flex-1 break-words ${
                              entry.level === "ERROR"
                                ? "text-[var(--color-danger)]"
                                : entry.level === "WARN"
                                  ? "text-[var(--color-warning)]"
                                  : "text-[var(--color-text-secondary)]"
                            }`}
                          >
                            {entry.message}
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="px-3 py-2.5 text-[11px] text-[var(--color-text-muted)] font-mono">
                      {loadingDetailId === job.id
                        ? "Fetching logs..."
                        : "No recorded execution log lines for this job."}
                    </p>
                  )}
                </div>
              </div>
            )}
          </div>
        );
      })
    )}
  </div>
    </div>
  );
}
