import { jest } from "@jest/globals";
import express from "express";
import jwt from "jsonwebtoken";
import request from "supertest";

const mockPrisma = {
  user: {
    findUnique: jest.fn(),
    count: jest.fn(),
    aggregate: jest.fn(),
    findMany: jest.fn(),
  },
  project: {
    count: jest.fn(),
  },
  job: {
    count: jest.fn(),
    aggregate: jest.fn(),
    groupBy: jest.fn(),
    findMany: jest.fn(),
  },
};

jest.unstable_mockModule("../config/prisma.js", () => ({
  default: mockPrisma,
}));

const { default: analyticsRoute } = await import("../routes/analytics.route.js");

function makeJwt(userId, email) {
  return jwt.sign(
    { userId, userEmail: email, userName: "User", authProvider: "email" },
    process.env.JWT_SECRET,
    { expiresIn: "15m" },
  );
}

describe("GET /api/analytics/dashboard (Admin Analytics RBAC & Metrics)", () => {
  let app;

  beforeAll(() => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || "ci-test-jwt-secret-must-be-at-least-32-chars";
    process.env.ADMIN_EMAILS = "admin@covai.test";
    app = express();
    app.use("/api/analytics", analyticsRoute);
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockPrisma.user.count.mockResolvedValue(12);
    mockPrisma.project.count.mockResolvedValue(8);
    mockPrisma.job.count.mockResolvedValue(45);
    mockPrisma.user.aggregate.mockResolvedValue({ _sum: { aiUsageCount: 0, aiTokenUsage: 12000 } });
    mockPrisma.job.aggregate.mockResolvedValue({ _sum: { computeTimeMs: 360000 } });
    mockPrisma.job.groupBy.mockResolvedValue([
      { status: "SUCCESS", _count: { id: 40 } },
      { status: "FAILED", _count: { id: 5 } },
    ]);
    mockPrisma.user.findMany.mockResolvedValue([
      { id: "u1", email: "dev@covai.test", name: "Dev", aiUsageCount: 0, aiTokenUsage: 9000 },
    ]);
    mockPrisma.job.findMany.mockResolvedValue([
      {
        id: "j1",
        type: "RUN_TESTS",
        status: "SUCCESS",
        computeTimeMs: 1200,
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        user: { name: "Dev", email: "dev@covai.test" },
        project: { name: "Demo" },
      },
    ]);
  });

  it("returns 401 when unauthenticated", async () => {
    const res = await request(app).get("/api/analytics/dashboard");
    expect(res.status).toBe(401);
  });

  it("returns 403 for non-admin users", async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      email: "user@covai.test",
      systemRole: "USER",
      isSuspended: false,
    });
    const token = makeJwt("u-regular", "user@covai.test");
    const res = await request(app)
      .get("/api/analytics/dashboard")
      .set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(403);
  });

  it("returns 200 with overview, topUsers, and recentJobs for ADMIN_EMAILS user", async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      email: "admin@covai.test",
      systemRole: "USER",
      isSuspended: false,
    });
    const token = makeJwt("u-admin", "admin@covai.test");
    const res = await request(app)
      .get("/api/analytics/dashboard?topLimit=5&jobsLimit=10")
      .set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.overview).toMatchObject({
      totalUsers: 12,
      totalProjects: 8,
      totalJobs: 45,
      totalAiTokens: 12000,
      totalComputeTimeMs: 360000,
    });
    expect(res.body.data.topUsers).toHaveLength(1);
    expect(res.body.data.recentJobs).toHaveLength(1);
  });

  it("returns 200 for DB systemRole ADMIN and 403 when suspended", async () => {
    mockPrisma.user.findUnique.mockResolvedValue({
      email: "roleadmin@covai.test",
      systemRole: "ADMIN",
      isSuspended: false,
    });
    const token = makeJwt("u-role-admin", "roleadmin@covai.test");
    const okRes = await request(app)
      .get("/api/analytics/dashboard")
      .set("Authorization", `Bearer ${token}`);
    expect(okRes.status).toBe(200);

    mockPrisma.user.findUnique.mockResolvedValue({
      email: "roleadmin@covai.test",
      systemRole: "ADMIN",
      isSuspended: true,
    });
    const suspendedRes = await request(app)
      .get("/api/analytics/dashboard")
      .set("Authorization", `Bearer ${token}`);
    expect(suspendedRes.status).toBe(403);
  });
});
