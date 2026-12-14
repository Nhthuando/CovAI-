import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  SEVERITY_META,
  GRADE_META,
  extractCategories,
  filterFindings,
  filterRules,
  formatDuration,
  groupFindingsByFile,
} from "./securityScanUtils.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

test("securityScanUtils filters, groups by file, extracts categories & formats durations", () => {
  const sampleFindings = [
    {
      id: "1",
      type: "SQL_INJECTION_RISK",
      title: "Dynamic SQL Query Construction",
      severity: "HIGH",
      category: "Injection",
      cwe: "CWE-89",
      source: "STATIC",
      file: "server/src/db.js",
      line: 22,
      description: "Template interpolation in query",
    },
    {
      id: "2",
      type: "IDOR",
      title: "Insecure Direct Object Reference",
      severity: "CRITICAL",
      category: "Access Control",
      cwe: "CWE-639",
      source: "AI",
      file: "server/src/routes/orders.js",
      line: 10,
      description: "Missing owner verification",
    },
    {
      id: "3",
      type: "XSS_RISK",
      title: "Unsafe HTML Sink",
      severity: "MEDIUM",
      category: "Cross-Site Scripting",
      cwe: "CWE-79",
      source: "STATIC",
      file: "server/src/db.js",
      line: 55,
      description: "HTML string concatenation",
    },
  ];

  assert.equal(filterFindings(sampleFindings, { severity: "CRITICAL" }).length, 1);
  assert.equal(filterFindings(sampleFindings, { source: "AI" })[0].id, "2");
  assert.equal(filterFindings(sampleFindings, { category: "Injection" })[0].id, "1");
  assert.equal(filterFindings(sampleFindings, { query: "CWE-639" })[0].id, "2");

  const categories = extractCategories(sampleFindings);
  assert.equal(categories.length, 3);

  const grouped = groupFindingsByFile(sampleFindings);
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0].file, "server/src/routes/orders.js");
  assert.equal(grouped[0].maxSeverity, "CRITICAL");
  assert.equal(grouped[1].findings.length, 2);

  assert.equal(formatDuration(null, null, 850), "850ms");
  assert.equal(
    formatDuration("2026-12-12T00:00:00Z", "2026-12-12T00:00:04.5Z"),
    "4.5s",
  );
  assert.equal(
    formatDuration("2026-12-12T00:00:00Z", "2026-12-12T00:01:12Z"),
    "1m 12s",
  );
  assert.equal(formatDuration(null, null, null), "—");

  const sampleRules = [
    {
      id: "SEC-001",
      type: "HARDCODED_CREDENTIAL",
      title: "Hardcoded Cloud or API Token",
      severity: "CRITICAL",
      cwe: "CWE-798",
      category: "Secrets & Credentials",
    },
    {
      id: "SEC-017",
      type: "OPEN_CORS",
      title: "Permissive Wildcard CORS Policy",
      severity: "LOW",
      cwe: "CWE-942",
      category: "Configuration",
    },
  ];
  assert.equal(filterRules(sampleRules, { severity: "CRITICAL" }).length, 1);
  assert.equal(filterRules(sampleRules, { query: "CWE-942" })[0].id, "SEC-017");
});

test("Security Scan UI components use ONLY canonical CovAI CSS tokens (no broken legacy vars)", () => {
  const forbiddenTokens = [
    "--color-bg-primary",
    "--color-bg-secondary",
    "--color-bg-tertiary",
    "--color-border-primary",
    "--color-text-primary",
    "--color-accent-primary",
  ];

  const metaStrings = JSON.stringify({ SEVERITY_META, GRADE_META });
  for (const token of forbiddenTokens) {
    assert.equal(metaStrings.includes(token), false, `Found forbidden token ${token} in metadata`);
  }

  for (const fileName of fs.readdirSync(__dirname)) {
    if (!fileName.endsWith(".jsx") && !fileName.endsWith(".js")) continue;
    if (fileName.endsWith(".test.js")) continue;
    const text = fs.readFileSync(path.join(__dirname, fileName), "utf-8");
    for (const token of forbiddenTokens) {
      assert.equal(text.includes(token), false, `Found forbidden token ${token} in ${fileName}`);
    }
    assert.equal(text.includes("join:project"), false, `Legacy socket event join:project in ${fileName}`);
  }
});
