import { useCallback, useEffect, useState } from "react";
import {
  Activity,
  AlertCircle,
  Clock,
  Cpu,
  Database,
  FolderGit2,
  RefreshCw,
  Server,
  Sparkles,
  Users,
} from "lucide-react";
import { getAnalyticsDashboardApi } from "../../services/admin.service";
import { useToast } from "../dashboard/ToastContext";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "../ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "../ui/table";
import { Skeleton } from "../common/Skeleton";
import {
  JobTypesAndUsersCharts,
  JobsStatusDonutChart,
  JobsTrendChart,
} from "./AdminOverviewCharts";
import {
  formatComputeTimeMs,
  formatJobDuration,
  formatNumber,
  formatTimestamp,
  normalizeJobsByStatus,
} from "./adminWorkspace.utils";

function OverviewSkeleton() {
  return (
    <div className="space-y-6" aria-label="Loading analytics overview">
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-4">
        {Array.from({ length: 6 }).map((_, idx) => (
          <div
            key={idx}
            className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-4 space-y-3"
          >
            <Skeleton className="h-3.5 w-24" />
            <Skeleton className="h-7 w-16" />
          </div>
        ))}
      </div>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-5 space-y-3">
          <Skeleton className="h-4 w-32" />
          <Skeleton className="h-2.5 w-full" />
          <Skeleton className="h-16 w-full" />
        </div>
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-5 space-y-3">
          <Skeleton className="h-4 w-36" />
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
        </div>
      </div>
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-5 space-y-3">
          <Skeleton className="h-4 w-32" />
          <Skeleton className="h-40 w-full" />
        </div>
        <div className="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface)] p-5 space-y-3">
          <Skeleton className="h-4 w-32" />
          <Skeleton className="h-40 w-full" />
        </div>
      </div>
    </div>
  );
}

function getJobStatusVariant(status) {
  const normalized = String(status || "").toUpperCase();
  if (normalized === "SUCCESS" || normalized === "COMPLETED") return "success";
  if (normalized === "FAILED" || normalized === "ERROR" || normalized === "CANCELLED") return "danger";
  if (normalized === "RUNNING" || normalized === "PROCESSING") return "info";
  if (normalized === "PENDING" || normalized === "QUEUED") return "warning";
  return "secondary";
}

export default function AdminOverviewTab() {
  const { showToast } = useToast();
  const [dashboard, setDashboard] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const data = await getAnalyticsDashboardApi();
        if (!alive) return;
        setDashboard(data);
        setError(null);
      } catch (err) {
        console.error("[AdminOverviewTab] Failed to load dashboard:", err);
        if (!alive) return;
        setError(err.message || "Failed to load analytics dashboard.");
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const data = await getAnalyticsDashboardApi();
      setDashboard(data);
      setError(null);
    } catch (err) {
      console.error("[AdminOverviewTab] Refresh failed:", err);
      const message = err.message || "Failed to refresh analytics dashboard.";
      setError(message);
      showToast({
        type: "error",
        title: "Refresh Failed",
        message,
      });
    } finally {
      setRefreshing(false);
    }
  }, [showToast]);

  if (loading && !dashboard) {
    return <OverviewSkeleton />;
  }

  const overview = dashboard?.overview || {};
  const topUsers = Array.isArray(dashboard?.topUsers) ? dashboard.topUsers : [];
  const recentJobs = Array.isArray(dashboard?.recentJobs) ? dashboard.recentJobs : [];
  const dbHealth = dashboard?.health?.db || { connected: false, latencyMs: null };
  const redisHealth = dashboard?.health?.redis || {
    connected: false,
    workerEnabled: false,
    activeWorkers: 0,
    runnerStatus: "DEGRADED",
  };
  const jobStatusEntries = normalizeJobsByStatus(overview.jobsByStatus);

  const kpiCards = [
    {
      testId: "admin-kpi-users",
      label: "Total Users",
      value: formatNumber(overview.totalUsers),
      icon: Users,
    },
    {
      testId: "admin-kpi-projects",
      label: "Projects",
      value: formatNumber(overview.totalProjects),
      icon: FolderGit2,
    },
    {
      testId: "admin-kpi-jobs",
      label: "Total Jobs",
      value: formatNumber(overview.totalJobs),
      icon: Activity,
    },
    {
      testId: "admin-kpi-ai-requests",
      label: "AI Requests",
      value: formatNumber(overview.totalAiUsage),
      icon: Sparkles,
    },
    {
      testId: "admin-kpi-ai-tokens",
      label: "AI Tokens",
      value: formatNumber(overview.totalAiTokens),
      icon: Cpu,
    },
    {
      testId: "admin-kpi-compute-time",
      label: "Compute Time",
      value: formatComputeTimeMs(overview.totalComputeTimeMs),
      icon: Clock,
    },
  ];

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold tracking-tight text-[var(--color-text)]">
            System Overview
          </h2>
          <p className="text-sm text-[var(--color-text-muted)]">
            Platform throughput, job execution breakdown, and infrastructure connectivity.
          </p>
        </div>

        <Button
          variant="secondary"
          size="sm"
          onClick={handleRefresh}
          loading={refreshing}
          data-testid="admin-overview-refresh"
        >
          {!refreshing && <RefreshCw className="w-3.5 h-3.5" />}
          <span>Refresh</span>
        </Button>
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-lg border border-rose-500/20 bg-rose-500/10 px-4 py-3 flex items-center justify-between gap-4 text-sm text-rose-400"
        >
          <div className="flex items-center gap-2 min-w-0">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span className="truncate">{error}</span>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={handleRefresh}
            loading={refreshing}
          >
            Retry
          </Button>
        </div>
      )}

      <section
        aria-label="Key system metrics"
        className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-4"
      >
        {kpiCards.map((item) => {
          const Icon = item.icon;
          return (
            <Card
              key={item.testId}
              data-testid={item.testId}
              className="py-4 gap-2 hover:border-[var(--color-primary)]/40 transition-colors duration-150"
            >
              <CardHeader className="px-4">
                <CardDescription className="text-xs font-medium text-[var(--color-text-muted)]">
                  {item.label}
                </CardDescription>
                <CardAction>
                  <Icon className="w-4 h-4 text-[var(--color-text-muted)]" />
                </CardAction>
              </CardHeader>
              <CardContent className="px-4">
                <div className="text-2xl font-semibold tracking-tight font-mono tabular-nums text-[var(--color-text)]">
                  {item.value}
                </div>
              </CardContent>
            </Card>
          );
        })}
      </section>

      <section className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <Card>
          <CardHeader>
            <CardTitle>Jobs by Status</CardTitle>
            <CardDescription>
              Distribution of queued, running, completed, and failed jobs.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {jobStatusEntries.length === 0 ? (
              <div className="rounded-md border border-dashed border-[var(--color-border)] bg-[var(--color-surface-secondary)] p-6 text-center text-sm text-[var(--color-text-muted)]">
                No jobs recorded yet.
              </div>
            ) : (
              <JobsStatusDonutChart entries={jobStatusEntries} />
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Infrastructure Health</CardTitle>
            <CardDescription>
              Live PostgreSQL database and Redis BullMQ worker status.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <div
              data-testid="admin-health-db"
              className="flex items-center justify-between gap-4 rounded-md border border-[var(--color-border)] bg-[var(--color-surface-secondary)] px-3.5 py-3"
            >
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-8 h-8 rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] flex items-center justify-center text-[var(--color-text-secondary)] shrink-0">
                  <Database className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <div className="text-sm font-medium text-[var(--color-text)]">
                    PostgreSQL Database
                  </div>
                  <div className="text-xs text-[var(--color-text-muted)] font-mono tabular-nums">
                    {dbHealth.latencyMs != null
                      ? `Latency: ${formatNumber(dbHealth.latencyMs)} ms`
                      : "Latency unavailable"}
                  </div>
                </div>
              </div>
              <Badge variant={dbHealth.connected ? "success" : "danger"}>
                {dbHealth.connected ? "Connected" : "Disconnected"}
              </Badge>
            </div>

            <div
              data-testid="admin-health-redis"
              className="flex items-center justify-between gap-4 rounded-md border border-[var(--color-border)] bg-[var(--color-surface-secondary)] px-3.5 py-3"
            >
              <div className="flex items-center gap-3 min-w-0">
                <div className="w-8 h-8 rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] flex items-center justify-center text-[var(--color-text-secondary)] shrink-0">
                  <Server className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <div className="text-sm font-medium text-[var(--color-text)]">
                    Redis &amp; Job Runner
                  </div>
                  <div className="text-xs text-[var(--color-text-muted)] font-mono tabular-nums">
                    Runner: {redisHealth.runnerStatus || "UNKNOWN"} | Workers:{" "}
                    {formatNumber(redisHealth.activeWorkers)}
                  </div>
                </div>
              </div>
              <Badge variant={redisHealth.connected ? "success" : "danger"}>
                {redisHealth.connected ? "Connected" : "Disconnected"}
              </Badge>
            </div>
          </CardContent>
        </Card>
      </section>

      {dashboard?.charts && (
        <>
          <JobsTrendChart
            trend={dashboard.charts.jobsTrend}
            windowDays={dashboard.charts.windowDays}
          />
          <JobTypesAndUsersCharts charts={dashboard.charts} />
        </>
      )}

      <section className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        <Card>
          <CardHeader>
            <CardTitle>Top AI Users</CardTitle>
            <CardDescription>
              Accounts ranked by cumulative AI token consumption.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {topUsers.length === 0 ? (
              <div className="rounded-md border border-dashed border-[var(--color-border)] bg-[var(--color-surface-secondary)] p-6 text-center text-sm text-[var(--color-text-muted)]">
                No AI usage activity recorded yet.
              </div>
            ) : (
              <Table data-testid="admin-top-users-table">
                <TableHeader>
                  <TableRow>
                    <TableHead>User</TableHead>
                    <TableHead className="text-right">AI Requests</TableHead>
                    <TableHead className="text-right">AI Tokens</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {topUsers.map((u) => (
                    <TableRow key={u.id}>
                      <TableCell>
                        <div className="font-medium text-[var(--color-text)] truncate max-w-[220px]">
                          {u.name || "Unnamed User"}
                        </div>
                        <div className="text-xs font-mono text-[var(--color-text-muted)] truncate max-w-[240px]">
                          {u.email}
                        </div>
                      </TableCell>
                      <TableCell className="text-right font-mono tabular-nums text-[var(--color-text-secondary)]">
                        {formatNumber(u.aiUsageCount)}
                      </TableCell>
                      <TableCell className="text-right font-mono tabular-nums font-medium text-[var(--color-text)]">
                        {formatNumber(u.aiTokenUsage)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Recent Jobs</CardTitle>
            <CardDescription>
              Latest pipeline executions across all projects.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {recentJobs.length === 0 ? (
              <div className="rounded-md border border-dashed border-[var(--color-border)] bg-[var(--color-surface-secondary)] p-6 text-center text-sm text-[var(--color-text-muted)]">
                No recent jobs available.
              </div>
            ) : (
              <Table data-testid="admin-recent-jobs-table">
                <TableHeader>
                  <TableRow>
                    <TableHead>Project</TableHead>
                    <TableHead>Type</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead>User</TableHead>
                    <TableHead className="text-right">Duration</TableHead>
                    <TableHead className="text-right">Created</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {recentJobs.map((job) => (
                    <TableRow key={job.id}>
                      <TableCell className="font-medium text-[var(--color-text)] max-w-[160px] truncate">
                        {job.project?.name || "Unknown Project"}
                      </TableCell>
                      <TableCell className="font-mono text-xs text-[var(--color-text-secondary)]">
                        {job.type || "—"}
                      </TableCell>
                      <TableCell>
                        <Badge variant={getJobStatusVariant(job.status)}>
                          {job.status}
                        </Badge>
                      </TableCell>
                      <TableCell className="font-mono text-xs text-[var(--color-text-muted)] max-w-[160px] truncate">
                        {job.user?.email || job.user?.name || "—"}
                      </TableCell>
                      <TableCell className="text-right font-mono tabular-nums text-xs text-[var(--color-text-secondary)]">
                        {formatJobDuration(job)}
                      </TableCell>
                      <TableCell className="text-right font-mono tabular-nums text-xs text-[var(--color-text-muted)] whitespace-nowrap">
                        {formatTimestamp(job.createdAt)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      </section>
    </div>
  );
}
