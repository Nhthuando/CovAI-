import { jsonrepair } from "jsonrepair";
import { z } from "zod";
import { generateText } from "../gemini.service.js";
import { withGeminiChannel } from "../geminiTokenTracker.service.js";
import { rankFilesForAiReview } from "./fileLoader.service.js";

const normalizeRelPath = (filePath) =>
  String(filePath || "unknown").replace(/\\/g, "/").replace(/^\/+/, "");

const optionalTrimmedString = (maxLen) =>
  z
    .union([z.string(), z.null(), z.undefined()])
    .transform((val) => {
      if (typeof val !== "string") return undefined;
      const trimmed = val.trim();
      return trimmed ? trimmed.slice(0, maxLen) : undefined;
    })
    .optional();

const AI_FINDING_SCHEMA = z.object({
  type: z.string().trim().min(1).max(80),
  severity: z
    .string()
    .trim()
    .transform((val) => val.toUpperCase())
    .pipe(z.enum(["CRITICAL", "HIGH", "MEDIUM", "LOW"])),
  file: z.string().trim().min(1).max(400),
  line: z
    .union([z.number(), z.string(), z.null(), z.undefined()])
    .transform((val) => {
      if (val === null || val === undefined) return null;
      if (typeof val === "number") {
        return Number.isInteger(val) && val > 0 ? val : null;
      }
      const match = /^(\d+)(?:\s*-\s*\d+)?$/.exec(String(val).trim());
      if (!match) return null;
      const parsed = Number(match[1]);
      return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
    })
    .optional(),
  description: z
    .string()
    .trim()
    .min(1)
    .transform((val) => val.slice(0, 1000)),
  cwe: optionalTrimmedString(40),
  owasp: optionalTrimmedString(120),
  remediation: optionalTrimmedString(500),
});

const parseStructuredJson = (rawText) => {
  const cleaned = String(rawText || "")
    .replace(/^```(?:json)?\s*/im, "")
    .replace(/```\s*$/im, "")
    .trim();
  if (!cleaned) return undefined;

  const tryParse = (text) => {
    try {
      return JSON.parse(text);
    } catch {
      try {
        return JSON.parse(jsonrepair(text));
      } catch {
        return undefined;
      }
    }
  };

  const direct = tryParse(cleaned);
  if (direct !== undefined) return direct;

  const objStart = cleaned.indexOf("{");
  const arrStart = cleaned.indexOf("[");
  if (arrStart !== -1 && (objStart === -1 || arrStart < objStart)) {
    const arrEnd = cleaned.lastIndexOf("]");
    if (arrEnd > arrStart) {
      return tryParse(cleaned.slice(arrStart, arrEnd + 1));
    }
  }
  if (objStart !== -1) {
    const objEnd = cleaned.lastIndexOf("}");
    if (objEnd > objStart) {
      return tryParse(cleaned.slice(objStart, objEnd + 1));
    }
  }
  return undefined;
};

const LIST_ARRAY_KEYS = [
  "findings",
  "vulnerabilities",
  "issues",
  "results",
  "items",
  "securityFindings",
  "security_findings",
  "data",
];

const extractFindingsList = (parsed) => {
  if (Array.isArray(parsed)) return parsed;
  if (!parsed || typeof parsed !== "object") return null;

  for (const key of LIST_ARRAY_KEYS) {
    if (Array.isArray(parsed[key])) {
      return parsed[key];
    }
  }

  if (typeof parsed.type === "string" && typeof parsed.description === "string") {
    return [parsed];
  }

  // OpenAI `json_object` mode sometimes emits `{}` or `{ summary / message / status }` when zero findings exist.
  const keys = Object.keys(parsed);
  if (
    keys.length === 0 ||
    keys.every((k) => ["summary", "status", "message", "notes", "note", "filesReviewed"].includes(k))
  ) {
    return [];
  }

  return null;
};

const parseAiSecurityFindingsWithStatus = (rawText) => {
  if (!rawText || typeof rawText !== "string") {
    return { findings: [], parsedOk: false };
  }
  const parsed = parseStructuredJson(rawText);
  if (parsed === undefined) {
    return { findings: [], parsedOk: false };
  }

  const normalizedInput = extractFindingsList(parsed);
  if (!normalizedInput) {
    return { findings: [], parsedOk: false };
  }

  const findings = [];
  for (const entry of normalizedInput) {
    const result = AI_FINDING_SCHEMA.safeParse(entry);
    if (!result.success) continue;
    const item = result.data;
    findings.push({
      type: item.type.toUpperCase().replace(/[^A-Z0-9_]+/g, "_"),
      severity: item.severity,
      file: normalizeRelPath(item.file),
      line: item.line ?? null,
      description: item.description,
      ...(item.cwe ? { cwe: item.cwe } : {}),
      ...(item.owasp ? { owasp: item.owasp } : {}),
      ...(item.remediation ? { remediation: item.remediation } : {}),
    });
  }

  return { findings, parsedOk: true };
};

export const parseAiSecurityFindingsDetailed = (rawText) =>
  parseAiSecurityFindingsWithStatus(rawText).findings;

/**
 * Parses Gemini AI security output into core `{ type, severity, file, line, description }`
 * records compatible with Prisma `Vulnerability` rows and unit test expectations.
 */
export const parseAiSecurityFindings = (rawText) =>
  parseAiSecurityFindingsDetailed(rawText).map(({ type, severity, file, line, description }) => ({
    type,
    severity,
    file,
    line,
    description,
  }));

export const scanAiVulnerabilities = async (sourceFiles = [], options = {}) => {
  const reportMeta = (meta) => {
    if (typeof options?.onResultMeta === "function") {
      options.onResultMeta(meta);
    }
  };

  if (!Array.isArray(sourceFiles) || sourceFiles.length === 0) {
    reportMeta({ status: "SKIPPED", error: null, filesReviewed: 0, detailedFindings: [] });
    return [];
  }

  const prioritized = rankFilesForAiReview(sourceFiles, 12);
  const candidates =
    prioritized.length > 0
      ? prioritized
      : sourceFiles
          .filter(
            (f) =>
              f &&
              typeof f.content === "string" &&
              !normalizeRelPath(f.path).endsWith("package.json"),
          )
          .slice(0, 8);

  let budgetChars = 42000;
  const blocks = [];
  let filesReviewed = 0;

  for (const fileObj of candidates) {
    if (!fileObj || typeof fileObj.content !== "string") continue;
    const relPath = normalizeRelPath(fileObj.path);
    const snippet = fileObj.content.slice(0, 4000);
    if (budgetChars - snippet.length < 0 && blocks.length > 0) break;
    budgetChars -= snippet.length;
    filesReviewed += 1;
    blocks.push(`--- FILE: ${relPath} ---\n${snippet}`);
  }

  if (blocks.length === 0) {
    reportMeta({ status: "SKIPPED", error: null, filesReviewed: 0, detailedFindings: [] });
    return [];
  }

  const prompt = `
You are a Senior Application Security Engineer.
Analyze the following source files for genuine security vulnerabilities (e.g., Broken Access Control, IDOR, SSRF, Auth/JWT flaws, Injection, Insecure Deserialization, Sensitive Data Exposure).

Return ONLY a valid JSON object matching this exact schema:
{
  "findings": [
    {
      "type": "VULNERABILITY_TYPE_SNAKE_CASE",
      "severity": "HIGH" | "CRITICAL" | "MEDIUM" | "LOW",
      "file": "path/to/file.js",
      "line": 12,
      "cwe": "CWE-639",
      "owasp": "A01:2021 Broken Access Control",
      "description": "Concise technical explanation of the issue.",
      "remediation": "Actionable fix guidance."
    }
  ]
}
If no concrete vulnerabilities are found, return {"findings": []}.

Code:
${blocks.join("\n\n")}
`;

  try {
    const channel = options.channel || "UNIT_TEST";
    const resultText = await withGeminiChannel(channel, () =>
      generateText(
        prompt,
        "Respond strictly with a valid JSON object: {\"findings\": [...]} matching the requested schema.",
        {
          userId: options.userId || null,
          responseMimeType: "application/json",
        },
      ),
    );
    const { findings: detailed, parsedOk } = parseAiSecurityFindingsWithStatus(resultText);
    const parseStatus = parsedOk ? "COMPLETED" : "PARSE_EMPTY";
    if (!parsedOk) {
      console.warn(
        "[SecurityScanner] AI output could not be parsed as findings JSON:",
        String(resultText || "").slice(0, 200),
      );
    }

    reportMeta({
      status: parseStatus,
      error: null,
      filesReviewed,
      detailedFindings: detailed,
    });

    return detailed.map(({ type, severity, file, line, description }) => ({
      type,
      severity,
      file,
      line,
      description,
    }));
  } catch (error) {
    const isQuota =
      error?.statusCode === 429 ||
      error?.status === 429 ||
      /quota|rate\s*limit/i.test(String(error?.message || ""));
    console.error("[SecurityScanner] AI security scan failed:", error);
    reportMeta({
      status: isQuota ? "QUOTA_EXCEEDED" : "FAILED",
      error: error?.message || "AI security review unavailable",
      filesReviewed,
      detailedFindings: [],
    });
    return [];
  }
};
