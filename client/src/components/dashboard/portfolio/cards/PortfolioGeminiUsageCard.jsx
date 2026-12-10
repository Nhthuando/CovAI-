import { Cpu } from "lucide-react";

const formatCompactTokens = (value) => {
  const num = Number(value || 0);
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(Math.round(num));
};

export function PortfolioGeminiUsageCard({ usage = null }) {
  const pool = Number(usage?.totalQuotaPool || 0);
  const used = Number(usage?.totalEffectiveUsedTokens || 0);
  const requests = Number(usage?.totalRequests || 0);
  const models = Array.isArray(usage?.models) ? usage.models : [];
  const usedPct = pool > 0 ? Math.min(100, Math.round((used / pool) * 100)) : 0;

  return (
    <div className="ps-panel p-4 sm:p-5 space-y-3">
      <div className="flex items-center justify-between pb-2.5 border-b border-[var(--ps-line)]">
        <div className="flex items-center gap-2">
          <Cpu size={14} className="text-[var(--ps-cobalt)]" />
          <h3 className="text-xs font-semibold text-[var(--ps-ink)]">
            AI Model Token Usage
          </h3>
        </div>
        <span className="text-[11px] ps-mono tabular-nums text-[var(--ps-ink-muted)]">
          {requests} {requests === 1 ? "call" : "calls"}
        </span>
      </div>

      <div className="space-y-1.5">
        <div className="flex items-center justify-between text-[11px] ps-mono tabular-nums">
          <span className="text-[var(--ps-ink-muted)]">Daily Pool</span>
          <span className="text-[var(--ps-ink)] font-semibold">
            {formatCompactTokens(used)} / {pool > 0 ? formatCompactTokens(pool) : "—"} tok ({usedPct}%)
          </span>
        </div>
        <div className="h-1.5 w-full rounded-sm bg-[var(--ps-surface-2)] overflow-hidden">
          <div
            className="h-full bg-[var(--ps-cobalt)] transition-all duration-150"
            style={{ width: `${Math.min(100, Math.max(used > 0 ? 2 : 0, usedPct))}%` }}
          />
        </div>
      </div>

      {models.length === 0 ? (
        <div className="text-[11px] text-[var(--ps-ink-muted)] pt-1">
          No model calls recorded yet today.
        </div>
      ) : (
        <div className="space-y-2 pt-1">
          {models.slice(0, 4).map((item) => (
            <div key={item.model} className="space-y-1">
              <div className="flex items-center justify-between gap-2 text-[11px] ps-mono tabular-nums">
                <span className="text-[var(--ps-ink)] truncate" title={item.model}>
                  {item.model}
                </span>
                <span className="text-[var(--ps-ink-muted)] shrink-0">
                  {formatCompactTokens(item.totalTokens)} tok ({item.sharePct}%)
                </span>
              </div>
              <div className="h-1 w-full rounded-sm bg-[var(--ps-surface-2)] overflow-hidden">
                <div
                  className="h-full bg-[var(--ps-emerald)]"
                  style={{ width: `${Math.min(100, Math.max(2, Number(item.sharePct || 0)))}%` }}
                />
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default PortfolioGeminiUsageCard;
