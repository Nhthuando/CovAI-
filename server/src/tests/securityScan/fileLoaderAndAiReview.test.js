import { jest } from "@jest/globals";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const mockGenerateText = jest.fn();

await jest.unstable_mockModule("../../services/gemini.service.js", () => ({
  generateText: mockGenerateText,
}));
await jest.unstable_mockModule("../../services/geminiTokenTracker.service.js", () => ({
  withGeminiChannel: (_channel, fn) => fn(),
}));

const {
  loadSourceFilesForSecurityScan,
  loadSourceFilesWithStats,
  rankFilesForAiReview,
} = await import("../../services/securityScan/fileLoader.service.js");
const {
  parseAiSecurityFindings,
  parseAiSecurityFindingsDetailed,
  scanAiVulnerabilities,
} = await import("../../services/securityScan/aiReview.service.js");

describe("securityScan file loader & AI review", () => {
  test("loads supported files with exact {path, content} shape and excludes noise/minified/binary files", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "covai-sec-loader-"));
    try {
      await fs.mkdir(path.join(tmp, "src", "auth"), { recursive: true });
      await fs.mkdir(path.join(tmp, "node_modules", "dep"), { recursive: true });
      await fs.mkdir(path.join(tmp, ".git"), { recursive: true });

      await fs.writeFile(path.join(tmp, "src", "auth", "login.js"), "export const login = () => {};\n");
      await fs.writeFile(path.join(tmp, "Dockerfile"), "FROM node:22-alpine\n");
      await fs.writeFile(path.join(tmp, ".env.example"), "SECRET=placeholder\n");
      await fs.writeFile(path.join(tmp, "package-lock.json"), "{}\n");
      await fs.writeFile(path.join(tmp, "app.min.js"), "console.log(1);");
      await fs.writeFile(path.join(tmp, "binary.js"), Buffer.from([0x61, 0x00, 0x62]));
      await fs.writeFile(path.join(tmp, "node_modules", "dep", "index.js"), "eval('x');");
      await fs.writeFile(path.join(tmp, ".git", "config"), "core");

      const loaded = loadSourceFilesForSecurityScan(tmp);
      expect(loaded.map((f) => f.path)).toEqual(["Dockerfile", "src/auth/login.js"]);
      for (const item of loaded) {
        expect(Object.keys(item).sort()).toEqual(["content", "path"]);
      }

      await fs.mkdir(path.join(tmp, "apps", "web", "src", "i18n"), { recursive: true });
      await fs.mkdir(path.join(tmp, "apps", "web", "src", "components"), { recursive: true });
      await fs.writeFile(path.join(tmp, "apps", "web", "src", "i18n", "en.js"), "export const a = 1;\n");
      await fs.writeFile(path.join(tmp, "apps", "web", "src", "components", "Card.jsx"), "export const Card = () => null;\n");

      const capped = loadSourceFilesWithStats(tmp, { maxFiles: 3 });
      expect(capped.totalEligibleFiles).toBe(4);
      expect(capped.truncated).toBe(true);
      expect(capped.files.map((f) => f.path)).toEqual([
        "apps/web/src/components/Card.jsx",
        "Dockerfile",
        "src/auth/login.js",
      ]);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("rankFilesForAiReview prioritizes auth/routes/controllers over generic UI files and skips test files", () => {
    const ranked = rankFilesForAiReview(
      [
        { path: "client/components/Button.jsx", content: "export const Button = () => null;" },
        { path: "server/routes/auth.route.js", content: "router.post('/login', (req, res) => jwt.verify(req.body.t));" },
        { path: "server/routes/auth.test.js", content: "describe('auth', () => {});" },
        { path: "package.json", content: "{}" },
      ],
      5,
    );

    expect(ranked.map((f) => f.path)).toEqual([
      "server/routes/auth.route.js",
      "client/components/Button.jsx",
    ]);
  });

  test("AI review reports metadata for success, quota failure, malformed output, and empty input", async () => {
    const metaUpdates = [];

    mockGenerateText.mockResolvedValueOnce(
      "```json\n[{type: 'idor', severity: 'high', file: '/api/orders.js', line: '25', cwe: 'CWE-639', remediation: 'Check ownerId', description: 'Missing owner check'}]\n```",
    );

    const parsedDetailed = parseAiSecurityFindingsDetailed(
      '[{"type":"idor","severity":"high","file":"api/orders.js","line":25,"cwe":"CWE-639","remediation":"Check ownerId","description":"Missing owner check"}]',
    );
    expect(parsedDetailed[0]).toMatchObject({
      type: "IDOR",
      cwe: "CWE-639",
      remediation: "Check ownerId",
    });
    expect(
      parseAiSecurityFindings(
        '[{"type":"idor","severity":"high","file":"api/orders.js","line":25,"cwe":"CWE-639","description":"Missing owner check"}]',
      ),
    ).toEqual([
      {
        type: "IDOR",
        severity: "HIGH",
        file: "api/orders.js",
        line: 25,
        description: "Missing owner check",
      },
    ]);

    const okFindings = await scanAiVulnerabilities(
      [{ path: "server/api/orders.js", content: "app.get('/orders/:id', handler);" }],
      { userId: "u1", onResultMeta: (m) => metaUpdates.push(m) },
    );
    expect(okFindings).toHaveLength(1);
    expect(metaUpdates.at(-1).status).toBe("COMPLETED");
    expect(metaUpdates.at(-1).filesReviewed).toBe(1);

    mockGenerateText.mockRejectedValueOnce(
      Object.assign(new Error("Daily AI quota exceeded"), { statusCode: 429 }),
    );
    const consoleErrSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const quotaFindings = await scanAiVulnerabilities(
      [{ path: "server/api/orders.js", content: "app.get('/orders/:id', handler);" }],
      { userId: "u1", onResultMeta: (m) => metaUpdates.push(m) },
    );
    consoleErrSpy.mockRestore();
    expect(quotaFindings).toEqual([]);
    expect(metaUpdates.at(-1)).toMatchObject({
      status: "QUOTA_EXCEEDED",
      error: "Daily AI quota exceeded",
    });

    const skipped = await scanAiVulnerabilities([], {
      onResultMeta: (m) => metaUpdates.push(m),
    });
    expect(skipped).toEqual([]);
    expect(metaUpdates.at(-1).status).toBe("SKIPPED");

    mockGenerateText.mockResolvedValueOnce("```json\n[]\n```");
    const fencedEmpty = await scanAiVulnerabilities(
      [{ path: "server/api/orders.js", content: "app.get('/orders/:id', handler);" }],
      { userId: "u1", onResultMeta: (m) => metaUpdates.push(m) },
    );
    expect(fencedEmpty).toEqual([]);
    expect(metaUpdates.at(-1).status).toBe("COMPLETED");

    mockGenerateText.mockResolvedValueOnce(
      JSON.stringify({
        findings: [
          {
            type: "SSRF",
            severity: "high",
            file: "server/api/proxy.js",
            line: "14-18",
            cwe: null,
            owasp: null,
            remediation: null,
            description: "Unvalidated target URL passed to fetch().",
          },
          {
            invalid: true,
          },
        ],
      }),
    );
    const tolerantFindings = await scanAiVulnerabilities(
      [{ path: "server/api/proxy.js", content: "fetch(req.query.u);" }],
      { userId: "u1", onResultMeta: (m) => metaUpdates.push(m) },
    );
    expect(tolerantFindings).toEqual([
      {
        type: "SSRF",
        severity: "HIGH",
        file: "server/api/proxy.js",
        line: 14,
        description: "Unvalidated target URL passed to fetch().",
      },
    ]);
    expect(metaUpdates.at(-1).status).toBe("COMPLETED");

    mockGenerateText.mockResolvedValueOnce("{}");
    const emptyObjResult = await scanAiVulnerabilities(
      [{ path: "server/api/orders.js", content: "app.get('/orders/:id', handler);" }],
      { userId: "u1", onResultMeta: (m) => metaUpdates.push(m) },
    );
    expect(emptyObjResult).toEqual([]);
    expect(metaUpdates.at(-1).status).toBe("COMPLETED");

    mockGenerateText.mockResolvedValueOnce(
      JSON.stringify({
        filesScanned: ["server/api/a.js"],
        issues: [
          {
            type: "IDOR",
            severity: "HIGH",
            file: "server/api/a.js",
            line: 5,
            description: "Missing check",
          },
        ],
      }),
    );
    const multiArrayObjResult = await scanAiVulnerabilities(
      [{ path: "server/api/a.js", content: "app.get('/a/:id', handler);" }],
      { userId: "u1", onResultMeta: (m) => metaUpdates.push(m) },
    );
    expect(multiArrayObjResult).toEqual([
      {
        type: "IDOR",
        severity: "HIGH",
        file: "server/api/a.js",
        line: 5,
        description: "Missing check",
      },
    ]);
    expect(metaUpdates.at(-1).status).toBe("COMPLETED");

    mockGenerateText.mockResolvedValueOnce("Unable to analyze response ???");
    const consoleWarnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const badText = await scanAiVulnerabilities(
      [{ path: "server/api/proxy.js", content: "fetch(req.query.u);" }],
      { userId: "u1", onResultMeta: (m) => metaUpdates.push(m) },
    );
    consoleWarnSpy.mockRestore();
    expect(badText).toEqual([]);
    expect(metaUpdates.at(-1).status).toBe("PARSE_EMPTY");
  });
});
