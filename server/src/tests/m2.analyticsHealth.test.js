import express from "express";
import request from "supertest";
import jwt from "jsonwebtoken";
import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  jest,
} from "@jest/globals";

const mockGetQueueRuntimeTelemetry = jest.fn(() => ({
  isRedisConnected: true,
  workerEnabled: true,
  activeWorkers: 2,
  runnerStatus: "READY",
}));

await jest.unstable_mockModule("../services/queue.service.js", () => ({
  getQueueRuntimeTelemetry: mockGetQueueRuntimeTelemetry,
}));

const { createAuthTestDatabase } = await import(
  "./helpers/authTestDatabase.js"
);
const { default: analyticsRoute } = await import(
  "../routes/analytics.route.js"
);
const { getInfrastructureHealth } = await import(
  "../services/analytics.service.js"
);

function signAccessToken(user) {
  return jwt.sign(
    {
      userId: user.id,
      email: user.email,
      systemRole: user.systemRole,
    },
    process.env.JWT_SECRET,
    { expiresIn: "15m" },
  );
}

function createAnalyticsTestApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/analytics", analyticsRoute);
  return app;
}

describe("M2 Analytics Auth & Infrastructure Health", () => {
  let testDb;
  let app;
  const originalAdminEmails = process.env.ADMIN_EMAILS;

  beforeAll(async () => {
    process.env.JWT_SECRET = "m2-analytics-test-secret";
    testDb = await createAuthTestDatabase();
    app = createAnalyticsTestApp();
  }, 60000);

  afterAll(async () => {
    if (originalAdminEmails === undefined) delete process.env.ADMIN_EMAILS;
    else process.env.ADMIN_EMAILS = originalAdminEmails;
    if (testDb) await testDb.close();
  });

  beforeEach(async () => {
    delete process.env.ADMIN_EMAILS;
    mockGetQueueRuntimeTelemetry.mockReturnValue({
      isRedisConnected: true,
      workerEnabled: true,
      activeWorkers: 2,
      runnerStatus: "READY",
    });
    await testDb.db.job.deleteMany({});
    await testDb.db.project.deleteMany({});
    await testDb.resetAuthTables();
  });

  describe("getInfrastructureHealth unit behavior", () => {
    it("reports DB connected with latencyMs and maps Redis READY / API_ONLY / DEGRADED states", async () => {
      const mockDb = { $queryRaw: jest.fn(async () => [{ "?column?": 1 }]) };

      const readyHealth = await getInfrastructureHealth({
        db: mockDb,
        getQueueTelemetry: () => ({
          isRedisConnected: true,
          workerEnabled: true,
          activeWorkers: 3,
          runnerStatus: "READY",
        }),
      });
      expect(readyHealth.db.connected).toBe(true);
      expect(typeof readyHealth.db.latencyMs).toBe("number");
      expect(readyHealth.redis).toEqual({
        connected: true,
        workerEnabled: true,
        activeWorkers: 3,
        runnerStatus: "READY",
      });

      const apiOnlyHealth = await getInfrastructureHealth({
        db: mockDb,
        getQueueTelemetry: () => ({
          isRedisConnected: true,
          workerEnabled: false,
          activeWorkers: 0,
          runnerStatus: "API_ONLY",
        }),
      });
      expect(apiOnlyHealth.redis).toEqual({
        connected: true,
        workerEnabled: false,
        activeWorkers: 0,
        runnerStatus: "API_ONLY",
      });

      const degradedHealth = await getInfrastructureHealth({
        db: mockDb,
        getQueueTelemetry: () => ({
          isRedisConnected: false,
          workerEnabled: false,
          activeWorkers: 0,
          runnerStatus: "DEGRADED",
        }),
      });
      expect(degradedHealth.redis).toEqual({
        connected: false,
        workerEnabled: false,
        activeWorkers: 0,
        runnerStatus: "DEGRADED",
      });
    });

    it("handles DB failure, pingRedis rejection, and telemetry errors gracefully without throwing", async () => {
      const consoleErrorSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});

      const failingDb = {
        $queryRaw: jest.fn(async () => {
          throw new Error("DB connection lost");
        }),
      };

      const healthWithPingFailure = await getInfrastructureHealth({
        db: failingDb,
        getQueueTelemetry: () => ({
          isRedisConnected: true,
          workerEnabled: true,
          activeWorkers: 1,
          runnerStatus: "READY",
        }),
        pingRedis: async () => {
          throw new Error("Redis ping timeout");
        },
      });

      expect(healthWithPingFailure).toEqual({
        db: { connected: false, latencyMs: null },
        redis: {
          connected: false,
          workerEnabled: false,
          activeWorkers: 0,
          runnerStatus: "DEGRADED",
        },
      });

      const healthWithTelemetryThrow = await getInfrastructureHealth({
        db: failingDb,
        getQueueTelemetry: () => {
          throw new Error("Telemetry crash");
        },
      });
      expect(healthWithTelemetryThrow.redis).toEqual({
        connected: false,
        workerEnabled: false,
        activeWorkers: 0,
        runnerStatus: "DEGRADED",
      });

      expect(consoleErrorSpy).toHaveBeenCalled();
      consoleErrorSpy.mockRestore();
    });
  });

  describe("GET /api/analytics/dashboard integration", () => {
    it("enforces auth, SystemRole (ADMIN/SUPERADMIN), ADMIN_EMAILS fallback, OPERATOR exclusion, and suspension blocking", async () => {
      const [user, operator, admin, superadmin, legacyAdmin, suspendedAdmin] =
        await Promise.all([
          testDb.db.user.create({
            data: {
              email: "regular@covai.dev",
              name: "Regular User",
              systemRole: "USER",
            },
          }),
          testDb.db.user.create({
            data: {
              email: "operator@covai.dev",
              name: "Operator User",
              systemRole: "OPERATOR",
            },
          }),
          testDb.db.user.create({
            data: {
              email: "admin@covai.dev",
              name: "Admin User",
              systemRole: "ADMIN",
            },
          }),
          testDb.db.user.create({
            data: {
              email: "superadmin@covai.dev",
              name: "Superadmin User",
              systemRole: "SUPERADMIN",
            },
          }),
          testDb.db.user.create({
            data: {
              email: "legacy.env.admin@covai.dev",
              name: "Legacy Env Admin",
              systemRole: "USER",
            },
          }),
          testDb.db.user.create({
            data: {
              email: "suspended.admin@covai.dev",
              name: "Suspended Admin",
              systemRole: "ADMIN",
              isSuspended: true,
            },
          }),
        ]);

      process.env.ADMIN_EMAILS = "legacy.env.admin@covai.dev";

      const unauthRes = await request(app).get("/api/analytics/dashboard");
      expect(unauthRes.status).toBe(401);

      const userRes = await request(app)
        .get("/api/analytics/dashboard")
        .set("Authorization", `Bearer ${signAccessToken(user)}`);
      expect(userRes.status).toBe(403);
      expect(userRes.body.code).toBe("ADMIN_REQUIRED");

      const operatorRes = await request(app)
        .get("/api/analytics/dashboard")
        .set("Authorization", `Bearer ${signAccessToken(operator)}`);
      expect(operatorRes.status).toBe(403);
      expect(operatorRes.body.code).toBe("ADMIN_REQUIRED");

      const suspendedRes = await request(app)
        .get("/api/analytics/dashboard")
        .set("Authorization", `Bearer ${signAccessToken(suspendedAdmin)}`);
      expect(suspendedRes.status).toBe(403);
      expect(suspendedRes.body.code).toBe("ACCOUNT_SUSPENDED");

      for (const allowedUser of [admin, superadmin, legacyAdmin]) {
        const res = await request(app)
          .get("/api/analytics/dashboard")
          .set("Authorization", `Bearer ${signAccessToken(allowedUser)}`);
        expect(res.status).toBe(200);
        expect(res.body.success).toBe(true);
      }
    });

    it("returns overview, topUsers, recentJobs (with createdAt), and live DB/Redis health", async () => {
      const admin = await testDb.db.user.create({
        data: {
          email: "analytics.admin@covai.dev",
          name: "Analytics Admin",
          systemRole: "ADMIN",
          aiUsageCount: 12,
          aiTokenUsage: 9500,
        },
      });
      const dev = await testDb.db.user.create({
        data: {
          email: "analytics.dev@covai.dev",
          name: "Analytics Dev",
          systemRole: "USER",
          aiUsageCount: 4,
          aiTokenUsage: 2500,
        },
      });

      const project = await testDb.db.project.create({
        data: {
          ownerId: dev.id,
          name: "Analytics Demo Project",
        },
      });

      await testDb.db.job.create({
        data: {
          projectId: project.id,
          userId: dev.id,
          type: "RUN_VITEST_TESTS",
          status: "SUCCESS",
          computeTimeMs: 1450,
          startedAt: new Date(Date.now() - 5000),
          finishedAt: new Date(Date.now() - 3550),
        },
      });
      await testDb.db.job.create({
        data: {
          projectId: project.id,
          userId: admin.id,
          type: "PLAYWRIGHT_SYSTEM_TEST",
          status: "FAILED",
          computeTimeMs: 800,
        },
      });

      const res = await request(app)
        .get("/api/analytics/dashboard")
        .set("Authorization", `Bearer ${signAccessToken(admin)}`);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);

      const { overview, topUsers, recentJobs, health } = res.body.data;
      expect(overview).toMatchObject({
        totalUsers: 2,
        totalProjects: 1,
        totalJobs: 2,
        totalAiUsage: 16,
        totalAiTokens: 12000,
        totalComputeTimeMs: 2250,
      });
      expect(overview.jobsByStatus).toEqual(
        expect.arrayContaining([
          { status: "SUCCESS", count: 1 },
          { status: "FAILED", count: 1 },
        ]),
      );

      expect(topUsers[0]).toMatchObject({
        id: admin.id,
        email: "analytics.admin@covai.dev",
        aiTokenUsage: 9500,
      });

      expect(recentJobs).toHaveLength(2);
      for (const job of recentJobs) {
        expect(job.createdAt).toBeTruthy();
        expect(new Date(job.createdAt).toString()).not.toBe("Invalid Date");
        expect(job.project?.name).toBe("Analytics Demo Project");
      }

      expect(health.db.connected).toBe(true);
      expect(typeof health.db.latencyMs).toBe("number");
      expect(health.redis).toEqual({
        connected: true,
        workerEnabled: true,
        activeWorkers: 2,
        runnerStatus: "READY",
      });
    });
  });
});
