const CSV_FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;

export const sanitizeExportFilename = (baseName, ext) => {
  const safeBase =
    String(baseName || "security-scan")
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "security-scan";
  return `${safeBase}.${ext}`;
};

const escapeCsvCell = (value) => {
  if (value === null || value === undefined) return "";
  let str = String(value);
  if (CSV_FORMULA_PREFIX_RE.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
};

export const formatSecurityReportJson = (report) =>
  JSON.stringify(
    {
      schemaVersion: "1.0",
      exportedAt: new Date().toISOString(),
      projectId: report?.projectId || null,
      snapshotId: report?.snapshotId || null,
      summary: report?.summary || {},
      aiReview: report?.aiReview || null,
      findings: report?.findings || [],
    },
    null,
    2,
  );

export const formatSecurityReportCsv = (report) => {
  const headers = [
    "severity",
    "type",
    "category",
    "cwe",
    "owasp",
    "source",
    "file",
    "line",
    "description",
    "remediation",
  ];
  const rows = [headers.join(",")];

  for (const item of report?.findings || []) {
    rows.push(
      [
        item.severity,
        item.type,
        item.category,
        item.cwe || "",
        item.owasp || "",
        item.source || "STATIC",
        item.file || "",
        item.line ?? "",
        item.description || "",
        item.remediation || "",
      ]
        .map(escapeCsvCell)
        .join(","),
    );
  }

  return rows.join("\r\n");
};

export const formatSecurityReportMarkdown = (report) => {
  const summary = report?.summary || {};
  const bySev = summary.bySeverity || {};
  const findings = report?.findings || [];
  const lines = [
    "# CovAI Security Scan Report",
    "",
    `- **Project ID:** \`${report?.projectId || "unknown"}\``,
    `- **Snapshot ID:** \`${report?.snapshotId || "none"}\``,
    `- **Security Score:** ${summary.score ?? 100}/100 (Grade **${summary.grade || "A"}**)`,
    `- **Total Findings:** ${summary.total ?? findings.length}`,
    `- **Files Affected:** ${summary.filesAffected ?? 0}${summary.filesScanned !== null && summary.filesScanned !== undefined ? ` / ${summary.filesScanned} scanned` : ""}`,
    `- **Scanned At:** ${summary.scannedAt ? new Date(summary.scannedAt).toISOString() : "Never"}`,
    "",
    "## Severity Breakdown",
    "",
    "| Critical | High | Medium | Low |",
    "| --- | --- | --- | --- |",
    `| ${bySev.CRITICAL ?? 0} | ${bySev.HIGH ?? 0} | ${bySev.MEDIUM ?? 0} | ${bySev.LOW ?? 0} |`,
    "",
  ];

  if (findings.length === 0) {
    lines.push("## Findings", "", "No security vulnerabilities detected.");
    return lines.join("\n");
  }

  lines.push("## Detailed Findings", "");
  findings.forEach((f, idx) => {
    const location = f.line ? `${f.file}:${f.line}` : f.file;
    lines.push(
      `### ${idx + 1}. [${f.severity}] ${f.title || f.type} (\`${location}\`)`,
      "",
      `- **Rule:** \`${f.type}\`${f.ruleId ? ` (${f.ruleId})` : ""} | **Source:** ${f.source || "STATIC"}`,
      `- **Classification:** ${[f.category, f.cwe, f.owasp].filter(Boolean).join(" | ") || "General"}`,
      `- **Details:** ${f.description}`,
      ...(f.remediation ? [`- **Remediation:** ${f.remediation}`] : []),
      "",
    );
  });

  return lines.join("\n");
};
