import { jest } from "@jest/globals";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const mockPrisma = {
  vulnerability: { findMany: jest.fn() },
  job: { findFirst: jest.fn(), findMany: jest.fn() },
};
const mockResolveProjectAccess = jest.fn();
const mockResolveOwnedProjectSnapshot = jest.fn();
const mockCreateSnapshotJob = jest.fn();
const mockCancelJob = jest.fn();
const mockAddJobToQueue = jest.fn();

await jest.unstable_mockModule("../../config/prisma.js", () => ({ default: mockPrisma }));
await jest.unstable_mockModule("../../services/projectAccess.service.js", () => ({
  resolveProjectAccess: mockResolveProjectAccess,
  resolveSnapshotAccess: jest.fn(),
  withProjectGuard: jest.fn((_, fn) => fn()),
}));
await jest.unstable_mockModule("../../services/projectScope.service.js", () => ({
  resolveOwnedProjectSnapshot: mockResolveOwnedProjectSnapshot,
}));
await jest.unstable_mockModule("../../services/job.service.js", () => ({
  createSnapshotJob: mockCreateSnapshotJob,
  cancelJob: mockCancelJob,
  getJobById: jest.fn(),
  addJobLog: jest.fn(),
}));
await jest.unstable_mockModule("../../services/queue.service.js", () => ({
  addJobToQueue: mockAddJobToQueue,
}));

const {
  JOB_SECURITY_SELECT,
  VULNERABILITY_SELECT,
  startSecurityScan,
  getSecurityScanReport,
  listSecurityScanHistory,
  exportSecurityScanReport,
  cancelSecurityScanJob,
  getSecurityRuleCatalog,
} = await import("../../services/securityScan/report.service.js");
const {
  runSecurityScan,
  fetchSecurityHistory,
  exportSecurityReport,
  cancelSecurityScan,
  fetchSecurityRules,
} = await import("../../controllers/securityScan.controller.js");
const { projectEndpointRule } = await import("../../middlewares/projectEndpointPolicy.js");
const { roleAllows } = await import("../../../../shared/projectAccess.js");
const { ServiceError } = await import("../../utils/serviceError.js");

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function extractModelFields(schemaText, modelName) {
  const re = new RegExp(`model\\s+${modelName}\\s*\\{([\\s\\S]*?)\\n\\}`, "m");
  const match = re.exec(schemaText);
  if (!match) return new Set();
  const fields = new Set();
  for (const rawLine of match[1].split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("@@")) continue;
    const fieldName = trimmed.split(/\s+/)[0];
    if (fieldName) fields.add(fieldName);
  }
  return fields;
}

const makeRes = () => ({
  statusCode: 200,
  headers: {},
  body: null,
  status(code) {
    this.statusCode = code;
    return this;
  },
  setHeader(key, val) {
    this.headers[key.toLowerCase()] = val;
  },
  json(payload) {
    this.body = payload;
    return this;
  },
  send(payload) {
    this.body = payload;
    return this;
  },
});

describe("securityScan service, schema contract, controller & RBAC", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockResolveProjectAccess.mockResolvedValue({ project: { id: "p1" }, role: "OWNER" });
    mockResolveOwnedProjectSnapshot.mockResolvedValue({ snapshot: { id: "s1", rootDir: "/tmp/s1" } });
  });

  test("Prisma select constants match real columns in server/prisma/schema.prisma", () => {
    const schemaPath = path.resolve(__dirname, "../../../prisma/schema.prisma");
    const schemaText = fs.readFileSync(schemaPath, "utf-8");

    const jobFields = extractModelFields(schemaText, "Job");
    const vulnFields = extractModelFields(schemaText, "Vulnerability");

    expect(jobFields.size).toBeGreaterThan(5);
    expect(vulnFields.size).toBeGreaterThan(4);

    for (const key of Object.keys(JOB_SECURITY_SELECT)) {
      expect(jobFields.has(key)).toBe(true);
    }
    expect(JOB_SECURITY_SELECT.updatedAt).toBeUndefined();

    for (const key of Object.keys(VULNERABILITY_SELECT)) {
      expect(vulnFields.has(key)).toBe(true);
    }
  });

  test("projectEndpointRule enforces RBAC capabilities for security-scan routes", () => {
    expect(projectEndpointRule("security-scan", "GET", "/", { projectId: "p1" }).capability).toBe("project.read");
    expect(projectEndpointRule("security-scan", "GET", "/history", { projectId: "p1" }).capability).toBe("project.read");
    expect(projectEndpointRule("security-scan", "GET", "/rules", { projectId: "p1" }).capability).toBe("project.read");
    expect(projectEndpointRule("security-scan", "GET", "/export", { projectId: "p1" }).capability).toBe("project.export");
    expect(projectEndpointRule("security-scan", "POST", "/", { projectId: "p1" }).capability).toBe("tests.run");
    expect(projectEndpointRule("security-scan", "POST", "/run", { projectId: "p1" }).capability).toBe("tests.run");
    expect(projectEndpointRule("security-scan", "POST", "/jobs/j1/cancel", { projectId: "p1" }).capability).toBe("tests.run");

    expect(roleAllows("OWNER", "tests.run")).toBe(true);
    expect(roleAllows("EDITOR", "tests.run")).toBe(true);
    expect(roleAllows("VIEWER", "tests.run")).toBe(false);
    expect(roleAllows("VIEWER", "project.read")).toBe(true);
    expect(roleAllows("VIEWER", "project.export")).toBe(true);
  });

  test("getSecurityScanReport returns clean NO_SNAPSHOT state when project has no snapshots", async () => {
    mockResolveOwnedProjectSnapshot.mockRejectedValueOnce(
      new ServiceError("Project or snapshot not found", 404),
    );

    const report = await getSecurityScanReport({ projectId: "p1", userId: "u1" });
    expect(report).toMatchObject({
      projectId: "p1",
      snapshotId: null,
      hasSnapshot: false,
      summary: { total: 0, score: 100, grade: "A" },
      findings: [],
    });
  });

  test("history, export (CSV formula neutralization, Markdown, JSON), rules & cancel endpoints", async () => {
    mockPrisma.job.findMany.mockResolvedValueOnce([
      {
        id: "job-100",
        snapshotId: "s1",
        status: "SUCCESS",
        progress: 100,
        errorMessage: null,
        payloadJson: JSON.stringify({ includeAi: true }),
        resultJson: JSON.stringify({
          filesScanned: 18,
          totalFindings: 1,
          score: 88,
          grade: "B",
          aiReview: { enabled: true, status: "COMPLETED", error: null, filesReviewed: 5 },
        }),
        startedAt: new Date("2026-12-12T01:00:00Z"),
        finishedAt: new Date("2026-12-12T01:00:04Z"),
        createdAt: new Date("2026-12-12T00:59:59Z"),
        computeTimeMs: 4000,
      },
    ]);

    const histRes = makeRes();
    await fetchSecurityHistory({ params: { projectId: "p1" }, query: {}, user: { id: "u1" } }, histRes);
    expect(histRes.statusCode).toBe(200);
    expect(histRes.body.data[0]).toMatchObject({
      id: "job-100",
      score: 88,
      grade: "B",
      filesScanned: 18,
      durationMs: 4000,
    });

    mockPrisma.vulnerability.findMany.mockResolvedValue([
      {
        id: "v-1",
        snapshotId: "s1",
        type: "XSS_RISK",
        severity: "HIGH",
        file: "client/App.jsx",
        line: 14,
        description: "=CMD('calc') injection formula payload",
        createdAt: new Date("2026-12-12T01:00:00Z"),
      },
    ]);
    mockPrisma.job.findFirst.mockResolvedValue({
      id: "job-100",
      status: "SUCCESS",
      progress: 100,
      payloadJson: "{}",
      resultJson: JSON.stringify({ filesScanned: 18, aiReview: { enabled: false, status: "SKIPPED" } }),
      startedAt: new Date("2026-12-12T01:00:00Z"),
      finishedAt: new Date("2026-12-12T01:00:04Z"),
      createdAt: new Date("2026-12-12T00:59:59Z"),
      computeTimeMs: 4000,
    });

    const csvRes = makeRes();
    await exportSecurityReport(
      { params: { projectId: "p1" }, query: { format: "csv" }, user: { id: "u1" } },
      csvRes,
    );
    expect(csvRes.statusCode).toBe(200);
    expect(csvRes.headers["content-type"]).toContain("text/csv");
    expect(csvRes.body).toContain("'=CMD('calc')");

    const mdExport = await exportSecurityScanReport({ projectId: "p1", userId: "u1", format: "markdown" });
    expect(mdExport.filename).toMatch(/\.md$/);
    expect(mdExport.content).toContain("# CovAI Security Scan Report");
    expect(mdExport.content).toContain("XSS_RISK");

    await expect(
      exportSecurityScanReport({ projectId: "p1", userId: "u1", format: "exe" }),
    ).rejects.toThrow("Unsupported export format");

    const rulesRes = makeRes();
    await fetchSecurityRules({ params: { projectId: "p1" }, user: { id: "u1" } }, rulesRes);
    expect(rulesRes.statusCode).toBe(200);
    expect(rulesRes.body.data.length).toBeGreaterThan(10);

    mockPrisma.job.findFirst.mockResolvedValueOnce({ id: "job-run", status: "RUNNING" });
    mockCancelJob.mockResolvedValueOnce({ id: "job-run", status: "CANCELED" });
    const cancelRes = makeRes();
    await cancelSecurityScan(
      { params: { projectId: "p1", jobId: "job-run" }, user: { id: "u1" } },
      cancelRes,
    );
    expect(cancelRes.statusCode).toBe(200);
    expect(cancelRes.body.data.status).toBe("CANCELED");

    mockPrisma.job.findFirst.mockResolvedValueOnce(null);
    await expect(
      cancelSecurityScanJob({ projectId: "p1", jobId: "missing", userId: "u1" }),
    ).rejects.toThrow("not found");
  });

  test("runSecurityScan omits empty/null requestId and passes plain payloadJson object to createSnapshotJob", async () => {
    mockCreateSnapshotJob.mockResolvedValue({
      id: "job-sec-2",
      projectId: "p1",
      snapshotId: "s1",
      type: "SECURITY_ANALYSIS",
      status: "QUEUED",
      progress: 0,
      reused: false,
    });
    mockAddJobToQueue.mockResolvedValue({ id: "job-sec-2" });

    const res = makeRes();
    await runSecurityScan(
      { params: { projectId: "p1" }, body: { includeAi: false }, user: { id: "u1" } },
      res,
    );
    expect(res.statusCode).toBe(202);
    expect(mockCreateSnapshotJob).toHaveBeenCalledTimes(1);
    const jobArg = mockCreateSnapshotJob.mock.calls[0][0];
    expect(jobArg).not.toHaveProperty("requestId");
    expect(jobArg.payloadJson).toEqual({ snapshotId: "s1", includeAi: false });

    await startSecurityScan({ projectId: "p1", userId: "u1", includeAi: true, requestId: null });
    expect(mockCreateSnapshotJob.mock.calls[1][0]).not.toHaveProperty("requestId");
  });
});
