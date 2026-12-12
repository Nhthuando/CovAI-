import {
  SECURITY_RULES,
  getPublicRuleCatalog,
  getRuleMetadata,
  maskSensitiveSnippet,
} from "../../services/securityScan/rules.js";
import { scanLocalVulnerabilities } from "../../services/securityScan/localScanner.service.js";
import {
  computeGrade,
  computeSecurityScore,
  enrichFinding,
  sortFindings,
} from "../../services/securityScan/scoring.service.js";

describe("securityScan rules, local scanner & scoring", () => {
  test("detects injection, auth, TLS, cookie, prototype pollution, and secret exposures", () => {
    const rawKey = "sk-live-secret99887766554433221100";
    const findings = scanLocalVulnerabilities([
      {
        path: "server/src/routes/auth.js",
        content: [
          `const openaiKey = "${rawKey}";`,
          "const user = jwt.decode(req.headers.authorization);",
          "res.cookie('sid', token, { httpOnly: false, secure: true });",
          "res.redirect(req.query.next);",
          "const data = await fetch(req.query.targetUrl);",
          "target[req.body.field] = true;",
          "https.request({ rejectUnauthorized: false });",
          "const rows = await db.query(`SELECT * FROM accounts WHERE id = ${req.params.id}`);",
          "const docs = await Users.find({ $where: req.body.expr });",
          "fs.readFileSync(path.join('/srv/data', req.query.file));",
        ].join("\n"),
      },
    ]);

    const byType = new Map(findings.map((f) => [f.type, f]));
    expect(byType.has("HARDCODED_CREDENTIAL")).toBe(true);
    // Secret value must be masked in persisted descriptions
    expect(byType.get("HARDCODED_CREDENTIAL").description).not.toContain(rawKey);
    expect(byType.get("HARDCODED_CREDENTIAL").description).toContain("[REDACTED]");

    expect(byType.has("JWT_INSECURE")).toBe(true);
    expect(byType.has("INSECURE_COOKIE")).toBe(true);
    expect(byType.has("OPEN_REDIRECT")).toBe(true);
    expect(byType.has("SSRF_RISK")).toBe(true);
    expect(byType.has("PROTOTYPE_POLLUTION")).toBe(true);
    expect(byType.has("TLS_BYPASS")).toBe(true);
    expect(byType.has("SQL_INJECTION_RISK")).toBe(true);
    expect(byType.has("NOSQL_INJECTION_RISK")).toBe(true);
    expect(byType.has("PATH_TRAVERSAL_RISK")).toBe(true);
  });

  test("scans Dockerfile, .env, and package.json supply chain rules cleanly", () => {
    const findings = scanLocalVulnerabilities([
      {
        path: "Dockerfile",
        content: "FROM node:latest\nWORKDIR /app\nCMD [\"node\", \"index.js\"]\n",
      },
      {
        path: ".env.production",
        content: [
          "# comment",
          "DATABASE_URL=postgres://admin:RealProdPass123@db.internal:5432/app",
          "API_KEY=your_api_key_here",
        ].join("\n"),
      },
      {
        path: "package.json",
        content: JSON.stringify({
          dependencies: {
            express: "^5.0.0",
            unsafePkg: "*",
            httpPkg: "http://registry.example.com/pkg.tgz",
          },
        }),
      },
    ]);

    const types = findings.map((f) => f.type);
    expect(types).toContain("DOCKERFILE_LATEST_TAG");
    expect(types).toContain("DOCKERFILE_ROOT_USER");
    expect(types).toContain("DOTENV_EXPOSED");
    expect(types).toContain("UNPINNED_DEPENDENCY");
    expect(types).toContain("INSECURE_DEPENDENCY_URL");
    // Only DATABASE_URL should trigger DOTENV_EXPOSED, not placeholder API_KEY
    expect(findings.filter((f) => f.type === "DOTENV_EXPOSED")).toHaveLength(1);
  });

  test("avoids false positives on comments, placeholder secrets, regex.exec, and test fixtures", () => {
    const findings = scanLocalVulnerabilities([
      {
        path: ".env.example",
        content: "JWT_SECRET=real-looking-but-example-template-123456\n",
      },
      {
        path: "src/safeService.js",
        content: [
          "// eval(userInput) inside documentation comment",
          "/* child_process.exec(cmd) */",
          "const apiKey = 'your_api_key_here';",
          "const regex = /token=(.*)/.exec(input);",
          "const hash = crypto.createHash('sha256').update(input).digest('hex');",
        ].join("\n"),
      },
      {
        path: "src/tests/sample.test.js",
        content: "const secret = 'test_secret_fixture_value';\neval('1 + 1');\n",
      },
      {
        path: "apps/web/src/lib/i18n/en.js",
        content: [
          "export const en = {",
          "  settingPassword: 'Saving password...',",
          "  forgotPasswordLabel: 'Forgot your password?',",
          "};",
        ].join("\n"),
      },
      {
        path: "apps/web/src/lib/i18n/vi.js",
        content: "export const vi = { settingPassword: 'Đang lưu mật khẩu...' };\n",
      },
      {
        path: "apps/web/src/components/ResetModal.jsx",
        content: "const messages = { passwordLabel: 'Enter new password', secretHint: 'At least 8 characters' };\n",
      },
      {
        path: "apps/api/scripts/entrypoint.mjs",
        content: [
          "import { execSync, execFileSync } from 'node:child_process';",
          'execSync("npx prisma migrate deploy", { stdio: "inherit" });',
          "execFileSync('npx', ['prisma', 'generate']);",
        ].join("\n"),
      },
    ]);

    expect(findings).toEqual([]);
  });

  test("still detects true-positive live tokens in i18n and dynamic commands with shell=true or variables", () => {
    const findings = scanLocalVulnerabilities([
      {
        path: "apps/web/src/lib/i18n/en.js",
        content: "const leaked = 'sk-proj-abc1234567890abcdefghij123456';\n",
      },
      {
        path: "apps/api/scripts/deploy.mjs",
        content: [
          "execSync(`npx prisma ${cmd}`);",
          "exec('sh -c ' + userArg);",
          "spawn('sh', ['-c', task], { shell: true });",
        ].join("\n"),
      },
    ]);

    expect(findings.filter((f) => f.type === "HARDCODED_CREDENTIAL")).toHaveLength(1);
    expect(findings.filter((f) => f.type === "COMMAND_INJECTION")).toHaveLength(3);
  });

  test("rule catalog, metadata enrichment, scoring & grade boundaries work deterministically", () => {
    const catalog = getPublicRuleCatalog();
    expect(catalog.length).toBeGreaterThanOrEqual(SECURITY_RULES.length);
    for (const entry of catalog) {
      expect(entry.id).toBeTruthy();
      expect(entry.cwe).toMatch(/^CWE-\d+$/);
      expect(entry.owasp).toBeTruthy();
      expect(entry.remediation).toBeTruthy();
    }

    const meta = getRuleMetadata("SSRF");
    expect(meta.cwe).toBe("CWE-918");

    expect(maskSensitiveSnippet('const token = "ghp_1234567890abcdefghij1234567890abcdef";')).toContain(
      "[REDACTED]",
    );

    const enriched = enrichFinding(
      {
        id: "v1",
        snapshotId: "s1",
        type: "IDOR",
        severity: "high",
        file: "server/routes/orders.js",
        line: 42,
        description: "Missing user ownership check.",
      },
      {
        "IDOR::server/routes/orders.js::42": {
          source: "AI",
          remediation: "Filter order by req.user.id.",
        },
      },
    );
    expect(enriched.severity).toBe("HIGH");
    expect(enriched.source).toBe("AI");
    expect(enriched.cwe).toBe("CWE-639");
    expect(enriched.remediation).toBe("Filter order by req.user.id.");

    const scoreSummary = computeSecurityScore([
      { severity: "CRITICAL", type: "CODE_INJECTION", file: "a.js" },
      { severity: "HIGH", type: "XSS_RISK", file: "b.js" },
      { severity: "MEDIUM", type: "OPEN_REDIRECT", file: "b.js" },
    ]);
    expect(scoreSummary.score).toBe(58);
    expect(scoreSummary.grade).toBe("C");
    expect(scoreSummary.filesAffected).toBe(2);

    // Even a score of 75 cannot achieve grade B if a CRITICAL vulnerability exists
    expect(computeGrade(75, 1)).toBe("C");
    expect(computeGrade(95, 0)).toBe("A");
    expect(computeGrade(20, 2)).toBe("F");

    const sorted = sortFindings([
      { severity: "LOW", file: "z.js", line: 10 },
      { severity: "CRITICAL", file: "b.js", line: 2 },
      { severity: "CRITICAL", file: "a.js", line: 5 },
    ]);
    expect(sorted.map((f) => f.file)).toEqual(["a.js", "b.js", "z.js"]);
  });
});
