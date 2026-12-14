import { jest } from "@jest/globals";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const mockGenerateText = jest.fn();

await jest.unstable_mockModule("../services/gemini.service.js", () => ({
  generateText: mockGenerateText,
  withGeminiChannel: (_channel, fn) => fn(),
  getCurrentGeminiChannel: () => "UNIT_TEST",
}));

const mockPrisma = {
  vulnerability: {
    findMany: jest.fn(),
  },
  job: {
    findFirst: jest.fn(),
  },
};

const mockResolveProjectAccess = jest.fn();
const mockResolveOwnedProjectSnapshot = jest.fn();
const mockCreateSnapshotJob = jest.fn();
const mockAddJobToQueue = jest.fn();

await jest.unstable_mockModule("../config/prisma.js", () => ({
  default: mockPrisma,
}));
await jest.unstable_mockModule("../services/projectAccess.service.js", () => ({
  resolveProjectAccess: mockResolveProjectAccess,
  withProjectGuard: jest.fn((_, fn) => fn()),
}));
await jest.unstable_mockModule("../services/projectScope.service.js", () => ({
  resolveOwnedProjectSnapshot: mockResolveOwnedProjectSnapshot,
}));
await jest.unstable_mockModule("../services/job.service.js", () => ({
  getJobById: jest.fn(),
  addJobLog: jest.fn(),
  createSnapshotJob: mockCreateSnapshotJob,
}));
await jest.unstable_mockModule("../services/queue.service.js", () => ({
  addJobToQueue: mockAddJobToQueue,
}));

const {
  scanLocalVulnerabilities,
  parseAiSecurityFindings,
  scanAiVulnerabilities,
} = await import("../services/securityScanner.service.js");
const { loadSourceFilesForSecurityScan } = await import(
  "../services/securityScanJob.service.js"
);
const { startSecurityScan, getSecurityScanReport } = await import(
  "../services/securityScan.service.js"
);
const { runSecurityScan, fetchSecurityReport } = await import(
  "../controllers/securityScan.controller.js"
);

const makeRes = () => {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
  return res;
};

describe("securityScanner.service + controller", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockResolveProjectAccess.mockResolvedValue({
      project: { id: "proj-1" },
      role: "OWNER",
    });
    mockResolveOwnedProjectSnapshot.mockResolvedValue({
      snapshot: { id: "snap-1", rootDir: "/tmp/snap-1" },
    });
  });

  test("avoids false positives on regex.exec() while flagging command injection and multiple rules on same file", () => {
    const findings = scanLocalVulnerabilities([
      {
        path: "src/parser.js",
        content: [
          "const re = /token=(.*)/;",
          "const match = re.exec(input);",
          "const key = 'sk-1234567890abcdefghij123456';",
          "eval(userCode); child_process.exec(cmd);",
          "db.query(`SELECT * FROM users WHERE id = ${id}`);",
          "element.innerHTML = payload;",
          "crypto.createHash('md5').update(x).digest('hex');",
        ].join("\n"),
      },
    ]);

    const types = findings.map((f) => f.type);
    expect(types).toContain("HARDCODED_CREDENTIAL");
    expect(types).toContain("CODE_INJECTION");
    expect(types).toContain("COMMAND_INJECTION");
    expect(types).toContain("SQL_INJECTION_RISK");
    expect(types).toContain("XSS_RISK");
    expect(types).toContain("INSECURE_CRYPTO");

    const regexOnlyFindings = scanLocalVulnerabilities([
      {
        path: "src/safe.js",
        content: "const m = /^[a-z]+$/.exec(value);\n",
      },
    ]);
    expect(regexOnlyFindings).toEqual([]);
  });

  test("parses noisy AI findings using jsonrepair + zod and handles empty/malformed responses gracefully", async () => {
    const repaired = parseAiSecurityFindings(
      "```json\n[{type: 'idor', severity: 'high', file: '/routes/users.js', line: '18', description: 'Missing ownership check',},]\n```",
    );
    expect(repaired).toEqual([
      {
        type: "IDOR",
        severity: "HIGH",
        file: "routes/users.js",
        line: 18,
        description: "Missing ownership check",
      },
    ]);

    mockGenerateText.mockResolvedValueOnce(
      '[{"type":"SSRF","severity":"critical","file":"src/fetch.js","line":9,"description":"Unvalidated outbound URL"}]',
    );
    const aiResults = await scanAiVulnerabilities(
      [{ path: "src/fetch.js", content: "fetch(req.query.url);" }],
      { userId: "user-1" },
    );
    expect(aiResults).toHaveLength(1);
    expect(aiResults[0].type).toBe("SSRF");
    expect(aiResults[0].severity).toBe("CRITICAL");

    mockGenerateText.mockResolvedValueOnce("not json at all ???");
    const emptyOnBad = await scanAiVulnerabilities([
      { path: "src/a.js", content: "export const a = 1;" },
    ]);
    expect(emptyOnBad).toEqual([]);
  });

  test("loadSourceFilesForSecurityScan skips build/node_modules dirs and normalizes relative POSIX paths", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "covai-sec-scan-"));
    try {
      await fs.mkdir(path.join(tmp, "src"), { recursive: true });
      await fs.mkdir(path.join(tmp, "node_modules", "pkg"), { recursive: true });
      await fs.mkdir(path.join(tmp, "coverage"), { recursive: true });
      await fs.writeFile(path.join(tmp, "src", "index.js"), "export const x = 1;\n");
      await fs.writeFile(path.join(tmp, "package.json"), '{"dependencies":{"bad":"*"}}\n');
      await fs.writeFile(path.join(tmp, "node_modules", "pkg", "index.js"), "eval(x);");
      await fs.writeFile(path.join(tmp, "coverage", "report.js"), "eval(x);");

      const loaded = loadSourceFilesForSecurityScan(tmp);
      expect(loaded.map((f) => f.path).sort()).toEqual(["package.json", "src/index.js"]);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  test("triggerSecurityScan queues SECURITY_ANALYSIS job and fetchSecurityReport returns severity counts", async () => {
    mockCreateSnapshotJob.mockResolvedValueOnce({
      id: "job-sec-1",
      projectId: "proj-1",
      snapshotId: "snap-1",
      type: "SECURITY_ANALYSIS",
      status: "QUEUED",
      progress: 0,
      reused: false,
    });
    mockAddJobToQueue.mockResolvedValueOnce({ id: "job-sec-1" });

    const trigRes = makeRes();
    await runSecurityScan(
      {
        params: { id: "proj-1" },
        body: { includeAi: false },
        user: { id: "user-1" },
      },
      trigRes,
    );
    expect(trigRes.statusCode).toBe(202);
    expect(trigRes.body.success).toBe(true);
    expect(mockAddJobToQueue).toHaveBeenCalledWith("SECURITY_ANALYSIS", "job-sec-1");

    mockPrisma.vulnerability.findMany.mockResolvedValueOnce([
      {
        id: "v-2",
        snapshotId: "snap-1",
        type: "XSS_RISK",
        severity: "LOW",
        file: "src/b.js",
        line: 4,
        description: "Low warning",
        createdAt: new Date("2026-01-01T00:00:00Z"),
      },
      {
        id: "v-1",
        snapshotId: "snap-1",
        type: "CODE_INJECTION",
        severity: "CRITICAL",
        file: "src/a.js",
        line: 2,
        description: "eval call",
        createdAt: new Date("2026-01-01T00:00:00Z"),
      },
    ]);
    mockPrisma.job.findFirst.mockResolvedValueOnce({
      id: "job-sec-1",
      status: "SUCCESS",
      progress: 100,
      errorMessage: null,
      payloadJson: "{}",
      createdAt: new Date("2026-01-01T00:00:00Z"),
      finishedAt: new Date("2026-01-01T00:01:00Z"),
    });

    const repRes = makeRes();
    await fetchSecurityReport(
      { params: { id: "proj-1" }, query: {}, user: { id: "user-1" } },
      repRes,
    );
    expect(repRes.statusCode).toBe(200);
    expect(repRes.body.data.summary.total).toBe(2);
    expect(repRes.body.data.summary.bySeverity).toEqual({
      CRITICAL: 1,
      HIGH: 0,
      MEDIUM: 0,
      LOW: 1,
    });
    expect(repRes.body.data.findings[0].severity).toBe("CRITICAL");
  });
});
