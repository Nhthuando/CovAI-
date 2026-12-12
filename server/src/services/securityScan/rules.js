export const SEVERITY_ORDER = Object.freeze({
  CRITICAL: 0,
  HIGH: 1,
  MEDIUM: 2,
  LOW: 3,
});

export const normalizeSeverity = (value) => {
  const upper = String(value || "MEDIUM").toUpperCase();
  return Object.prototype.hasOwnProperty.call(SEVERITY_ORDER, upper)
    ? upper
    : "MEDIUM";
};

export const PLACEHOLDER_SECRET_RE =
  /^(?:your[_-]|example|placeholder|changeme|dummy|sample|test[_-]?secret|xxxx+|\*{4,}|replace[_-]?me|<[^>]+>|\$\{[^}]+\}|process\.env\.)/i;

const TOKEN_REDACTION_PATTERNS = [
  /\b(sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{8})[A-Za-z0-9_-]+/g,
  /\b(AIza[0-9A-Za-z\-_]{6})[0-9A-Za-z\-_]+/g,
  /\b(gh[pousr]_[A-Za-z0-9]{6})[A-Za-z0-9]+/g,
  /\b(AKIA[0-9A-Z]{4})[0-9A-Z]+/g,
  /\b(xox[baprs]-[A-Za-z0-9-]{4})[A-Za-z0-9-]+/g,
];

const SECRET_ASSIGNMENT_MASK_RE =
  /((?:api_?key|secret|password|passwd|pwd|private_key|access_token|auth_token|client_secret|bearer)\s*[:=]\s*["'`])([^"'`\r\n]{4})([^"'`\r\n]{4,})(["'`])/gi;

/**
 * Redacts raw credential values before persisting findings or rendering snippets.
 */
export const maskSensitiveSnippet = (rawLine, maxLength = 180) => {
  let masked = String(rawLine || "").trim();
  for (const re of TOKEN_REDACTION_PATTERNS) {
    masked = masked.replace(re, "$1[REDACTED]");
  }
  masked = masked.replace(SECRET_ASSIGNMENT_MASK_RE, "$1$2...[REDACTED]$4");
  if (masked.length > maxLength) {
    return `${masked.slice(0, maxLength - 3)}...`;
  }
  return masked;
};

const UI_COPY_KEY_RE =
  /(?:label|placeholder|title|hint|error|message|text|copy|setting|confirm|forgot|reset|change|enter|update|saving|loading|invalid|required|mismatch|prompt|desc|description|button|btn|heading|subtitle|tooltip)/i;

const UI_PROSE_VALUE_RE =
  /^[A-ZÀ-Ỹ][a-zà-ỹ]+(?:\s+[A-Za-zÀ-Ỹ0-9_.,!?:'"()-]+){1,}$/;

export const SECURITY_RULES = Object.freeze([
  {
    id: "SEC-001",
    type: "HARDCODED_CREDENTIAL",
    title: "Hardcoded Cloud or API Token",
    category: "Secrets & Credentials",
    severity: "CRITICAL",
    cwe: "CWE-798",
    owasp: "A07:2021 Identification and Authentication Failures",
    confidence: "HIGH",
    redactSecret: true,
    pattern:
      /\b(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z\-_]{35}|gh[pousr]_[A-Za-z0-9]{36}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{20,})\b/,
    description:
      "Hardcoded cloud/API credential token detected in source code.",
    remediation:
      "Revoke the exposed token immediately, purge it from repository history, and inject it via environment variables or a secret manager.",
  },
  {
    id: "SEC-002",
    type: "PRIVATE_KEY_EXPOSED",
    title: "Private Cryptographic Key Embedded in Code",
    category: "Secrets & Credentials",
    severity: "CRITICAL",
    cwe: "CWE-321",
    owasp: "A02:2021 Cryptographic Failures",
    confidence: "HIGH",
    redactSecret: true,
    allowInComments: true,
    allowInTests: true,
    pattern: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/,
    description:
      "PEM-formatted private cryptographic key found in repository files.",
    remediation:
      "Rotate the private key immediately, delete it from the codebase, and mount keys via runtime secrets or KMS.",
  },
  {
    id: "SEC-003",
    type: "HARDCODED_SECRET",
    title: "Hardcoded Secret or Password Literal",
    category: "Secrets & Credentials",
    severity: "HIGH",
    cwe: "CWE-798",
    owasp: "A07:2021 Identification and Authentication Failures",
    confidence: "MEDIUM",
    redactSecret: true,
    pattern:
      /(?:api_?key|secret|password|passwd|pwd|private_key|access_token|auth_token|client_secret)\s*[:=]\s*["'`]([^"'`\r\n]{8,})["'`]/i,
    validate: (match, line) => {
      const value = match?.[1]?.trim() || "";
      if (!value || PLACEHOLDER_SECRET_RE.test(value)) return false;
      if (/type\s*[:=]\s*["']password["']/i.test(line)) return false;
      const prefixSlice = line.slice(0, (match.index ?? 0) + 24);
      const keyMatch = /([A-Za-z0-9_$-]+)\s*[:=]\s*["'`]?$/.exec(
        line.slice(0, (match.index ?? 0) + (match[0]?.indexOf(value) ?? 0)),
      );
      if (keyMatch && UI_COPY_KEY_RE.test(keyMatch[1])) return false;
      if (!keyMatch && UI_COPY_KEY_RE.test(prefixSlice)) return false;
      if (/\s/.test(value) && (UI_PROSE_VALUE_RE.test(value) || /\.\.\.$/.test(value))) {
        return false;
      }
      return true;
    },
    description:
      "Hardcoded secret, password, or token literal detected in source code.",
    remediation:
      "Move sensitive configuration out of source code into process.env / secret vault and enforce rotation.",
  },
  {
    id: "SEC-004",
    type: "CODE_INJECTION",
    title: "Dynamic Code Execution Sink",
    category: "Injection",
    severity: "CRITICAL",
    cwe: "CWE-94",
    owasp: "A03:2021 Injection",
    confidence: "HIGH",
    pattern:
      /(?:(?<![.\w$])(?:eval|Function)\s*\(|new\s+Function\s*\(|\b(?:setTimeout|setInterval)\s*\(\s*["'`])/,
    description:
      "Dynamic code execution sink (eval, Function constructor, or string timer) creates an arbitrary code execution risk.",
    remediation:
      "Replace eval/new Function with safe data parsing (JSON.parse) or an explicit dispatch table, and pass function references to timers.",
  },
  {
    id: "SEC-005",
    type: "COMMAND_INJECTION",
    title: "OS Command Execution Sink",
    category: "Injection",
    severity: "CRITICAL",
    cwe: "CWE-78",
    owasp: "A03:2021 Injection",
    confidence: "HIGH",
    pattern:
      /(?:(?<![.\w$])(?:exec|execSync|execFile|execFileSync)\s*\(|\b(?:child_process|cp)\.(?:exec|execSync|spawn|spawnSync|execFile|execFileSync)\s*\([^)]*(?:\$\{|\+|req\.)|\b(?:child_process\.|cp\.)?(?:spawn|spawnSync|execFile|execFileSync)\s*\([^)]*\bshell\s*:\s*true\b|\bchild_process\.(?:exec|execSync)\s*\(|\b(?:os\.system|subprocess\.(?:run|Popen|call))\s*\([^)]*shell\s*=\s*True)/,
    validate: (match, line) => {
      const snippet = line.slice(match.index ?? 0);
      if (/\bshell\s*:\s*true\b/i.test(snippet) || /\bshell\s*=\s*True\b/.test(snippet)) {
        return true;
      }
      // Static parameterized execFile("bin", [...]) without shell: true is safe
      if (/^(?:child_process\.|cp\.)?execFile(?:Sync)?\s*\(\s*(["'])[^"'`$+]+\1\s*(?:,|\))/.test(snippet)) {
        return false;
      }
      // Static fixed command string in exec/execSync without variables or concatenation
      if (/^(?:child_process\.|cp\.)?exec(?:Sync)?\s*\(\s*(["'])[^"']+\1\s*(?:,|\))/.test(snippet)) {
        return false;
      }
      return true;
    },
    description:
      "OS command execution API (exec / child_process / shell=True) detected. Unsanitized input can lead to remote command execution.",
    remediation:
      "Use execFile/spawn with shell: false and pass user values strictly as discrete argument array entries after strict allowlist validation.",
  },
  {
    id: "SEC-006",
    type: "SQL_INJECTION_RISK",
    title: "Dynamic SQL Query Construction",
    category: "Injection",
    severity: "HIGH",
    cwe: "CWE-89",
    owasp: "A03:2021 Injection",
    confidence: "HIGH",
    pattern:
      /(?:(?:\.query|\.execute|\$queryRawUnsafe|\$executeRawUnsafe)\s*\(\s*(?:`[^`]*\$\{|["'][^"']*["']\s*\+)|\b(?:SELECT|INSERT|UPDATE|DELETE)\b[^;\n]*(?:\$\{[^}]+\}|["']\s*\+\s*(?:req\.|params\.|query\.|body\.|[a-zA-Z_$][\w$]*)))/i,
    description:
      "Potential SQL string interpolation or concatenation detected inside query execution.",
    remediation:
      "Use parameterized queries / prepared statements ($1, ?) or safe ORM query builders instead of string interpolation.",
  },
  {
    id: "SEC-007",
    type: "NOSQL_INJECTION_RISK",
    title: "Unguarded NoSQL Operator Input",
    category: "Injection",
    severity: "HIGH",
    cwe: "CWE-943",
    owasp: "A03:2021 Injection",
    confidence: "MEDIUM",
    pattern:
      /(?:\$where\s*:\s*(?:req\.|["'`][^"'`]*\$\{|[^,}]*\+)|\$(?:regex|ne|gt|lt)\s*:\s*req\.(?:body|query|params))/,
    description:
      "Request-controlled NoSQL query operator ($where/$regex/$ne) detected without type coercion.",
    remediation:
      "Validate request fields with strict Zod/Joi string schemas and prohibit server-side $where JavaScript evaluation.",
  },
  {
    id: "SEC-008",
    type: "XSS_RISK",
    title: "Unsafe HTML / DOM Injection Sink",
    category: "Cross-Site Scripting",
    severity: "HIGH",
    cwe: "CWE-79",
    owasp: "A03:2021 Injection",
    confidence: "HIGH",
    pattern:
      /(?:\.(?:innerHTML|outerHTML)\s*=|\bdangerouslySetInnerHTML\b|\bdocument\.write(?:ln)?\s*\(|\bv-html\s*=)/,
    description:
      "Unsafe HTML/DOM injection sink (innerHTML, outerHTML, dangerouslySetInnerHTML, document.write, or v-html) detected.",
    remediation:
      "Render untrusted content via framework text bindings or sanitize HTML strictly with DOMPurify before DOM insertion.",
  },
  {
    id: "SEC-009",
    type: "PATH_TRAVERSAL_RISK",
    title: "Uncontained Filesystem Path Access",
    category: "Path Traversal",
    severity: "MEDIUM",
    cwe: "CWE-22",
    owasp: "A01:2021 Broken Access Control",
    confidence: "MEDIUM",
    pattern:
      /\b(?:readFile|readFileSync|writeFile|writeFileSync|createReadStream|createWriteStream|rm|rmSync|unlink|unlinkSync|sendFile)\s*\([^)]*(?:req\.(?:params|query|body)|path\.(?:join|resolve)\([^)]*req\.)/,
    description:
      "Filesystem operation reads or writes a path derived from request input without canonical containment checks.",
    remediation:
      "Canonicalize the target with path.resolve/fs.realpathSync and assert it starts with the intended base directory + path.sep.",
  },
  {
    id: "SEC-010",
    type: "SSRF_RISK",
    title: "Server-Side Request Forgery (SSRF) Sink",
    category: "SSRF",
    severity: "HIGH",
    cwe: "CWE-918",
    owasp: "A10:2021 Server-Side Request Forgery",
    confidence: "MEDIUM",
    pattern:
      /\b(?:fetch|axios(?:\.(?:get|post|put|delete|request))?|http\.get|https\.get)\s*\(\s*req\.(?:query|body|params)\b/,
    description:
      "Outbound HTTP request uses a URL directly supplied by user request input.",
    remediation:
      "Enforce an explicit hostname allowlist, reject private/link-local/loopback IP ranges after DNS resolution, and block redirects.",
  },
  {
    id: "SEC-011",
    type: "OPEN_REDIRECT",
    title: "Unvalidated Open Redirect",
    category: "Access Control",
    severity: "MEDIUM",
    cwe: "CWE-601",
    owasp: "A01:2021 Broken Access Control",
    confidence: "HIGH",
    pattern: /\bres\.redirect\s*\(\s*(?:\d+\s*,\s*)?req\.(?:query|body|params)\b/,
    description:
      "HTTP redirect target is taken directly from request parameters, enabling phishing redirects.",
    remediation:
      "Restrict redirects to known relative paths or verify the target URL against an explicit origin allowlist.",
  },
  {
    id: "SEC-012",
    type: "JWT_INSECURE",
    title: "Insecure JWT Verification Configuration",
    category: "Authentication & Session",
    severity: "CRITICAL",
    cwe: "CWE-347",
    owasp: "A07:2021 Identification and Authentication Failures",
    confidence: "HIGH",
    pattern:
      /(?:\bjwt\.decode\s*\(|\balgorithms\s*:\s*\[\s*["']none["']\s*\]|\bignoreExpiration\s*:\s*true\b)/,
    description:
      "Insecure JWT handling detected (unverified jwt.decode, 'none' algorithm, or disabled expiration validation).",
    remediation:
      "Always verify JWT signatures using jwt.verify() with an explicit strong algorithm allowlist (HS256/RS256) and enforce token expiry.",
  },
  {
    id: "SEC-013",
    type: "INSECURE_CRYPTO",
    title: "Weak Cryptographic Hash or Legacy Cipher",
    category: "Cryptography",
    severity: "MEDIUM",
    cwe: "CWE-327",
    owasp: "A02:2021 Cryptographic Failures",
    confidence: "HIGH",
    pattern:
      /(?:\bcrypto\.createHash\s*\(\s*["'](?:md5|sha1)["']\s*\)|\bcrypto\.createCipher\s*\(|\bhashlib\.(?:md5|sha1)\s*\()/i,
    description:
      "Weak hash algorithm (MD5/SHA-1) or deprecated crypto.createCipher without explicit IV detected.",
    remediation:
      "Use SHA-256+ for integrity checks, Argon2/bcrypt for passwords, and createCipheriv with AES-256-GCM for symmetric encryption.",
  },
  {
    id: "SEC-014",
    type: "PROTOTYPE_POLLUTION",
    title: "Prototype Pollution Vector",
    category: "Prototype Pollution",
    severity: "HIGH",
    cwe: "CWE-1321",
    owasp: "A03:2021 Injection",
    confidence: "HIGH",
    pattern:
      /(?:__proto__|constructor\.prototype|\[(?:req|input|payload)\.(?:body|query|params)\b[^\]]*\]\s*=)/,
    description:
      "Potential prototype pollution pattern (__proto__, constructor.prototype, or unguarded bracket key assignment).",
    remediation:
      "Use Map or Object.create(null) for dynamic keys and reject '__proto__', 'constructor', and 'prototype' property names.",
  },
  {
    id: "SEC-015",
    type: "TLS_BYPASS",
    title: "TLS Certificate Validation Disabled",
    category: "Transport Security",
    severity: "HIGH",
    cwe: "CWE-295",
    owasp: "A02:2021 Cryptographic Failures",
    confidence: "HIGH",
    pattern:
      /(?:NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*["']?0|\brejectUnauthorized\s*:\s*false\b|\bverify\s*=\s*False\b)/,
    description:
      "TLS certificate verification is disabled, exposing connections to Man-in-the-Middle attacks.",
    remediation:
      "Keep TLS verification enabled and configure custom CA certificates properly if internal CAs are required.",
  },
  {
    id: "SEC-016",
    type: "INSECURE_COOKIE",
    title: "Cookie Missing HttpOnly or Secure Flag",
    category: "Authentication & Session",
    severity: "MEDIUM",
    cwe: "CWE-614",
    owasp: "A05:2021 Security Misconfiguration",
    confidence: "HIGH",
    pattern: /\bres\.cookie\s*\([^)]*(?:httpOnly\s*:\s*false|secure\s*:\s*false)/i,
    description:
      "Cookie explicitly disables HttpOnly or Secure flags, exposing session material to XSS or cleartext interception.",
    remediation:
      "Set httpOnly: true, secure: true (in production HTTPS), and appropriate sameSite ('lax' or 'strict') on sensitive cookies.",
  },
  {
    id: "SEC-017",
    type: "OPEN_CORS",
    title: "Permissive Wildcard CORS Policy",
    category: "Configuration",
    severity: "LOW",
    cwe: "CWE-942",
    owasp: "A05:2021 Security Misconfiguration",
    confidence: "HIGH",
    pattern: /cors\s*\(\s*\{\s*origin\s*:\s*["']\*["']/i,
    description:
      "Wildcard CORS origin ('*') configured explicitly, allowing any website to make cross-origin API reads.",
    remediation:
      "Restrict CORS origin to an explicit allowlist of trusted frontend origins.",
  },
]);

export const EXTRA_RULE_METADATA = Object.freeze({
  UNPINNED_DEPENDENCY: {
    id: "DEP-001",
    type: "UNPINNED_DEPENDENCY",
    title: "Unpinned Package Dependency Version",
    category: "Supply Chain",
    severity: "LOW",
    cwe: "CWE-1104",
    owasp: "A06:2021 Vulnerable and Outdated Components",
    confidence: "HIGH",
    remediation:
      "Pin package versions with an explicit semver range and commit a lockfile to prevent unexpected upstream breaks.",
  },
  INSECURE_DEPENDENCY_URL: {
    id: "DEP-002",
    type: "INSECURE_DEPENDENCY_URL",
    title: "Unencrypted HTTP Package Source",
    category: "Supply Chain",
    severity: "MEDIUM",
    cwe: "CWE-494",
    owasp: "A08:2021 Software and Data Integrity Failures",
    confidence: "HIGH",
    remediation:
      "Install dependencies exclusively from HTTPS registries with integrity hashes.",
  },
  DOTENV_EXPOSED: {
    id: "CFG-001",
    type: "DOTENV_EXPOSED",
    title: "Environment Secret File Committed",
    category: "Secrets & Credentials",
    severity: "HIGH",
    cwe: "CWE-312",
    owasp: "A05:2021 Security Misconfiguration",
    confidence: "HIGH",
    remediation:
      "Remove real .env files from snapshots/repositories, add them to .gitignore, and keep only placeholder .env.example templates.",
  },
  DOCKERFILE_ROOT_USER: {
    id: "CNT-001",
    type: "DOCKERFILE_ROOT_USER",
    title: "Container Runs as Root User",
    category: "Container Security",
    severity: "LOW",
    cwe: "CWE-250",
    owasp: "A05:2021 Security Misconfiguration",
    confidence: "MEDIUM",
    remediation:
      "Add a non-root USER instruction in the Dockerfile before ENTRYPOINT/CMD to limit container blast radius.",
  },
  DOCKERFILE_LATEST_TAG: {
    id: "CNT-002",
    type: "DOCKERFILE_LATEST_TAG",
    title: "Unpinned Base Image ':latest' Tag",
    category: "Container Security",
    severity: "LOW",
    cwe: "CWE-1104",
    owasp: "A06:2021 Vulnerable and Outdated Components",
    confidence: "HIGH",
    remediation:
      "Pin the FROM base image to a specific minor/patch version or SHA-256 digest.",
  },
  IDOR: {
    id: "AI-001",
    type: "IDOR",
    title: "Insecure Direct Object Reference (IDOR)",
    category: "Access Control",
    cwe: "CWE-639",
    owasp: "A01:2021 Broken Access Control",
    remediation:
      "Enforce server-side ownership or membership authorization for every resource identifier supplied by the client.",
  },
  BROKEN_ACCESS_CONTROL: {
    id: "AI-002",
    type: "BROKEN_ACCESS_CONTROL",
    title: "Broken Access Control",
    category: "Access Control",
    cwe: "CWE-284",
    owasp: "A01:2021 Broken Access Control",
    remediation:
      "Verify user authentication and role capabilities centrally before performing state-changing or sensitive read operations.",
  },
  SSRF: {
    id: "AI-003",
    type: "SSRF",
    title: "Server-Side Request Forgery (SSRF)",
    category: "SSRF",
    cwe: "CWE-918",
    owasp: "A10:2021 Server-Side Request Forgery",
    remediation:
      "Validate outbound URLs against an allowlist and block loopback, link-local, and private network destinations.",
  },
  AUTH_BYPASS: {
    id: "AI-004",
    type: "AUTH_BYPASS",
    title: "Authentication Bypass Risk",
    category: "Authentication & Session",
    cwe: "CWE-287",
    owasp: "A07:2021 Identification and Authentication Failures",
    remediation:
      "Require verified session/JWT authentication on protected routes with fail-closed middleware.",
  },
  SENSITIVE_DATA_EXPOSURE: {
    id: "AI-005",
    type: "SENSITIVE_DATA_EXPOSURE",
    title: "Sensitive Data Exposure",
    category: "Data Protection",
    cwe: "CWE-200",
    owasp: "A02:2021 Cryptographic Failures",
    remediation:
      "Filter sensitive columns (password hashes, tokens, private keys) from API responses and logs using explicit field selection.",
  },
});

const RULE_BY_TYPE = new Map();
for (const rule of SECURITY_RULES) {
  if (!RULE_BY_TYPE.has(rule.type)) {
    RULE_BY_TYPE.set(rule.type, rule);
  }
}
for (const [type, meta] of Object.entries(EXTRA_RULE_METADATA)) {
  if (!RULE_BY_TYPE.has(type)) {
    RULE_BY_TYPE.set(type, meta);
  }
}

export const getRuleMetadata = (type) => {
  const key = String(type || "UNKNOWN").toUpperCase();
  const matched = RULE_BY_TYPE.get(key);
  if (matched) {
    return {
      ruleId: matched.id,
      type: key,
      title: matched.title,
      category: matched.category,
      cwe: matched.cwe || null,
      owasp: matched.owasp || null,
      confidence: matched.confidence || "MEDIUM",
      remediation: matched.remediation || null,
    };
  }
  return {
    ruleId: null,
    type: key,
    title: key.replace(/_/g, " "),
    category: "General Security",
    cwe: null,
    owasp: null,
    confidence: "MEDIUM",
    remediation:
      "Review the flagged code path, validate untrusted inputs, and apply least-privilege security controls.",
  };
};

export const getPublicRuleCatalog = () => {
  const catalog = SECURITY_RULES.map((rule) => ({
    id: rule.id,
    type: rule.type,
    title: rule.title,
    category: rule.category,
    severity: rule.severity,
    cwe: rule.cwe,
    owasp: rule.owasp,
    confidence: rule.confidence,
    description: rule.description,
    remediation: rule.remediation,
  }));

  for (const extra of [
    EXTRA_RULE_METADATA.UNPINNED_DEPENDENCY,
    EXTRA_RULE_METADATA.INSECURE_DEPENDENCY_URL,
    EXTRA_RULE_METADATA.DOTENV_EXPOSED,
    EXTRA_RULE_METADATA.DOCKERFILE_ROOT_USER,
    EXTRA_RULE_METADATA.DOCKERFILE_LATEST_TAG,
  ]) {
    catalog.push({
      id: extra.id,
      type: extra.type,
      title: extra.title,
      category: extra.category,
      severity: extra.severity,
      cwe: extra.cwe,
      owasp: extra.owasp,
      confidence: extra.confidence,
      description: extra.title,
      remediation: extra.remediation,
    });
  }

  return catalog;
};
