import { useState } from "react";
import { SegmentedFilter } from "../primitives/SegmentedFilter.jsx";
import { ZonePanel } from "../primitives/ZonePanel.jsx";
import { fmtPct } from "../../../../services/unifiedDashboard/format.js";

function fmtRunDate(ts) {
  const d = new Date(Number(ts));
  return Number.isFinite(d.getTime()) ? ` (${d.toLocaleDateString("en-GB")})` : "";
}

export function CoverageTrendChart({
  trendData,
  loading = false,
  className = "",
}) {
  const [viewMode, setViewMode] = useState("trend"); // 'trend' | 'before_after'
  const [activeMetric, setActiveMetric] = useState("coverage"); // 'coverage' | 'pass_rate'
  const [hoveredIdx, setHoveredIdx] = useState(null);
  const [hiddenSeries, setHiddenSeries] = useState(() => new Set());

  // Only real historical points are charted; with none we show the empty state (no synthetic "Current" point).
  const series = trendData?.series || [];

  const SERIES_DEFS = {
    coverage: [
      { key: "unit", label: "Unit Code Coverage", color: "var(--ud-unit)", get: (d) => d.unitCoverage, width: "2.5", r: "3.5" },
      { key: "integration", label: "API Endpoint Coverage", color: "var(--ud-integration)", get: (d) => d.integrationCoverage, width: "2", r: "3" },
      { key: "system", label: "System Flow Coverage", color: "var(--ud-system)", get: (d) => d.systemCoverage, width: "2", r: "3" },
    ],
    pass_rate: [
      { key: "pass", label: "Multi-Suite Pass Rate %", color: "var(--ud-pass)", get: (d) => d.passRate, width: "2.5", r: "3.5" },
    ],
  };
  const activeDefs = SERIES_DEFS[activeMetric] || SERIES_DEFS.coverage;
  const visibleDefs = activeDefs.filter((def) => !hiddenSeries.has(def.key));
  const toggleSeries = (key) =>
    setHiddenSeries((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const hoveredPt = hoveredIdx != null ? series[hoveredIdx] : null;
  const beforeAfter = trendData?.beforeAfter || {
    before: { unit: 0, integration: 0, system: 0, unitPassRate: 0, integrationPassRate: 0, systemPassRate: 0 },
    after: { unit: 0, integration: 0, system: 0, unitPassRate: 0, integrationPassRate: 0, systemPassRate: 0 },
  };

  // SVG dimensions — padRight increased to 48px (+28px) to prevent right-most X-axis label clipping
  const svgWidth = 540;
  const svgHeight = 220;
  const padLeft = 42;
  const padRight = 48;
  const padTop = 20;
  const padBottom = 32;

  const chartW = svgWidth - padLeft - padRight;
  const chartH = svgHeight - padTop - padBottom;

  // Coordinate scaling: Y-axis 0% - 100%
  const getY = (val) => {
    const safe = Math.max(0, Math.min(100, Number(val) || 0));
    return padTop + chartH - (safe / 100) * chartH;
  };

  const getX = (idx, total) => {
    if (total <= 1) return padLeft + chartW / 2;
    return padLeft + (idx / (total - 1)) * chartW;
  };

  // Build SVG path string for a line
  const makePath = (accessor) => {
    if (series.length === 0) return "";
    return series
      .map((pt, i) => {
        const x = getX(i, series.length);
        const y = getY(accessor(pt));
        return `${i === 0 ? "M" : "L"} ${x} ${y}`;
      })
      .join(" ");
  };

  const makeAreaPath = (accessor) => {
    if (series.length < 2) return "";
    const line = makePath(accessor);
    const firstX = getX(0, series.length);
    const lastX = getX(series.length - 1, series.length);
    const baseY = padTop + chartH;
    return `${line} L ${lastX} ${baseY} L ${firstX} ${baseY} Z`;
  };
  const unitAreaPath = hiddenSeries.has("unit") ? "" : makeAreaPath((d) => d.unitCoverage);
  const passAreaPath = hiddenSeries.has("pass") ? "" : makeAreaPath((d) => d.passRate);

  return (
    <ZonePanel
      id="ud-zone-trend"
      title="Coverage & Quality Trends"
      description="Historical trajectory & Before / After comparison"
      contentClassName="p-4"
      className={`h-full ${className}`}
      actions={
        <div className="flex items-center gap-2 ud-no-print">
          <SegmentedFilter
            idPrefix="ud-trend-view"
            options={[
              { label: "Trend", value: "trend" },
              { label: "Before / After", value: "before_after" },
            ]}
            value={viewMode}
            onChange={setViewMode}
            size="sm"
          />
          <SegmentedFilter
            idPrefix="ud-trend-metric"
            options={[
              { label: "Coverage", value: "coverage" },
              { label: "Pass Rate", value: "pass_rate" },
            ]}
            value={activeMetric}
            onChange={setActiveMetric}
            size="sm"
          />
        </div>
      }
    >
      {loading && series.length === 0 ? (
        <div className="space-y-3">
          <div className="relative w-full overflow-hidden">
            <svg
              viewBox={`0 0 ${svgWidth} ${svgHeight}`}
              className="w-full h-auto select-none"
              role="img"
              aria-label="Loading trend chart"
            >
              {[0, 25, 50, 75, 100].map((tick) => {
                const y = getY(tick);
                return (
                  <g key={tick}>
                    <line
                      x1={padLeft}
                      y1={y}
                      x2={svgWidth - padRight}
                      y2={y}
                      stroke="var(--ud-border)"
                      strokeDasharray="3 3"
                      strokeWidth="1"
                    />
                    <text
                      x={padLeft - 8}
                      y={y + 3}
                      textAnchor="end"
                      fill="var(--ud-text-muted)"
                      fontSize="10"
                      fontFamily="var(--font-mono)"
                    >
                      {tick}%
                    </text>
                  </g>
                );
              })}
              <text
                x={padLeft + chartW / 2}
                y={padTop + chartH / 2}
                textAnchor="middle"
                fill="var(--ud-text-muted)"
                fontSize="11"
                fontFamily="var(--font-mono)"
              >
                Loading trend metrics...
              </text>
            </svg>
          </div>
          <div className="flex items-center justify-between pt-2 border-t border-[var(--ud-border)] text-[11px] font-mono text-[var(--ud-text-muted)]">
            <span>Unit · Integration · System E2E</span>
            <span>--</span>
          </div>
        </div>
      ) : series.length === 0 ? (
        <div className="h-[220px] flex flex-col items-center justify-center text-center p-4 gap-2.5">
          <p className="text-xs font-semibold text-[var(--ud-text)]">
            No Historical Trend Points Recorded Yet
          </p>
          <p className="text-[11px] text-[var(--ud-text-muted)] max-w-xs font-sans">
            Execute Unit, Integration, or System E2E test suites to record chronological coverage and pass rate trend points.
          </p>
        </div>
      ) : viewMode === "trend" ? (
        <div className="space-y-3">
          {/* SVG Trend Line Chart */}
          <div className="relative w-full overflow-hidden">
            <svg
              viewBox={`0 0 ${svgWidth} ${svgHeight}`}
              className="w-full h-auto select-none"
              role="img"
              aria-label="Multi-tier coverage trend chart over recent test runs"
            >
              {/* Horizontal grid lines & Y-axis labels */}
              {[0, 25, 50, 75, 100].map((tick) => {
                const y = getY(tick);
                return (
                  <g key={tick}>
                    <line
                      x1={padLeft}
                      y1={y}
                      x2={svgWidth - padRight}
                      y2={y}
                      stroke="var(--ud-border)"
                      strokeDasharray="3 3"
                      strokeWidth="1"
                    />
                    <text
                      x={padLeft - 8}
                      y={y + 3}
                      textAnchor="end"
                      fill="var(--ud-text-muted)"
                      fontSize="10"
                      fontFamily="var(--font-mono)"
                    >
                      {tick}%
                    </text>
                  </g>
                );
              })}

              {/* X-axis run labels — last label anchored slightly inward or end-aligned so '#6 (Current)' is never clipped */}
              {series.map((pt, i) => {
                const isLast = i === series.length - 1;
                const isFirst = i === 0 && series.length > 1;
                const x = getX(i, series.length);
                return (
                  <text
                    key={i}
                    x={isLast ? x + 12 : x}
                    y={svgHeight - 8}
                    textAnchor={isLast ? "end" : isFirst ? "start" : "middle"}
                    fill="var(--ud-text-muted)"
                    fontSize="10"
                    fontFamily="var(--font-mono)"
                  >
                    {pt.runLabel?.replace("Run ", "")}
                  </text>
                );
              })}

              {/* Data Lines */}
              {activeMetric === "coverage" && unitAreaPath && (
                <path d={unitAreaPath} fill="var(--ud-unit)" fillOpacity="0.08" />
              )}
              {activeMetric === "pass_rate" && passAreaPath && (
                <path d={passAreaPath} fill="var(--ud-pass)" fillOpacity="0.08" />
              )}
              {[...visibleDefs].reverse().map((def) => (
                <path
                  key={def.key}
                  d={makePath(def.get)}
                  fill="none"
                  stroke={def.color}
                  strokeWidth={def.width}
                  strokeLinecap="round"
                />
              ))}

              {/* Hover columns: one per run so the readout covers every visible series */}
              {series.map((pt, i) => {
                const x = getX(i, series.length);
                const colW = series.length > 1 ? chartW / (series.length - 1) : chartW;
                return (
                  <rect
                    key={`hover-${i}`}
                    x={x - colW / 2}
                    y={padTop}
                    width={colW}
                    height={chartH}
                    fill={hoveredIdx === i ? "var(--ud-text-muted)" : "transparent"}
                    fillOpacity="0.08"
                    onMouseEnter={() => setHoveredIdx(i)}
                    onMouseLeave={() => setHoveredIdx(null)}
                  />
                );
              })}

              {/* Interactive Points */}
              {series.map((pt, i) => {
                const x = getX(i, series.length);
                return (
                  <g key={i}>
                    {visibleDefs.map((def) => (
                      <circle
                        key={def.key}
                        cx={x}
                        cy={getY(def.get(pt))}
                        r={def.r}
                        fill="var(--ud-surface)"
                        stroke={def.color}
                        strokeWidth="2"
                        onMouseEnter={() => setHoveredIdx(i)}
                        onMouseLeave={() => setHoveredIdx(null)}
                        className="cursor-pointer"
                      />
                    ))}
                  </g>
                );
              })}
            </svg>
          </div>

          {/* Interactive Legend & Tooltip readout */}
          <div className="flex flex-wrap items-center justify-between gap-3 text-xs pt-1 border-t border-[var(--ud-border)]">
            <div className="flex flex-wrap items-center gap-3" role="group" aria-label="Chart series">
              {activeDefs.map((def) => {
                const hidden = hiddenSeries.has(def.key);
                return (
                  <button
                    key={def.key}
                    type="button"
                    aria-pressed={!hidden}
                    title={hidden ? `Show ${def.label}` : `Hide ${def.label}`}
                    onClick={() => toggleSeries(def.key)}
                    className={`flex items-center gap-1.5 font-sans text-xs rounded-md px-1.5 py-0.5 transition-colors duration-150 hover:bg-[var(--ud-surface-2)] focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--ud-text-muted)] ${
                      hidden ? "opacity-40 line-through" : ""
                    }`}
                  >
                    <span className="w-2.5 h-1 rounded-full" style={{ backgroundColor: def.color }} />
                    <span className="text-[var(--ud-text-muted)]">{def.label}</span>
                  </button>
                );
              })}
            </div>

            {/* Hovered run readout: every visible series */}
            <div
              className="font-mono text-xs text-[var(--ud-text)] font-semibold min-h-4 tabular-nums"
              aria-live="polite"
            >
              {hoveredPt
                ? `${hoveredPt.runLabel}${fmtRunDate(hoveredPt.timestamp)} | ${
                    visibleDefs.length
                      ? visibleDefs.map((def) => `${def.label}: ${fmtPct(def.get(hoveredPt))}`).join(" | ")
                      : "No visible series"
                  }`
                : ""}
            </div>
          </div>
        </div>
      ) : (
        /* Before / After Clustered Comparison View */
        <div className="space-y-4 py-2">
          <p className="text-xs text-[var(--ud-text-muted)] font-sans">
            {activeMetric === "pass_rate"
              ? "Comparison of test suite pass rates between initial baseline run and latest run."
              : "Comparison of coverage metrics between initial baseline run and latest run."}
          </p>

          <div className="space-y-3">
            {(activeMetric === "pass_rate"
              ? [
                  {
                    label: "Unit Suite Pass Rate",
                    before: beforeAfter.before.unitPassRate ?? beforeAfter.before.unit ?? 0,
                    after: beforeAfter.after.unitPassRate ?? beforeAfter.after.unit ?? 0,
                    color: "var(--ud-unit)",
                  },
                  {
                    label: "Integration API Pass Rate",
                    before:
                      beforeAfter.before.integrationPassRate ??
                      beforeAfter.before.integration ??
                      0,
                    after:
                      beforeAfter.after.integrationPassRate ??
                      beforeAfter.after.integration ??
                      0,
                    color: "var(--ud-integration)",
                  },
                  {
                    label: "System E2E Pass Rate",
                    before: beforeAfter.before.systemPassRate ?? beforeAfter.before.system ?? 0,
                    after: beforeAfter.after.systemPassRate ?? beforeAfter.after.system ?? 0,
                    color: "var(--ud-system)",
                  },
                ]
              : [
                  {
                    label: "Unit Code Coverage",
                    before: beforeAfter.before.unit ?? 0,
                    after: beforeAfter.after.unit ?? 0,
                    color: "var(--ud-unit)",
                  },
                  {
                    label: "API Endpoint Coverage",
                    before: beforeAfter.before.integration ?? 0,
                    after: beforeAfter.after.integration ?? 0,
                    color: "var(--ud-integration)",
                  },
                  {
                    label: "System Flow Coverage",
                    before: beforeAfter.before.system ?? 0,
                    after: beforeAfter.after.system ?? 0,
                    color: "var(--ud-system)",
                  },
                ]
            ).map((row, idx) => {
              const diff = Number(((Number(row.after) || 0) - (Number(row.before) || 0)).toFixed(1));
              return (
                <div key={idx} className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-semibold text-[var(--ud-text)]">
                      {row.label}
                    </span>
                    <span
                      className={`font-mono text-xs tabular-nums font-semibold ${
                        diff > 0
                          ? "text-[var(--ud-pass)]"
                          : diff < 0
                          ? "text-[var(--ud-fail)]"
                          : "text-[var(--ud-text-muted)]"
                      }`}
                    >
                      {diff > 0 ? `+${diff}%` : `${diff}%`}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-3 text-xs">
                    {/* Before */}
                    <div className="space-y-1">
                      <div className="flex justify-between text-[11px] text-[var(--ud-text-muted)] font-mono">
                        <span>Baseline:</span>
                        <span>{fmtPct(row.before)}</span>
                      </div>
                      <div className="w-full bg-[var(--ud-surface-2)] h-2 rounded-full overflow-hidden border border-[var(--ud-border)]">
                        <div
                          className="h-full bg-[var(--ud-text-muted)]/50 rounded-full"
                          style={{ width: `${Math.min(100, Math.max(0, Number(row.before) || 0))}%` }}
                        />
                      </div>
                    </div>

                    {/* After */}
                    <div className="space-y-1">
                      <div className="flex justify-between text-[11px] text-[var(--ud-text)] font-mono font-semibold">
                        <span>Current:</span>
                        <span>{fmtPct(row.after)}</span>
                      </div>
                      <div className="w-full bg-[var(--ud-surface-2)] h-2 rounded-full overflow-hidden border border-[var(--ud-border)]">
                        <div
                          className="h-full rounded-full"
                          style={{
                            width: `${Math.min(100, Math.max(0, Number(row.after) || 0))}%`,
                            backgroundColor: row.color,
                          }}
                        />
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </ZonePanel>
  );
}

export default CoverageTrendChart;
