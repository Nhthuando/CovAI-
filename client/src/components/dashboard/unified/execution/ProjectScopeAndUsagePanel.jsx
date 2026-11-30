import { Code2, Files, FunctionSquare, Route, Timer } from "lucide-react";
import { ZonePanel } from "../primitives/ZonePanel.jsx";
import { fmtCount, fmtDuration } from "../../../../services/unifiedDashboard/format.js";

const LEVELS = [
  { key: "unit", label: "Unit tests" },
  { key: "integration", label: "Integration tests" },
  { key: "system", label: "System tests" },
  { key: "aiEvaluation", label: "AI evaluation" },
];

const metricCards = [
  { key: "sourceFiles", label: "Source files", icon: Files },
  { key: "sourceLines", label: "Source lines", icon: Code2 },
  { key: "functions", label: "Functions", icon: FunctionSquare },
  { key: "apiEndpoints", label: "API endpoints", icon: Route },
];

function formatTokens(value) {
  const count = Number(value || 0);
  return count > 0 ? fmtCount(count) : "—";
}

export function ProjectScopeAndUsagePanel({ projectSize = {}, resourceUsage = {}, loading = false, className = "" }) {
  const totalUsage = LEVELS.reduce(
    (total, { key }) => {
      const row = resourceUsage[key] || {};
      total.runtimeMs += Number(row.runtimeMs || 0);
      total.jobCount += Number(row.jobCount || 0);
      total.promptTokens += Number(row.promptTokens || 0);
      total.completionTokens += Number(row.completionTokens || 0);
      total.totalTokens += Number(row.totalTokens || 0);
      return total;
    },
    { runtimeMs: 0, jobCount: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 },
  );

  return (
    <ZonePanel
      id="ud-zone-project-scope"
      title="Project Scope & Test Cost"
      description="Measured source size, execution time, and provider-reported AI tokens"
      className={className}
      contentClassName="p-0"
    >
      <div className="grid grid-cols-2 gap-px border-b border-[var(--ud-border)] bg-[var(--ud-border)] sm:grid-cols-4">
        {metricCards.map(({ key, label, icon: Icon }) => (
          <div key={key} className="bg-[var(--ud-surface)] px-4 py-3">
            <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-[var(--ud-text-muted)]">
              <Icon size={13} />
              <span>{label}</span>
            </div>
            <div className="mt-1 font-mono text-lg font-semibold tabular-nums text-[var(--ud-text)]">
              {loading ? "—" : fmtCount(projectSize[key] || 0)}
            </div>
          </div>
        ))}
      </div>

      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-left">
          <thead>
            <tr className="border-b border-[var(--ud-border)] bg-[var(--ud-surface-2)]/50 text-[11px] font-semibold uppercase tracking-wider text-[var(--ud-text-muted)]">
              <th className="px-4 py-2.5">Level</th>
              <th className="px-3 py-2.5 text-right">Runtime</th>
              <th className="px-3 py-2.5 text-right">Jobs</th>
              <th className="px-3 py-2.5 text-right">Prompt tokens</th>
              <th className="px-3 py-2.5 text-right">Output tokens</th>
              <th className="px-4 py-2.5 text-right">Total tokens</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--ud-border)] text-xs">
            {LEVELS.map(({ key, label }) => {
              const row = resourceUsage[key] || {};
              return (
                <tr key={key} className="transition-colors duration-150 hover:bg-[var(--ud-surface-2)]/50">
                  <td className="px-4 py-2.5 font-medium text-[var(--ud-text)]">{label}</td>
                  <td className="px-3 py-2.5 text-right font-mono tabular-nums text-[var(--ud-text)]">
                    {loading ? "—" : Number(row.runtimeMs || 0) > 0 ? fmtDuration(row.runtimeMs) : "—"}
                  </td>
                  <td className="px-3 py-2.5 text-right font-mono tabular-nums text-[var(--ud-text-muted)]">
                    {loading ? "—" : fmtCount(row.jobCount || 0)}
                  </td>
                  <td className="px-3 py-2.5 text-right font-mono tabular-nums text-[var(--ud-text-muted)]">{formatTokens(row.promptTokens)}</td>
                  <td className="px-3 py-2.5 text-right font-mono tabular-nums text-[var(--ud-text-muted)]">{formatTokens(row.completionTokens)}</td>
                  <td className="px-4 py-2.5 text-right font-mono font-semibold tabular-nums text-[var(--ud-text)]">{formatTokens(row.totalTokens)}</td>
                </tr>
              );
            })}
            <tr className="border-t-2 border-[var(--ud-border)] bg-[var(--ud-surface-2)]/60">
              <td className="px-4 py-2.5 font-semibold text-[var(--ud-text)]">All levels</td>
              <td className="px-3 py-2.5 text-right font-mono font-semibold tabular-nums text-[var(--ud-text)]">
                {loading ? "—" : totalUsage.runtimeMs > 0 ? fmtDuration(totalUsage.runtimeMs) : "—"}
              </td>
              <td className="px-3 py-2.5 text-right font-mono font-semibold tabular-nums text-[var(--ud-text)]">
                {loading ? "—" : fmtCount(totalUsage.jobCount)}
              </td>
              <td className="px-3 py-2.5 text-right font-mono font-semibold tabular-nums text-[var(--ud-text)]">{formatTokens(totalUsage.promptTokens)}</td>
              <td className="px-3 py-2.5 text-right font-mono font-semibold tabular-nums text-[var(--ud-text)]">{formatTokens(totalUsage.completionTokens)}</td>
              <td className="px-4 py-2.5 text-right font-mono font-semibold tabular-nums text-[var(--ud-text)]">{formatTokens(totalUsage.totalTokens)}</td>
            </tr>
          </tbody>
        </table>
      </div>

      {!loading && !projectSize.available && (
        <div className="flex items-center gap-2 border-t border-[var(--ud-border)] px-4 py-3 text-xs text-[var(--ud-text-muted)]">
          <Timer size={13} />
          <span>Project size will appear after the queued source analysis completes.</span>
        </div>
      )}
    </ZonePanel>
  );
}

export default ProjectScopeAndUsagePanel;
