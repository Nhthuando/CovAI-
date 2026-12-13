import { computeFourMetricAveragePct } from "../../../../../shared/coverageAverage.js";

const metrics = ["branches", "lines", "functions", "statements"];

export function measuredCoverage(coverage) {
  const tiers = coverage?.tiers ?? coverage;
  const scoped = [tiers?.frontend, tiers?.backend].filter(Boolean);
  const incomplete = scoped.some(tier => tier.status && tier.status !== "MEASURED" &&
    !tier.reasonCodes?.includes("TIER_NOT_SELECTED"));
  const breakdown = {};
  for (const metric of metrics) {
    let total = 0;
    let covered = 0;
    for (const tier of ["frontend", "backend"]) {
      const counter = tiers?.[tier]?.counters?.[metric];
      if (counter?.covered == null || !(counter.total > 0)) continue;
      const count = Number(counter.covered);
      if (!Number.isFinite(count) || count < 0 || count > counter.total) continue;
      covered += count;
      total += Number(counter.total);
    }
    const fallback = coverage?.[metric + "Pct"] ??
      (metric === "functions" ? coverage?.funcsPct : metric === "statements" ? coverage?.stmtsPct : null);
    // Legacy summaries may have percentages only. With tier data, an empty
    // denominator cannot establish coverage even if the API defaults to 100.
    const value = total > 0 ? covered * 100 / total : scoped.length ? null : fallback;
    breakdown[metric] = value != null && value !== "" && Number(value) >= 0 && Number(value) <= 100
      ? Number(value) : null;
  }
  const complete = metrics.every(key => breakdown[key] != null);
  return {
    breakdown,
    average: complete && !incomplete ? computeFourMetricAveragePct(breakdown) : null,
    measured: metrics.some(key => breakdown[key] != null),
  };
}

export function coverageGoal(average) {
  if (average == null) return "Target >95% · Awaiting all four metrics";
  return average > 95 ? "Target >95% met" : "Target >95% not yet met";
}

export const formatMetric = value => value == null ? "—" : Number(value).toFixed(0) + "%";
