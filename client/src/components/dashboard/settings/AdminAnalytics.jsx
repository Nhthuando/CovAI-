import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Activity,
  AlertTriangle,
  BarChart3,
  Clock,
  Cpu,
  FolderGit2,
  RefreshCw,
  ShieldAlert,
  Users,
} from "lucide-react";
import { getAdminDashboardAnalyticsApi } from "../../../services/analytics.service.js";

function formatNumber(n) {
  return Number(n || 0).toLocaleString();
}

function formatComputeDuration(ms) {
  const totalMs = Number(ms || 0);
  if (totalMs <= 0) return "0ms";
  if (totalMs < 1000) return `${Math.round(totalMs)}ms`;
  const secs = totalMs / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const remSecs = Math.round(secs % 60);
  if (mins < 60) return `${mins}m ${remSecs}s`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}

const STATUS_STYLES = {
  SUCCESS: "border-emerald-500/30 bg-emerald-500/10 text-emerald-400",
  FAILED: "border-rose-500/30 bg-rose-500/10 text-rose-400",
  RUNNING: "border-[var(--color-primary)]/35 bg-[var(--color-primary)]/10 text-[var(--color-primary)]",
  QUEUED: "border-[var(--color-border)] bg-[var(--color-surface-secondary)] text-[var(--color-text-secondary)]",
  CANCELED: "border-[var(--color-border)] bg-[var(--color-bg)] text-[var(--color-text-muted)]",
  PAUSED: "border-amber-500/30 bg-amber-500/10 text-amber-400",
};

export default function AdminAnalytics() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState(null);
  const [errorStatus, setErrorStatus] = useState(null);
  const [lastUpdated, setLastUpdated] = useState(null);

  const loadAnalytics = useCallback(async ({ isRefresh = false } = {}) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    setError(null);
    setErrorStatus(null);

    try {
      const payload = await getAdminDashboardAnalyticsApi({ topLimit: 10, jobsLimit: 15 });
      setData(payload);
      setLastUpdated(new Date());
    } catch (err) {
      console.error("[AdminAnalytics] Failed loading system analytics:", err);
      setError(err?.message || "Unable to load admin analytics");
      setErrorStatus(err?.status || null);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    getAdminDashboardAnalyticsApi({ topLimit: 10, jobsLimit: 15 })
      .then((payload) => {
        if (cancelled) return;
        setError(null);
        setErrorStatus(null);
        setData(payload);
        setLastUpdated(new Date());
      })
      .catch((err) => {
        if (cancelled) return;
        console.error("[AdminAnalytics] Failed loading system analytics:", err);
        setError(err?.message || "Unable to load admin analytics");
        setErrorStatus(err?.status || null);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const overview = data?.overview || {};
  const topUsers = useMemo(() => data?.topUsers || [], [data?.topUsers]);
  const recentJobs = useMemo(() => data?.recentJobs || [], [data?.recentJobs]);
  const jobsByStatus = useMemo(() => overview.jobsByStatus || [], [overview.jobsByStatus]);
  const totalJobsCount = useMemo(
    () => jobsByStatus.reduce((acc, item) => acc + (item.count || 0), 0),
    [jobsByStatus],
  );

  if (loading) {
    return (
      <div className="p-6 max-w-6xl space-y-4 font-sans">
        <div className="h-8 w-56 rounded-md bg-[var(--color-surface-secondary)] animate-pulse" />
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
          {Array.from({ length: 5 }).map((_, i) => (
            <div
              key={i}
              className="h-24 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] animate-pulse"
            />
          ))}
        </div>
        <div className="h-64 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] animate-pulse" />
      </div>
    );
  }

  if (errorStatus === 403) {
    return (
      <div className="p-6 max-w-3xl font-sans">
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-6 flex items-start gap-3">
          <ShieldAlert size={18} className="text-[var(--color-danger)] shrink-0 mt-0.5" />
          <div className="space-y-1">
            <h2 className="text-sm font-semibold text-[var(--color-text)]">
              Administrator Access Required
            </h2>
            <p className="text-xs text-[var(--color-text-secondary)]">
              Your account does not have system administrator permissions to view platform-wide telemetry.
            </p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="p-6 max-w-6xl space-y-6 font-sans text-[var(--color-text)]">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-[var(--color-border)]">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-md bg-[var(--color-surface-secondary)] border border-[var(--color-border)] flex items-center justify-center text-[var(--color-primary)]">
            <BarChart3 size={16} />
          </div>
          <div>
            <h1 className="text-base font-semibold tracking-tight text-[var(--color-text)]">
              Admin System Analytics
            </h1>
            <p className="text-xs text-[var(--color-text-muted)] font-mono tabular-nums">
              {lastUpdated
                ? `Last updated ${lastUpdated.toLocaleTimeString()}`
                : "Platform telemetry & compute overview"}
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => void loadAnalytics({ isRefresh: true })}
          disabled={refreshing}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] hover:bg-[var(--color-surface-secondary)] text-xs font-medium text-[var(--color-text)] transition-colors duration-150 active:scale-[0.98] cursor-pointer disabled:opacity-50"
        >
          <RefreshCw size={13} className={refreshing ? "animate-spin" : ""} />
          <span>{refreshing ? "Refreshing..." : "Refresh"}</span>
        </button>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-3 flex items-center justify-between gap-3 text-xs text-rose-300">
          <div className="flex items-center gap-2">
            <AlertTriangle size={14} className="shrink-0" />
            <span>{error}</span>
          </div>
          <button
            type="button"
            onClick={() => void loadAnalytics({ isRefresh: true })}
            className="px-2.5 py-1 rounded border border-rose-500/30 hover:bg-rose-500/20 font-medium cursor-pointer"
          >
            Retry
          </button>
        </div>
      )}

      {/* 5 Executive KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-4 space-y-1.5">
          <div className="flex items-center justify-between text-[11px] text-[var(--color-text-muted)]">
            <span>Total Users</span>
            <Users size={13} />
          </div>
          <div className="text-xl font-bold font-mono tabular-nums text-[var(--color-text)]">
            {formatNumber(overview.totalUsers)}
          </div>
        </div>

        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-4 space-y-1.5">
          <div className="flex items-center justify-between text-[11px] text-[var(--color-text-muted)]">
            <span>Total Projects</span>
            <FolderGit2 size={13} />
          </div>
          <div className="text-xl font-bold font-mono tabular-nums text-[var(--color-text)]">
            {formatNumber(overview.totalProjects)}
          </div>
        </div>

        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-4 space-y-1.5">
          <div className="flex items-center justify-between text-[11px] text-[var(--color-text-muted)]">
            <span>Total Jobs</span>
            <Activity size={13} />
          </div>
          <div className="text-xl font-bold font-mono tabular-nums text-[var(--color-text)]">
            {formatNumber(overview.totalJobs)}
          </div>
        </div>

        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-4 space-y-1.5">
          <div className="flex items-center justify-between text-[11px] text-[var(--color-text-muted)]">
            <span>AI Tokens &amp; Requests</span>
            <Cpu size={13} />
          </div>
          <div className="text-xl font-bold font-mono tabular-nums text-[var(--color-text)]">
            {formatNumber(overview.totalAiTokens)}
          </div>
          <div className="text-[11px] font-mono tabular-nums text-[var(--color-text-muted)]">
            {formatNumber(overview.totalAiUsage)} AI requests
          </div>
        </div>

        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-4 space-y-1.5">
          <div className="flex items-center justify-between text-[11px] text-[var(--color-text-muted)]">
            <span>Total Compute Time</span>
            <Clock size={13} />
          </div>
          <div className="text-xl font-bold font-mono tabular-nums text-[var(--color-text)]">
            {formatComputeDuration(overview.totalComputeTimeMs)}
          </div>
        </div>
      </div>

      {/* Job Status Distribution */}
      <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-4 space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--color-text-secondary)]">
            Job Status Distribution
          </h2>
          <span className="text-xs font-mono tabular-nums text-[var(--color-text-muted)]">
            {formatNumber(totalJobsCount)} total jobs
          </span>
        </div>

        {jobsByStatus.length === 0 ? (
          <p className="text-xs text-[var(--color-text-muted)]">No job execution history recorded yet.</p>
        ) : (
          <>
            <div className="h-2 w-full rounded-md overflow-hidden bg-[var(--color-bg)] border border-[var(--color-border)] flex">
              {jobsByStatus.map((item) => {
                const pct = totalJobsCount > 0 ? (item.count / totalJobsCount) * 100 : 0;
                const barColor =
                  item.status === "SUCCESS"
                    ? "bg-emerald-500"
                    : item.status === "FAILED"
                      ? "bg-rose-500"
                      : item.status === "RUNNING"
                        ? "bg-[var(--color-primary)]"
                        : item.status === "PAUSED"
                          ? "bg-amber-500"
                          : "bg-[var(--color-text-muted)]";
                return (
                  <div
                    key={item.status}
                    style={{ width: `${pct}%` }}
                    className={`${barColor} h-full`}
                    title={`${item.status}: ${item.count} (${pct.toFixed(1)}%)`}
                  />
                );
              })}
            </div>
            <div className="flex flex-wrap gap-2">
              {jobsByStatus.map((item) => (
                <span
                  key={item.status}
                  className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border text-[11px] font-mono tabular-nums ${
                    STATUS_STYLES[item.status] || STATUS_STYLES.QUEUED
                  }`}
                >
                  <span>{item.status}</span>
                  <span className="font-semibold">{formatNumber(item.count)}</span>
                </span>
              ))}
            </div>
          </>
        )}
      </div>

      {/* Top AI Users & Recent Jobs */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] overflow-hidden">
          <div className="px-4 py-3 border-b border-[var(--color-border)] bg-[var(--color-surface-secondary)] flex items-center justify-between">
            <h2 className="text-xs font-semibold text-[var(--color-text)]">Top AI Users</h2>
            <span className="text-[11px] font-mono tabular-nums text-[var(--color-text-muted)]">
              Top {topUsers.length}
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead>
                <tr className="border-b border-[var(--color-border)] text-[10px] font-mono uppercase tracking-wider text-[var(--color-text-muted)]">
                  <th className="py-2 px-3">User</th>
                  <th className="py-2 px-3 text-right">AI Tokens</th>
                  <th className="py-2 px-3 text-right">AI Jobs</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--color-border)]">
                {topUsers.length === 0 ? (
                  <tr>
                    <td colSpan={3} className="py-6 text-center text-xs text-[var(--color-text-muted)]">
                      No user AI activity recorded.
                    </td>
                  </tr>
                ) : (
                  topUsers.map((u) => (
                    <tr key={u.id} className="hover:bg-[var(--color-surface-secondary)]/50 transition-colors">
                      <td className="py-2.5 px-3">
                        <div className="font-medium text-[var(--color-text)] truncate max-w-[180px]">
                          {u.name || "Unnamed User"}
                        </div>
                        <div className="text-[11px] font-mono text-[var(--color-text-muted)] truncate max-w-[200px]">
                          {u.email}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-[var(--color-text)]">
                        {formatNumber(u.aiTokenUsage)}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-[var(--color-text-secondary)]">
                        {formatNumber(u.aiJobCount ?? u.aiUsageCount)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>

        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] overflow-hidden">
          <div className="px-4 py-3 border-b border-[var(--color-border)] bg-[var(--color-surface-secondary)] flex items-center justify-between">
            <h2 className="text-xs font-semibold text-[var(--color-text)]">Recent System Jobs</h2>
            <span className="text-[11px] font-mono tabular-nums text-[var(--color-text-muted)]">
              Latest {recentJobs.length}
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead>
                <tr className="border-b border-[var(--color-border)] text-[10px] font-mono uppercase tracking-wider text-[var(--color-text-muted)]">
                  <th className="py-2 px-3">Job &amp; Project</th>
                  <th className="py-2 px-3">Status</th>
                  <th className="py-2 px-3 text-right">Compute</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--color-border)]">
                {recentJobs.length === 0 ? (
                  <tr>
                    <td colSpan={3} className="py-6 text-center text-xs text-[var(--color-text-muted)]">
                      No recent system jobs found.
                    </td>
                  </tr>
                ) : (
                  recentJobs.map((j) => (
                    <tr key={j.id} className="hover:bg-[var(--color-surface-secondary)]/50 transition-colors">
                      <td className="py-2.5 px-3">
                        <div className="font-mono text-[11px] font-medium text-[var(--color-text)]">
                          {j.type}
                        </div>
                        <div className="text-[11px] text-[var(--color-text-muted)] truncate max-w-[200px]">
                          {j.project?.name || "Unknown Project"} · {j.user?.email || "—"}
                        </div>
                      </td>
                      <td className="py-2.5 px-3">
                        <span
                          className={`inline-flex px-1.5 py-0.5 rounded border text-[10px] font-mono ${
                            STATUS_STYLES[j.status] || STATUS_STYLES.QUEUED
                          }`}
                        >
                          {j.status}
                        </span>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-[var(--color-text-secondary)]">
                        {formatComputeDuration(j.computeTimeMs)}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
  );
}
