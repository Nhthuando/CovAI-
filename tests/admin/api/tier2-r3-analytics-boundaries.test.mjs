import { afterAll, beforeAll, expect, test } from "@jest/globals";
import { api, authHeader } from "../../helpers/api.mjs";
import { disconnectDb } from "../../helpers/db.mjs";
import {
  cleanupAdminFixtures,
  createFixtureTracker,
  createUserWithRole,
  seedProjectAndJob,
} from "../helpers/admin-fixtures.mjs";

const tracker = createFixtureTracker();
let adminActor;
let standardUser;
let operatorUser;

beforeAll(async () => {
  adminActor = await createUserWithRole("t2-r3-admin", "ADMIN", { tracker });
  standardUser = await createUserWithRole("t2-r3-user", "USER", { tracker });
  operatorUser = await createUserWithRole("t2-r3-oper", "OPERATOR", {
    tracker,
  });
});

afterAll(async () => {
  await cleanupAdminFixtures(tracker);
  await disconnectDb();
});

test("T2-R3-01 GET /api/analytics/dashboard rejects USER and OPERATOR with 403 and leaks zero KPIs", async () => {
  for (const actor of [standardUser, operatorUser]) {
    const res = await api()
      .get("/analytics/dashboard")
      .set(authHeader(actor.accessToken));

    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
    expect(res.body.data).toBeUndefined();
    expect(res.body.overview).toBeUndefined();
  }
});

test("T2-R3-02 /api/analytics/dashboard rejects POST, PATCH, and DELETE methods", async () => {
  const [postRes, patchRes, deleteRes] = await Promise.all([
    api()
      .post("/analytics/dashboard")
      .set(authHeader(adminActor.accessToken))
      .send({}),
    api()
      .patch("/analytics/dashboard")
      .set(authHeader(adminActor.accessToken))
      .send({}),
    api()
      .delete("/analytics/dashboard")
      .set(authHeader(adminActor.accessToken)),
  ]);

  for (const res of [postRes, patchRes, deleteRes]) {
    expect([404, 405]).toContain(res.status);
  }
});

test("T2-R3-03 topUsers respects upper cap (<= 5) even when more than 6 users have aiTokenUsage > 0", async () => {
  for (let i = 1; i <= 7; i++) {
    await createUserWithRole(`t2-r3-top-${i}`, "USER", {
      aiTokenUsage: 50_000_000 + i * 1000,
      aiUsageCount: i,
      tracker,
    });
  }

  const res = await api()
    .get("/analytics/dashboard")
    .set(authHeader(adminActor.accessToken));

  expect(res.status).toBe(200);
  expect(res.body.data.topUsers.length).toBeLessThanOrEqual(5);
  expect(res.body.data.topUsers.length).toBe(5);
});

test("T2-R3-04 recentJobs respects cap (<= 10) and handles jobs with null computeTimeMs and finishedAt cleanly", async () => {
  for (let i = 0; i < 12; i++) {
    await seedProjectAndJob(standardUser.userId, `t2-r3-q-${i}`, {
      status: i % 2 === 0 ? "QUEUED" : "FAILED",
      computeTimeMs: null,
      finishedAt: null,
      tracker,
    });
  }

  const res = await api()
    .get("/analytics/dashboard")
    .set(authHeader(adminActor.accessToken));

  expect(res.status).toBe(200);
  const { recentJobs } = res.body.data;
  expect(Array.isArray(recentJobs)).toBe(true);
  expect(recentJobs.length).toBeLessThanOrEqual(10);
  expect(recentJobs.length).toBeGreaterThanOrEqual(1);

  const nullJob = recentJobs.find((j) => j.computeTimeMs === null);
  expect(nullJob).toBeDefined();
  expect(nullJob.finishedAt).toBeNull();
  expect(["QUEUED", "FAILED", "RUNNING", "PAUSED", "CANCELED"]).toContain(
    nullJob.status,
  );
});

test("T2-R3-05 Non-admin user receives 403 on /api/analytics/dashboard even with ?token=<userJwt>", async () => {
  const res = await api().get(
    `/analytics/dashboard?token=${encodeURIComponent(standardUser.accessToken)}`,
  );
  expect(res.status).toBe(403);
  expect(res.body.success).toBe(false);
});
