export const SEVERITIES = ["ALL", "CRITICAL", "HIGH", "MEDIUM", "LOW"];

export const SEVERITY_ORDER = {
  CRITICAL: 0,
  HIGH: 1,
  MEDIUM: 2,
  LOW: 3,
};

export const SEVERITY_META = {
  CRITICAL: {
    label: "Critical",
    badgeClass:
      "border-[var(--color-danger)]/35 bg-[var(--color-danger)]/10 text-[var(--color-danger)]",
    dotClass: "bg-[var(--color-danger)]",
  },
  HIGH: {
    label: "High",
    badgeClass:
      "border-[var(--color-warning)]/35 bg-[var(--color-warning)]/10 text-[var(--color-warning)]",
    dotClass: "bg-[var(--color-warning)]",
  },
  MEDIUM: {
    label: "Medium",
    badgeClass:
      "border-[var(--color-info)]/35 bg-[var(--color-info)]/10 text-[var(--color-info)]",
    dotClass: "bg-[var(--color-info)]",
  },
  LOW: {
    label: "Low",
    badgeClass:
      "border-[var(--color-border-strong)] bg-[var(--color-surface-secondary)] text-[var(--color-text-secondary)]",
    dotClass: "bg-[var(--color-text-muted)]",
  },
};

export const GRADE_META = {
  A: {
    label: "Excellent",
    className:
      "border-[var(--color-success)]/35 bg-[var(--color-success)]/10 text-[var(--color-success)]",
    barClass: "bg-[var(--color-success)]",
  },
  B: {
    label: "Good",
    className:
      "border-[var(--color-info)]/35 bg-[var(--color-info)]/10 text-[var(--color-info)]",
    barClass: "bg-[var(--color-info)]",
  },
  C: {
    label: "Moderate",
    className:
      "border-[var(--color-warning)]/35 bg-[var(--color-warning)]/10 text-[var(--color-warning)]",
    barClass: "bg-[var(--color-warning)]",
  },
  D: {
    label: "High Risk",
    className:
      "border-[var(--color-warning)]/45 bg-[var(--color-warning)]/15 text-[var(--color-warning)]",
    barClass: "bg-[var(--color-warning)]",
  },
  F: {
    label: "Critical Risk",
    className:
      "border-[var(--color-danger)]/35 bg-[var(--color-danger)]/10 text-[var(--color-danger)]",
    barClass: "bg-[var(--color-danger)]",
  },
};

export function formatDateTime(value) {
  if (!value) return "Never";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Unknown";
  return date.toLocaleString();
}

export function formatDuration(startedAt, finishedAt, computeTimeMs = null) {
  let ms = typeof computeTimeMs === "number" ? computeTimeMs : null;
  if (ms === null && startedAt && finishedAt) {
    const startMs = new Date(startedAt).getTime();
    const endMs = new Date(finishedAt).getTime();
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
      ms = endMs - startMs;
    }
  }
  if (ms === null || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const mins = Math.floor(seconds / 60);
  const rem = Math.round(seconds % 60);
  return `${mins}m ${rem}s`;
}

export function extractCategories(findings = []) {
  const counts = new Map();
  for (const item of findings || []) {
    const cat = String(item?.category || "General Security");
    counts.set(cat, (counts.get(cat) || 0) + 1);
  }
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

export function filterFindings(
  findings = [],
  { severity = "ALL", category = "ALL", source = "ALL", query = "" } = {},
) {
  const q = String(query || "").trim().toLowerCase();
  return (findings || []).filter((item) => {
    if (severity !== "ALL" && String(item?.severity || "").toUpperCase() !== severity) {
      return false;
    }
    if (category !== "ALL" && String(item?.category || "") !== category) {
      return false;
    }
    if (source !== "ALL" && String(item?.source || "STATIC").toUpperCase() !== source) {
      return false;
    }
    if (!q) return true;
    const haystack = [
      item?.type,
      item?.title,
      item?.file,
      item?.description,
      item?.cwe,
      item?.owasp,
      item?.category,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return haystack.includes(q);
  });
}

export function filterRules(rules = [], { severity = "ALL", query = "" } = {}) {
  const q = String(query || "").trim().toLowerCase();
  return (rules || []).filter((rule) => {
    if (severity !== "ALL" && String(rule?.severity || "").toUpperCase() !== severity) {
      return false;
    }
    if (!q) return true;
    const haystack = [
      rule?.id,
      rule?.type,
      rule?.title,
      rule?.category,
      rule?.cwe,
      rule?.owasp,
      rule?.description,
      rule?.remediation,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return haystack.includes(q);
  });
}

export function groupFindingsByFile(findings = []) {
  const groups = new Map();

  for (const item of findings || []) {
    const file = item?.file || "unknown";
    if (!groups.has(file)) {
      groups.set(file, {
        file,
        findings: [],
        maxSeverity: "LOW",
        counts: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 },
      });
    }
    const group = groups.get(file);
    const sev = String(item?.severity || "MEDIUM").toUpperCase();
    group.findings.push(item);
    group.counts[sev] = (group.counts[sev] || 0) + 1;
    if ((SEVERITY_ORDER[sev] ?? 99) < (SEVERITY_ORDER[group.maxSeverity] ?? 99)) {
      group.maxSeverity = sev;
    }
  }

  return [...groups.values()].sort((a, b) => {
    const sevDiff =
      (SEVERITY_ORDER[a.maxSeverity] ?? 99) - (SEVERITY_ORDER[b.maxSeverity] ?? 99);
    if (sevDiff !== 0) return sevDiff;
    const countDiff = b.findings.length - a.findings.length;
    if (countDiff !== 0) return countDiff;
    return a.file.localeCompare(b.file);
  });
}

export function triggerBrowserDownload({ content, contentType, filename }) {
  if (typeof document === "undefined" || typeof URL === "undefined") return;
  const blob = new Blob([content], { type: contentType || "text/plain;charset=utf-8" });
  const href = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = filename || "covai-security-report.json";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(href);
}
