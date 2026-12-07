import { afterAll, beforeAll, expect, test } from "@jest/globals";
import { api, authHeader, loginUser } from "../../helpers/api.mjs";
import { disconnectDb } from "../../helpers/db.mjs";
import {
  cleanupAdminFixtures,
  createFixtureTracker,
  createUserWithRole,
} from "../helpers/admin-fixtures.mjs";

const tracker = createFixtureTracker();
let standardUser;
let operatorUser;
let adminUser;
let targetUser;

beforeAll(async () => {
  standardUser = await createUserWithRole("t2-r1-user", "USER", { tracker });
  operatorUser = await createUserWithRole("t2-r1-oper", "OPERATOR", {
    tracker,
  });
  adminUser = await createUserWithRole("t2-r1-admin", "ADMIN", { tracker });
  targetUser = await createUserWithRole("t2-r1-target", "USER", { tracker });
});

afterAll(async () => {
  await cleanupAdminFixtures(tracker);
  await disconnectDb();
});

test("T2-R1-01 Unauthenticated requests to all admin, analytics, and mutating quota endpoints return 401", async () => {
  const requests = [
    api().get("/analytics/dashboard"),
    api().get("/admin/users"),
    api()
      .patch(`/admin/users/${targetUser.userId}/suspend`)
      .send({ suspended: true }),
    api().post(`/admin/users/${targetUser.userId}/unlock`),
    api()
      .patch(`/admin/users/${targetUser.userId}/role`)
      .send({ systemRole: "ADMIN" }),
    api().get("/admin/ai-usage"),
    api().post(`/admin/users/${targetUser.userId}/reset-ai-quota`),
    api()
      .patch("/settings/ai-quotas/limit")
      .send({ channelId: "UNIT_TEST", quotaLimit: 200_000 }),
    api().post("/settings/ai-quotas/reset").send({ channelId: "UNIT_TEST" }),
  ];

  const responses = await Promise.all(requests);
  for (const res of responses) {
    expect(res.status).toBe(401);
  }
});

test("T2-R1-02 Standard USER receives 403 on all /api/analytics/* and /api/admin/* endpoints", async () => {
  const token = standardUser.accessToken;
  const requests = [
    api().get("/analytics/dashboard").set(authHeader(token)),
    api().get("/admin/users").set(authHeader(token)),
    api()
      .patch(`/admin/users/${targetUser.userId}/suspend`)
      .set(authHeader(token))
      .send({ suspended: true }),
    api()
      .post(`/admin/users/${targetUser.userId}/unlock`)
      .set(authHeader(token)),
    api()
      .patch(`/admin/users/${targetUser.userId}/role`)
      .set(authHeader(token))
      .send({ systemRole: "ADMIN" }),
    api().get("/admin/ai-usage").set(authHeader(token)),
    api()
      .post(`/admin/users/${targetUser.userId}/reset-ai-quota`)
      .set(authHeader(token)),
  ];

  const responses = await Promise.all(requests);
  for (const res of responses) {
    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
  }
});

test("T2-R1-03 OPERATOR role receives 403 across all admin, analytics, and mutating quota endpoints", async () => {
  const token = operatorUser.accessToken;
  const requests = [
    api().get("/analytics/dashboard").set(authHeader(token)),
    api().get("/admin/users").set(authHeader(token)),
    api()
      .patch(`/admin/users/${targetUser.userId}/suspend`)
      .set(authHeader(token))
      .send({ suspended: true }),
    api()
      .post(`/admin/users/${targetUser.userId}/unlock`)
      .set(authHeader(token)),
    api()
      .patch(`/admin/users/${targetUser.userId}/role`)
      .set(authHeader(token))
      .send({ systemRole: "ADMIN" }),
    api().get("/admin/ai-usage").set(authHeader(token)),
    api()
      .post(`/admin/users/${targetUser.userId}/reset-ai-quota`)
      .set(authHeader(token)),
    api()
      .patch("/settings/ai-quotas/limit")
      .set(authHeader(token))
      .send({ channelId: "UNIT_TEST", quotaLimit: 200_000 }),
    api()
      .post("/settings/ai-quotas/reset")
      .set(authHeader(token))
      .send({ channelId: "UNIT_TEST" }),
  ];

  const responses = await Promise.all(requests);
  for (const res of responses) {
    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
  }
});

test("T2-R1-04 ADMIN attempting PATCH /api/admin/users/:id/role receives 403 (SUPERADMIN only)", async () => {
  const res = await api()
    .patch(`/admin/users/${targetUser.userId}/role`)
    .set(authHeader(adminUser.accessToken))
    .send({ systemRole: "ADMIN" });

  expect(res.status).toBe(403);
  expect(res.body.success).toBe(false);
});

test("T2-R1-05 ADMIN_EMAILS-only user (systemRole = USER) cannot change systemRole (403)", async () => {
  const { hasAdminAccess, canChangeSystemRole } = await import(
    "../../../shared/systemRoles.js"
  );

  const envEmail = "legacy-admin@covai.test";
  expect(
    hasAdminAccess({ systemRole: "USER", email: envEmail }, [envEmail]),
  ).toBe(true);
  expect(canChangeSystemRole("USER")).toBe(false);

  if (process.env.E2E_ENV_ADMIN_EMAIL && process.env.E2E_ENV_ADMIN_PASSWORD) {
    const loginRes = await loginUser({
      email: process.env.E2E_ENV_ADMIN_EMAIL,
      password: process.env.E2E_ENV_ADMIN_PASSWORD,
    });
    expect(loginRes.status).toBe(200);

    const roleRes = await api()
      .patch(`/admin/users/${targetUser.userId}/role`)
      .set(authHeader(loginRes.accessToken))
      .send({ systemRole: "ADMIN" });

    expect(roleRes.status).toBe(403);
    expect(roleRes.body.success).toBe(false);
  }
});
