import { useState } from "react";
import { Badge } from "../ui/badge";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "../ui/card";
import { BarList, CategoryBar, Legend, ProgressCircle } from "../ui/tremor";
import {
  formatComputeTimeMs,
  formatNumber,
  getSystemRoleBadgeVariant,
} from "./adminWorkspace.utils";

const STATUS_HEX = {
  success: "#10B981",
  danger: "#F43F5E",
  info: "#38BDF8",
  warning: "#F59E0B",
  neutral: "#64748B",
};

const ROLE_ORDER = ["SUPERADMIN", "ADMIN", "OPERATOR", "USER"];

const ROLE_BAR_CLASS = {
  SUPERADMIN: "bg-sky-500/20",
  ADMIN: "bg-indigo-500/20",
  OPERATOR: "bg-amber-500/20",
  USER: "bg-emerald-500/20",
};

function formatJobTypeLabel(rawType) {
  return String(rawType || "UNKNOWN")
    .toLowerCase()
    .split("_")
    .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : ""))
    .join(" ");
}

export function JobsStatusDonutChart({ entries = [] }) {
  const total = entries.reduce((sum, item) => sum + (Number(item.count) || 0), 0);
  const successCount = entries
    .filter((item) => item.status === "SUCCESS" || item.status === "COMPLETED")
    .reduce((sum, item) => sum + (Number(item.count) || 0), 0);
  const successRate = total > 0 ? Math.round((successCount / total) * 100) : 0;

  const size = 148;
  const radius = 56;
  const strokeWidth = 14;
  const circumference = 2 * Math.PI * radius;

  const segments = entries
    .filter((entry) => Number(entry.count) > 0)
    .reduce((acc, entry) => {
      const prevEnd = acc.length > 0 ? acc[acc.length - 1].endOffset : 0;
      const ratio = total > 0 ? Number(entry.count) / total : 0;
      const length = ratio * circumference;
      acc.push({
        ...entry,
        length,
        startOffset: prevEnd,
        endOffset: prevEnd + length,
        stroke: STATUS_HEX[entry.color] || STATUS_HEX.neutral,
      });
      return acc;
    }, []);

  return (
    <div
      data-testid="admin-chart-jobs-donut"
      className="flex flex-col sm:flex-row items-center gap-6"
    >
      <div className="relative shrink-0" style={{ width: size, height: size }}>
        <svg
          width={size}
          height={size}
          viewBox={`0 0 ${size} ${size}`}
          className="-rotate-90"
          role="img"
          aria-label={`Jobs by status donut chart, ${successRate}% success rate across ${total} jobs`}
        >
          <circle
            cx={size / 2}
            cy={size / 2}
            r={radius}
            fill="transparent"
            stroke="var(--color-surface-muted)"
            strokeWidth={strokeWidth}
          />
          {segments.map((seg) => (
            <circle
              key={seg.status}
              cx={size / 2}
              cy={size / 2}
              r={radius}
              fill="transparent"
              stroke={seg.stroke}
              strokeWidth={strokeWidth}
              strokeDasharray={`${Math.max(0, seg.length - 1.5)} ${circumference}`}
              strokeDashoffset={-seg.startOffset}
            />
          ))}
        </svg>
        <div className="absolute inset-0 flex flex-col items-center justify-center text-center pointer-events-none">
          <span className="text-2xl font-semibold font-mono tabular-nums text-[var(--color-text)]">
            {successRate}%
          </span>
          <span className="text-[11px] text-[var(--color-text-muted)]">
            Pass Rate
          </span>
        </div>
      </div>

      <div className="flex-1 w-full space-y-3">
        <CategoryBar
          segments={entries.map((entry) => ({
            label: entry.status,
            value: entry.count,
            color: entry.color,
          }))}
        />
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {entries.map((entry) => {
            const pct = total > 0 ? Math.round((entry.count / total) * 100) : 0;
            return (
              <div
                key={entry.status}
                className="flex items-center justify-between gap-2 rounded-md border border-[var(--color-border)] bg-[var(--color-surface-secondary)] px-3 py-2"
              >
                <Badge variant={entry.badgeVariant}>{entry.status}</Badge>
                <div className="text-right font-mono tabular-nums">
                  <span className="text-sm font-semibold text-[var(--color-text)]">
                    {formatNumber(entry.count)}
                  </span>
                  <span className="ml-1.5 text-[11px] text-[var(--color-text-muted)]">
                    ({pct}%)
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export function JobsTrendChart({ trend = [], windowDays = 14 }) {
  const [hoveredIndex, setHoveredIndex] = useState(null);
  const safeTrend = Array.isArray(trend) ? trend : [];

  const totalJobs = safeTrend.reduce((sum, d) => sum + (Number(d.total) || 0), 0);
  const totalSuccess = safeTrend.reduce((sum, d) => sum + (Number(d.success) || 0), 0);
  const passRate = totalJobs > 0 ? Math.round((totalSuccess / totalJobs) * 100) : 0;
  const maxDayTotal = Math.max(4, ...safeTrend.map((d) => Number(d.total) || 0));
  const peakDay = safeTrend.reduce(
    (best, d) => ((Number(d.total) || 0) > (Number(best?.total) || 0) ? d : best),
    null,
  );

  const svgWidth = 680;
  const svgHeight = 200;
  const padLeft = 36;
  const padRight = 12;
  const padTop = 14;
  const padBottom = 28;
  const plotW = svgWidth - padLeft - padRight;
  const plotH = svgHeight - padTop - padBottom;

  const yTicks = [0, Math.round(maxDayTotal / 2), maxDayTotal];
  const barSlotW = safeTrend.length > 0 ? plotW / safeTrend.length : plotW;
  const barW = Math.max(10, Math.min(28, barSlotW * 0.58));

  const activePoint =
    hoveredIndex !== null && safeTrend[hoveredIndex]
      ? safeTrend[hoveredIndex]
      : null;

  return (
    <Card data-testid="admin-chart-jobs-trend">
      <CardHeader className="pb-2">
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
          <div>
            <CardTitle>Job Execution Activity ({windowDays} Days)</CardTitle>
            <CardDescription>
              Daily pipeline volume split by outcome across all workspaces.
            </CardDescription>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <div className="rounded-md border border-[var(--color-border)] bg-[var(--color-surface-secondary)] px-2.5 py-1 font-mono tabular-nums">
              <span className="text-[var(--color-text-muted)] mr-1.5">Runs</span>
              <span className="font-semibold text-[var(--color-text)]">
                {formatNumber(totalJobs)}
              </span>
            </div>
            <div className="rounded-md border border-[var(--color-border)] bg-[var(--color-surface-secondary)] px-2.5 py-1 font-mono tabular-nums">
              <span className="text-[var(--color-text-muted)] mr-1.5">Pass</span>
              <span className="font-semibold text-emerald-500">{passRate}%</span>
            </div>
            {peakDay && peakDay.total > 0 && (
              <div className="rounded-md border border-[var(--color-border)] bg-[var(--color-surface-secondary)] px-2.5 py-1 font-mono tabular-nums">
                <span className="text-[var(--color-text-muted)] mr-1.5">Peak</span>
                <span className="font-semibold text-[var(--color-text)]">
                  {formatNumber(peakDay.total)} ({peakDay.label})
                </span>
              </div>
            )}
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-3">
        {safeTrend.length === 0 ? (
          <div className="rounded-md border border-dashed border-[var(--color-border)] bg-[var(--color-surface-secondary)] p-8 text-center text-sm text-[var(--color-text-muted)]">
            No timeline telemetry available yet.
          </div>
        ) : (
          <>
            <div className="w-full overflow-x-auto">
              <svg
                viewBox={`0 0 ${svgWidth} ${svgHeight}`}
                className="w-full h-[200px] min-w-[460px]"
                role="img"
                aria-label={`${windowDays}-day job execution stacked bar chart`}
                onMouseLeave={() => setHoveredIndex(null)}
              >
                {yTicks.map((tick) => {
                  const y = padTop + plotH - (tick / maxDayTotal) * plotH;
                  return (
                    <g key={tick}>
                      <line
                        x1={padLeft}
                        x2={svgWidth - padRight}
                        y1={y}
                        y2={y}
                        stroke="var(--color-border)"
                        strokeDasharray={tick === 0 ? undefined : "3 3"}
                        strokeWidth={1}
                      />
                      <text
                        x={padLeft - 8}
                        y={y + 4}
                        textAnchor="end"
                        fill="var(--color-text-muted)"
                        fontSize="10"
                        className="font-mono tabular-nums"
                      >
                        {tick}
                      </text>
                    </g>
                  );
                })}

                {safeTrend.map((day, idx) => {
                  const cx = padLeft + idx * barSlotW + barSlotW / 2;
                  const x = cx - barW / 2;
                  const isHovered = hoveredIndex === idx;

                  const successH = ((Number(day.success) || 0) / maxDayTotal) * plotH;
                  const failedH = ((Number(day.failed) || 0) / maxDayTotal) * plotH;
                  const otherH = ((Number(day.other) || 0) / maxDayTotal) * plotH;

                  const ySuccess = padTop + plotH - successH;
                  const yFailed = ySuccess - failedH;
                  const yOther = yFailed - otherH;

                  const showLabel =
                    safeTrend.length <= 10 ||
                    idx === 0 ||
                    idx === safeTrend.length - 1 ||
                    idx % 2 === 0;

                  return (
                    <g
                      key={day.date}
                      onMouseEnter={() => setHoveredIndex(idx)}
                      className="cursor-pointer"
                    >
                      <rect
                        x={padLeft + idx * barSlotW}
                        y={padTop}
                        width={barSlotW}
                        height={plotH}
                        fill={isHovered ? "var(--color-surface-secondary)" : "transparent"}
                        rx={4}
                      />

                      {day.total === 0 ? (
                        <rect
                          x={x}
                          y={padTop + plotH - 2}
                          width={barW}
                          height={2}
                          fill="var(--color-border)"
                          rx={1}
                        />
                      ) : (
                        <>
                          {successH > 0 && (
                            <rect
                              x={x}
                              y={ySuccess}
                              width={barW}
                              height={Math.max(2, successH)}
                              fill={STATUS_HEX.success}
                              rx={2}
                            />
                          )}
                          {failedH > 0 && (
                            <rect
                              x={x}
                              y={yFailed}
                              width={barW}
                              height={Math.max(2, failedH)}
                              fill={STATUS_HEX.danger}
                              rx={2}
                            />
                          )}
                          {otherH > 0 && (
                            <rect
                              x={x}
                              y={yOther}
                              width={barW}
                              height={Math.max(2, otherH)}
                              fill={STATUS_HEX.neutral}
                              rx={2}
                            />
                          )}
                        </>
                      )}

                      {showLabel && (
                        <text
                          x={cx}
                          y={svgHeight - 8}
                          textAnchor="middle"
                          fill={isHovered ? "var(--color-text)" : "var(--color-text-muted)"}
                          fontSize="10"
                          fontWeight={isHovered ? "600" : "400"}
                          className="font-mono tabular-nums"
                        >
                          {day.label}
                        </text>
                      )}
                    </g>
                  );
                })}
              </svg>
            </div>

            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-1 border-t border-[var(--color-border)] text-xs">
              <Legend
                items={[
                  { label: "Success", color: "success" },
                  { label: "Failed", color: "danger" },
                  { label: "Queued / Canceled", color: "neutral" },
                ]}
              />

              <div className="font-mono tabular-nums text-[var(--color-text-secondary)]">
                {activePoint ? (
                  <span>
                    {activePoint.label}:{" "}
                    <strong className="text-[var(--color-text)]">
                      {formatNumber(activePoint.total)}
                    </strong>{" "}
                    total ({formatNumber(activePoint.success)} ok,{" "}
                    {formatNumber(activePoint.failed)} failed,{" "}
                    {formatNumber(activePoint.other)} other)
                  </span>
                ) : (
                  <span className="text-[var(--color-text-muted)]">
                    Hover a bar to inspect daily counts
                  </span>
                )}
              </div>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}

export function JobTypesAndUsersCharts({ charts }) {
  const jobsByType = Array.isArray(charts?.jobsByType) ? charts.jobsByType : [];
  const usersByRoleRaw = Array.isArray(charts?.usersByRole) ? charts.usersByRole : [];
  const usersByStatus = charts?.usersByStatus || { active: 0, suspended: 0, locked: 0 };
  const tokenPool = charts?.tokenPool || {
    totalAllocated: 0,
    totalConsumed: 0,
    totalRemaining: 0,
  };

  const roleMap = new Map(usersByRoleRaw.map((r) => [r.role, Number(r.count) || 0]));
  const roleBars = ROLE_ORDER.map((role) => ({
    key: role,
    name: role,
    value: roleMap.get(role) || 0,
    barClassName: ROLE_BAR_CLASS[role] || "bg-[var(--color-primary)]/15",
  })).filter((entry) => entry.value > 0 || entry.key === "USER" || entry.key === "ADMIN");

  const tokenUtilization =
    tokenPool.totalAllocated > 0
      ? Math.min(100, Math.round((tokenPool.totalConsumed / tokenPool.totalAllocated) * 100))
      : 0;

  return (
    <section className="grid grid-cols-1 lg:grid-cols-2 gap-4">
      <Card data-testid="admin-chart-job-types">
        <CardHeader>
          <CardTitle>Pipeline Workload by Type</CardTitle>
          <CardDescription>
            Most frequently executed background jobs and total compute cost.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {jobsByType.length === 0 ? (
            <div className="rounded-md border border-dashed border-[var(--color-border)] bg-[var(--color-surface-secondary)] p-6 text-center text-sm text-[var(--color-text-muted)]">
              No pipeline execution types recorded yet.
            </div>
          ) : (
            <BarList
              data={jobsByType.map((item) => ({
                key: item.type,
                name: formatJobTypeLabel(item.type),
                value: item.count,
                computeTimeMs: item.computeTimeMs,
                barClassName: "bg-sky-500/15",
              }))}
              valueFormatter={(value) => `${formatNumber(value)} runs`}
            />
          )}
          {jobsByType.length > 0 && (
            <div className="mt-3 pt-2.5 border-t border-[var(--color-border)] flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--color-text-muted)]">
              <span>Top workload: {formatJobTypeLabel(jobsByType[0].type)}</span>
              <span className="font-mono tabular-nums">
                Compute: {formatComputeTimeMs(jobsByType[0].computeTimeMs)}
              </span>
            </div>
          )}
        </CardContent>
      </Card>

      <Card data-testid="admin-chart-user-distribution">
        <CardHeader>
          <CardTitle>Accounts &amp; Token Pool</CardTitle>
          <CardDescription>
            Role composition, account health status, and user token allocation.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-2">
            <div className="flex items-center justify-between text-xs text-[var(--color-text-muted)]">
              <span>Account Status Mix</span>
              <span className="font-mono tabular-nums">
                {formatNumber(usersByStatus.active)} active ·{" "}
                {formatNumber(usersByStatus.suspended)} suspended ·{" "}
                {formatNumber(usersByStatus.locked)} locked
              </span>
            </div>
            <CategoryBar
              segments={[
                { label: "Active", value: usersByStatus.active, color: "success" },
                { label: "Locked", value: usersByStatus.locked, color: "warning" },
                { label: "Suspended", value: usersByStatus.suspended, color: "danger" },
              ]}
            />
          </div>

          <div className="space-y-2">
            <div className="text-xs font-medium text-[var(--color-text-muted)]">
              Users by System Role
            </div>
            <BarList
              data={roleBars.map((item) => ({
                ...item,
                name: item.name,
              }))}
              valueFormatter={(value) => formatNumber(value)}
            />
          </div>

          <div className="flex items-center justify-between gap-4 rounded-md border border-[var(--color-border)] bg-[var(--color-surface-secondary)] p-3">
            <div className="flex items-center gap-3 min-w-0">
              <ProgressCircle
                value={tokenUtilization}
                max={100}
                radius={24}
                strokeWidth={5}
                color={tokenUtilization >= 85 ? "warning" : "primary"}
              >
                <span className="text-[10px] font-mono font-semibold tabular-nums text-[var(--color-text)]">
                  {tokenUtilization}%
                </span>
              </ProgressCircle>
              <div className="min-w-0">
                <div className="text-xs font-medium text-[var(--color-text)]">
                  User Token Pool Utilization
                </div>
                <div className="text-[11px] font-mono tabular-nums text-[var(--color-text-muted)]">
                  {formatNumber(tokenPool.totalConsumed)} /{" "}
                  {formatNumber(tokenPool.totalAllocated)} tokens consumed
                </div>
              </div>
            </div>
            <Badge variant={getSystemRoleBadgeVariant("ADMIN")} className="font-mono tabular-nums shrink-0">
              {formatNumber(tokenPool.totalRemaining)} left
            </Badge>
          </div>
        </CardContent>
      </Card>
    </section>
  );
}
