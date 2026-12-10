import { jsonrepair } from "jsonrepair";
import { z } from "zod";
import { generateText } from "./gemini.service.js";
import { withGeminiChannel } from "./geminiTokenTracker.service.js";

const SECRET_PATTERN =
  /(?:api_?key|secret|password|passwd|pwd|private_key|access_token|auth_token|client_secret)\s*[:=]\s*["'`]([^"'`\r\n]{8,})["'`]/i;
const CREDENTIAL_TOKEN_PATTERN =
  /\b(?:sk-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z\-_]{35}|ghp_[A-Za-z0-9]{36}|AKIA[0-9A-Z]{16})\b/;
const PLACEHOLDER_SECRET_RE =
  /^(?:your[_-]|example|placeholder|changeme|dummy|sample|test[_-]?secret|xxxx+|\*{4,})/i;
const CODE_INJECTION_PATTERN =
  /(?:(?<![.\w$])(?:eval|Function)\s*\(|new\s+Function\s*\(|\b(?:setTimeout|setInterval)\s*\(\s*["'`])/;
const COMMAND_INJECTION_PATTERN =
  /(?:(?<![.\w$])(?:exec|execSync|execFile|execFileSync)\s*\(|\b(?:child_process|cp)\.(?:exec|execSync|spawn|spawnSync|execFile|execFileSync)\s*\()/;
const XSS_PATTERN =
  /(?:\.innerHTML\s*=|\bdangerouslySetInnerHTML\b|\bdocument\.write\s*\()/;
const SQL_INJECTION_PATTERN =
  /(?:\.query|\.execute)\s*\(\s*(?:`[^`]*\$\{|["'][^"']*["']\s*\+)/;
const PATH_TRAVERSAL_PATTERN =
  /\b(?:readFile|readFileSync|writeFile|writeFileSync|createReadStream|rm|rmSync|unlink|unlinkSync)\s*\([^)]*(?:req\.(?:params|query|body)|path\.(?:join|resolve)\([^)]*req\.)/;
const INSECURE_CRYPTO_PATTERN =
  /\bcrypto\.createHash\s*\(\s*["'](?:md5|sha1)["']\s*\)/i;
const PROTOTYPE_POLLUTION_PATTERN =
  /(?:__proto__|constructor\.prototype|\[(?:req|input|payload)\.(?:body|query|params)\b[^\]]*\]\s*=)/;
const TLS_BYPASS_PATTERN =
  /(?:NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*["']?0|\brejectUnauthorized\s*:\s*false\b)/;
const OPEN_CORS_PATTERN = /cors\s*\(\s*\{\s*origin\s*:\s*["']\*["']/i;

const STATIC_RULES = [
  {
    type: "HARDCODED_CREDENTIAL",
    severity: "CRITICAL",
    pattern: CREDENTIAL_TOKEN_PATTERN,
    description:
      "Hardcoded cloud/API credential token detected in source code. Move credentials to environment variables.",
  },
  {
    type: "HARDCODED_SECRET",
    severity: "HIGH",
    pattern: SECRET_PATTERN,
    validate: (match) => {
      const value = match?.[1]?.trim() || "";
      return Boolean(value) && !PLACEHOLDER_SECRET_RE.test(value);
    },
    description:
      "Hardcoded secret, password, or token literal detected. Load sensitive configuration from environment or secret manager.",
  },
  {
    type: "CODE_INJECTION",
    severity: "CRITICAL",
    pattern: CODE_INJECTION_PATTERN,
    description:
      "Dynamic code execution sink (eval / Function / string timer) detected, creating a code injection risk.",
  },
  {
    type: "COMMAND_INJECTION",
    severity: "CRITICAL",
    pattern: COMMAND_INJECTION_PATTERN,
    description:
      "OS command execution API (exec / execSync / child_process) detected. Verify arguments are parameterized and sanitized.",
  },
  {
    type: "XSS_RISK",
    severity: "HIGH",
    pattern: XSS_PATTERN,
    description:
      "Unsafe HTML/DOM injection sink (innerHTML / dangerouslySetInnerHTML / document.write) detected.",
  },
  {
    type: "SQL_INJECTION_RISK",
    severity: "HIGH",
    pattern: SQL_INJECTION_PATTERN,
    description:
      "Potential SQL string interpolation or concatenation inside query execution call.",
  },
  {
    type: "PATH_TRAVERSAL_RISK",
    severity: "MEDIUM",
    pattern: PATH_TRAVERSAL_PATTERN,
    description:
      "Filesystem operation uses request-controlled input without visible canonical containment guard.",
  },
  {
    type: "INSECURE_CRYPTO",
    severity: "MEDIUM",
    pattern: INSECURE_CRYPTO_PATTERN,
    description:
      "Weak hash algorithm (MD5/SHA-1) detected via crypto.createHash. Use SHA-256 or Argon2/bcrypt for security-sensitive hashing.",
  },
  {
    type: "PROTOTYPE_POLLUTION",
    severity: "HIGH",
    pattern: PROTOTYPE_POLLUTION_PATTERN,
    description:
      "Potential prototype pollution pattern (__proto__, constructor.prototype, or unguarded bracket assignment).",
  },
  {
    type: "TLS_BYPASS",
    severity: "HIGH",
    pattern: TLS_BYPASS_PATTERN,
    description:
      "TLS certificate verification disabled (rejectUnauthorized: false or NODE_TLS_REJECT_UNAUTHORIZED=0).",
  },
  {
    type: "OPEN_CORS",
    severity: "LOW",
    pattern: OPEN_CORS_PATTERN,
    description:
      "Wildcard CORS origin ('*') configured explicitly. Restrict origins in production environments.",
  },
];

const AI_FINDING_SCHEMA = z.object({
  type: z.string().trim().min(1).max(80),
  severity: z
    .string()
    .trim()
    .transform((val) => val.toUpperCase())
    .pipe(z.enum(["CRITICAL", "HIGH", "MEDIUM", "LOW"])),
  file: z.string().trim().min(1).max(400),
  line: z
    .union([z.number().int().positive(), z.string().regex(/^\d+$/), z.null(), z.undefined()])
    .transform((val) => {
      if (val === null || val === undefined) return null;
      const parsed = Number(val);
      return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
    })
    .optional(),
  description: z.string().trim().min(1).max(1000),
});

const AI_FINDINGS_LIST_SCHEMA = z.array(AI_FINDING_SCHEMA);

const normalizeRelPath = (filePath) =>
  String(filePath || "unknown").replace(/\\/g, "/").replace(/^\/+/, "");

const scanPackageManifest = (filePath, content) => {
  const findings = [];
  if (!filePath.endsWith("package.json")) return findings;
  try {
    const pkg = JSON.parse(content);
    for (const section of ["dependencies", "devDependencies"]) {
      const deps = pkg?.[section];
      if (!deps || typeof deps !== "object") continue;
      for (const [depName, rawVersion] of Object.entries(deps)) {
        const version = String(rawVersion || "").trim();
        if (version === "*" || version === "latest") {
          findings.push({
            type: "UNPINNED_DEPENDENCY",
            severity: "LOW",
            file: filePath,
            line: null,
            description: `Dependency '${depName}' in ${section} uses an unpinned version specifier ('${version}').`,
          });
        } else if (/^http:\/\//i.test(version)) {
          findings.push({
            type: "INSECURE_DEPENDENCY_URL",
            severity: "MEDIUM",
            file: filePath,
            line: null,
            description: `Dependency '${depName}' uses unencrypted HTTP source '${version}'.`,
          });
        }
      }
    }
  } catch {
    // Ignore malformed manifests; local scan continues on other files.
  }
  return findings;
};

export const scanLocalVulnerabilities = (sourceFiles = []) => {
  const vulnerabilities = [];
  const seen = new Set();

  const pushFinding = (finding) => {
    const key = `${finding.type}::${finding.file}::${finding.line ?? "null"}::${finding.description}`;
    if (seen.has(key)) return;
    seen.add(key);
    vulnerabilities.push(finding);
  };

  for (const fileObj of sourceFiles || []) {
    const filePath = normalizeRelPath(fileObj?.path);
    const content = typeof fileObj?.content === "string" ? fileObj.content : "";
    if (!content) continue;

    if (filePath.endsWith("package.json")) {
      for (const finding of scanPackageManifest(filePath, content)) {
        pushFinding(finding);
      }
      continue;
    }

    const lines = content.split(/\r?\n/);
    lines.forEach((line, index) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("*")) {
        return;
      }

      for (const rule of STATIC_RULES) {
        const match = rule.pattern.exec(line);
        if (!match) continue;
        if (typeof rule.validate === "function" && !rule.validate(match, line)) {
          continue;
        }
        pushFinding({
          type: rule.type,
          severity: rule.severity,
          file: filePath,
          line: index + 1,
          description: rule.description,
        });
      }
    });
  }

  return vulnerabilities;
};

const extractJsonArrayText = (rawText) => {
  const cleaned = String(rawText || "")
    .replace(/^```(?:json)?\s*/im, "")
    .replace(/```\s*$/im, "")
    .trim();
  const start = cleaned.indexOf("[");
  const end = cleaned.lastIndexOf("]");
  if (start !== -1 && end > start) {
    return cleaned.slice(start, end + 1);
  }
  return cleaned;
};

export const parseAiSecurityFindings = (rawText) => {
  if (!rawText || typeof rawText !== "string") return [];
  const candidate = extractJsonArrayText(rawText);
  if (!candidate) return [];

  let parsed;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    parsed = JSON.parse(jsonrepair(candidate));
  }

  const normalizedInput = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.findings)
      ? parsed.findings
      : Array.isArray(parsed?.vulnerabilities)
        ? parsed.vulnerabilities
        : [];

  const result = AI_FINDINGS_LIST_SCHEMA.safeParse(normalizedInput);
  if (!result.success) {
    return [];
  }

  return result.data.map((item) => ({
    type: item.type.toUpperCase().replace(/[^A-Z0-9_]+/g, "_"),
    severity: item.severity,
    file: normalizeRelPath(item.file),
    line: item.line ?? null,
    description: item.description,
  }));
};

export const scanAiVulnerabilities = async (sourceFiles = [], options = {}) => {
  if (!Array.isArray(sourceFiles) || sourceFiles.length === 0) return [];

  const filesToScan = sourceFiles
    .filter((f) => f && typeof f.content === "string" && !normalizeRelPath(f.path).endsWith("package.json"))
    .slice(0, 8)
    .map((f) => `--- FILE: ${normalizeRelPath(f.path)} ---\n${f.content.slice(0, 3500)}`)
    .join("\n\n");

  if (!filesToScan) return [];

  const prompt = `
You are a Senior Application Security Engineer.
Analyze the following source files for genuine security vulnerabilities (e.g., Broken Access Control, IDOR, SSRF, Auth/JWT flaws, Injection, Insecure Deserialization, Sensitive Data Exposure).

Return ONLY a JSON array of objects using this exact schema:
[
  {
    "type": "VULNERABILITY_TYPE_SNAKE_CASE",
    "severity": "HIGH" | "CRITICAL" | "MEDIUM" | "LOW",
    "file": "path/to/file.js",
    "line": 12,
    "description": "Concise technical explanation and remediation."
  }
]
If no concrete vulnerabilities are found, return [].

Code:
${filesToScan}
`;

  try {
    const channel = options.channel || "UNIT_TEST";
    const resultText = await withGeminiChannel(channel, () =>
      generateText(
        prompt,
        "Respond strictly with a valid JSON array matching the requested schema.",
        {
          userId: options.userId || null,
          responseMimeType: "application/json",
        },
      ),
    );
    return parseAiSecurityFindings(resultText);
  } catch (error) {
    console.error("[SecurityScanner] AI security scan failed:", error);
    return [];
  }
};
