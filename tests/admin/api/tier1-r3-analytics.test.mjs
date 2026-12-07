import { afterAll, beforeAll, expect, test } from "@jest/globals";
import { api, authHeader } from "../../helpers/api.mjs";
import { disconnectDb, getDb } from "../../helpers/db.mjs";
import {
  cleanupAdminFixtures,
  createFixtureTracker,
  createUserWithRole,
  seedProjectAndJob,
} from "../helpers/admin-fixtures.mjs";

const tracker = createFixtureTracker();
let adminActor;
let superAdminActor;
let highAiUser;
let midAiUser;
let highAiTokens;
let midAiTokens;
let seededJob;
let seededProject;

beforeAll(async () => {
  adminActor = await createUserWithRole("t1-r3-admin", "ADMIN", { tracker });
  superAdminActor = await createUserWithRole("t1-r3-super", "SUPERADMIN", {
    tracker,
  });

  const db = await getDb();
  const maxAgg = await db.user.aggregate({
    _max: { aiTokenUsage: true },
  });
  const baseMaxTokens = maxAgg._max.aiTokenUsage ?? 0;
  highAiTokens = baseMaxTokens + 20_000;
  midAiTokens = baseMaxTokens + 10_000;

  highAiUser = await createUserWithRole("t1-r3-high", "USER", {
    name: "QA Top AI User",
    aiUsageCount: 14,
    aiTokenUsage: highAiTokens,
    tracker,
  });
  midAiUser = await createUserWithRole("t1-r3-mid", "USER", {
    name: "QA Mid AI User",
    aiUsageCount: 8,
    aiTokenUsage: midAiTokens,
    tracker,
  });

  const seeded = await seedProjectAndJob(midAiUser.userId, "t1-r3-job", {
    status: "SUCCESS",
    computeTimeMs: 1234,
    type: "ANALYSIS",
    tracker,
  });
  seededProject = seeded.project;
  seededJob = seeded.job;
});

afterAll(async () => {
  await cleanupAdminFixtures(tracker);
  await disconnectDb();
});

test("T1-R3-01 GET /api/analytics/dashboard returns system overview KPIs for ADMIN", async () => {
  const res = await api()
    .get("/analytics/dashboard")
    .set(authHeader(adminActor.accessToken));

  expect(res.status).toBe(200);
  expect(res.body.success).toBe(true);

  const { overview } = res.body.data;
  expect(overview).toBeDefined();
  expect(typeof overview.totalUsers).toBe("number");
  expect(overview.totalUsers).toBeGreaterThanOrEqual(4);
  expect(typeof overview.totalProjects).toBe("number");
  expect(overview.totalProjects).toBeGreaterThanOrEqual(1);
  expect(typeof overview.totalJobs).toBe("number");
  expect(overview.totalJobs).toBeGreaterThanOrEqual(1);
  expect(typeof overview.totalAiUsage).toBe("number");
  expect(overview.totalAiUsage).toBeGreaterThanOrEqual(22);
  expect(typeof overview.totalAiTokens).toBe("number");
  expect(overview.totalAiTokens).toBeGreaterThanOrEqual(
    highAiTokens + midAiTokens,
  );
  expect(typeof overview.totalComputeTimeMs).toBe("number");
  expect(overview.totalComputeTimeMs).toBeGreaterThanOrEqual(1234);
  expect(Array.isArray(overview.jobsByStatus)).toBe(true);
});

test("T1-R3-02 GET /api/analytics/dashboard returns topUsers ordered by aiTokenUsage descending", async () => {
  const res = await api()
    .get("/analytics/dashboard")
    .set(authHeader(adminActor.accessToken));

  expect(res.status).toBe(200);
  const { topUsers } = res.body.data;
  expect(Array.isArray(topUsers)).toBe(true);
  expect(topUsers.length).toBeGreaterThanOrEqual(2);

  for (let i = 1; i < topUsers.length; i++) {
    expect(topUsers[i - 1].aiTokenUsage).toBeGreaterThanOrEqual(
      topUsers[i].aiTokenUsage,
    );
  }

  const highIdx = topUsers.findIndex((u) => u.id === highAiUser.userId);
  const midIdx = topUsers.findIndex((u) => u.id === midAiUser.userId);
  expect(highIdx).toBeGreaterThanOrEqual(0);
  expect(midIdx).toBeGreaterThanOrEqual(0);
  expect(highIdx).toBeLessThan(midIdx);
  expect(topUsers[highIdx]).toEqual(
    expect.objectContaining({
      id: highAiUser.userId,
      email: highAiUser.email,
      name: highAiUser.name,
      aiUsageCount: 14,
      aiTokenUsage: highAiTokens,
    }),
  );
});

test("T1-R3-03 GET /api/analytics/dashboard returns recentJobs with createdAt, user, project, status, and computeTimeMs", async () => {
  const res = await api()
    .get("/analytics/dashboard")
    .set(authHeader(adminActor.accessToken));

  expect(res.status).toBe(200);
  const { recentJobs } = res.body.data;
  expect(Array.isArray(recentJobs)).toBe(true);

  const match = recentJobs.find((j) => j.id === seededJob.id);
  expect(match).toBeDefined();
  expect(match.type).toBe("ANALYSIS");
  expect(match.status).toBe("SUCCESS");
  expect(match.computeTimeMs).toBe(1234);
  expect(match.createdAt).toBeTruthy();
  expect(Number.isNaN(Date.parse(match.createdAt))).toBe(false);
  expect(match.user).toEqual(
    expect.objectContaining({
      email: midAiUser.email,
      name: midAiUser.name,
    }),
  );
  expect(match.project).toEqual(
    expect.objectContaining({
      name: seededProject.name,
    }),
  );
});

test("T1-R3-04 GET /api/analytics/dashboard includes live DB and Redis health status", async () => {
  const res = await api()
    .get("/analytics/dashboard")
    .set(authHeader(adminActor.accessToken));

  expect(res.status).toBe(200);
  const { health } = res.body.data;
  expect(health).toBeDefined();
  expect(health.db).toBeDefined();
  expect(health.db.connected).toBe(true);
  expect(typeof health.db.latencyMs).toBe("number");
  expect(health.db.latencyMs).toBeGreaterThanOrEqual(0);

  expect(health.redis).toBeDefined();
  expect(typeof health.redis.connected).toBe("boolean");
  expect(typeof health.redis.workerEnabled).toBe("boolean");
  expect(typeof health.redis.activeWorkers).toBe("number");
  expect(typeof health.redis.runnerStatus).toBe("string");
});

test("T1-R3-05 SUPERADMIN and ADMIN receive identical dashboard contract", async () => {
  const [adminRes, superRes] = await Promise.all([
    api().get("/analytics/dashboard").set(authHeader(adminActor.accessToken)),
    api()
      .get("/analytics/dashboard")
      .set(authHeader(superAdminActor.accessToken)),
  ]);

  expect(adminRes.status).toBe(200);
  expect(superRes.status).toBe(200);
  expect(Object.keys(superRes.body.data).sort()).toEqual(
    Object.keys(adminRes.body.data).sort(),
  );
  expect(superRes.body.data.overview.totalUsers).toBe(
    adminRes.body.data.overview.totalUsers,
  );
});
