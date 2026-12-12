import path from "node:path";
import {
  PLACEHOLDER_SECRET_RE,
  SECURITY_RULES,
  maskSensitiveSnippet,
} from "./rules.js";
import {
  isLocalizationPath,
  isTestOrFixturePath,
} from "./fileLoader.service.js";

const normalizeRelPath = (filePath) =>
  String(filePath || "unknown").replace(/\\/g, "/").replace(/^\/+/, "");

const COMMENT_LINE_RE = /^(?:\/\/|\/\*|\*+|#|<!--|--\s)/;
const TEST_NOISE_SUPPRESSED_TYPES = new Set([
  "HARDCODED_SECRET",
  "CODE_INJECTION",
  "COMMAND_INJECTION",
  "SQL_INJECTION_RISK",
  "XSS_RISK",
  "OPEN_CORS",
]);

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
    // Ignore malformed package manifests; static scan continues on other files.
  }
  return findings;
};

const scanDockerfile = (filePath, content) => {
  const findings = [];
  const lines = content.split(/\r?\n/);
  let hasUserDirective = false;
  let lastFromLine = null;

  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return;
    if (/^USER\s+(?!root\b)\S+/i.test(trimmed)) {
      hasUserDirective = true;
    }
    const fromMatch = /^FROM\s+([^\s]+)/i.exec(trimmed);
    if (fromMatch) {
      lastFromLine = index + 1;
      const imageRef = fromMatch[1];
      if (/:latest$/i.test(imageRef) || (!imageRef.includes(":") && !imageRef.includes("@"))) {
        findings.push({
          type: "DOCKERFILE_LATEST_TAG",
          severity: "LOW",
          file: filePath,
          line: index + 1,
          description: `Base image '${imageRef}' uses an unpinned tag. Pin to a specific version or digest.`,
        });
      }
    }
  });

  if (lastFromLine !== null && !hasUserDirective) {
    findings.push({
      type: "DOCKERFILE_ROOT_USER",
      severity: "LOW",
      file: filePath,
      line: lastFromLine,
      description:
        "Dockerfile does not configure a non-root USER; container processes may run with root privileges.",
    });
  }

  return findings;
};

const scanDotenvFile = (filePath, content) => {
  const findings = [];
  const baseName = path.posix.basename(filePath);
  if (/example|sample|template/i.test(baseName)) {
    return findings;
  }

  const lines = content.split(/\r?\n/);
  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return;
    const match = /^([A-Z0-9_]{2,})\s*=\s*(.+)$/i.exec(trimmed);
    if (!match) return;
    const keyName = match[1];
    const rawValue = match[2].replace(/^["'`]|["'`]$/g, "").trim();
    if (!rawValue || PLACEHOLDER_SECRET_RE.test(rawValue)) return;
    if (/(?:KEY|SECRET|PASSWORD|PASS|TOKEN|DATABASE_URL|AUTH|PRIVATE)/i.test(keyName)) {
      findings.push({
        type: "DOTENV_EXPOSED",
        severity: "HIGH",
        file: filePath,
        line: index + 1,
        description: `Environment file '${baseName}' contains sensitive variable '${keyName}' with a non-placeholder value.`,
      });
    }
  });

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

    const baseName = path.posix.basename(filePath);

    if (filePath.endsWith("package.json")) {
      for (const finding of scanPackageManifest(filePath, content)) {
        pushFinding(finding);
      }
      continue;
    }

    if (/^Dockerfile(?:\.[a-z0-9_.-]+)?$/i.test(baseName)) {
      for (const finding of scanDockerfile(filePath, content)) {
        pushFinding(finding);
      }
      continue;
    }

    if (/^\.env(?:\.[a-z0-9_.-]+)?$/i.test(baseName)) {
      for (const finding of scanDotenvFile(filePath, content)) {
        pushFinding(finding);
      }
      continue;
    }

    const isTestFile = isTestOrFixturePath(filePath);
    const isLocaleFile = isLocalizationPath(filePath);
    const lines = content.split(/\r?\n/);

    lines.forEach((line, index) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const isCommentLine = COMMENT_LINE_RE.test(trimmed);

      for (const rule of SECURITY_RULES) {
        if (isCommentLine && !rule.allowInComments) {
          continue;
        }
        if (isLocaleFile && rule.type === "HARDCODED_SECRET") {
          continue;
        }
        if (isTestFile && !rule.allowInTests && TEST_NOISE_SUPPRESSED_TYPES.has(rule.type)) {
          continue;
        }

        const match = rule.pattern.exec(line);
        if (!match) continue;
        if (typeof rule.validate === "function" && !rule.validate(match, line)) {
          continue;
        }

        const snippet = rule.redactSecret
          ? ` (Snippet: ${maskSensitiveSnippet(trimmed, 100)})`
          : "";

        pushFinding({
          type: rule.type,
          severity: rule.severity,
          file: filePath,
          line: index + 1,
          description: `${rule.description}${snippet}`,
        });
      }
    });
  }

  return vulnerabilities;
};
