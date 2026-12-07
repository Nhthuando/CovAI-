import { afterAll, beforeAll, expect, test } from "@jest/globals";
import { api, authHeader, loginUser, setCookie } from "../../helpers/api.mjs";
import { disconnectDb, getDb } from "../../helpers/db.mjs";
import { uniqueIp } from "../../helpers/net.mjs";
import {
  captureChannelLimits,
  cleanupAdminFixtures,
  createFixtureTracker,
  createUserWithRole,
  getTodayInQuotaTimezone,
  restoreChannelLimits,
} from "../helpers/admin-fixtures.mjs";
import { assertAuditLogRecorded } from "../helpers/audit-assertions.mjs";

const tracker = createFixtureTracker();
let adminActor;
let superAdminActor;

beforeAll(async () => {
  adminActor = await createUserWithRole("t1-r2-admin", "ADMIN", { tracker });
  superAdminActor = await createUserWithRole("t1-r2-super", "SUPERADMIN", {
    tracker,
  });
});

afterAll(async () => {
  await cleanupAdminFixtures(tracker);
  await disconnectDb();
});

test("T1-R2-01 Suspended user is blocked on POST /api/auth/login", async () => {
  const suspendedUser = await createUserWithRole("t1-r2-login", "USER", {
    isSuspended: true,
    tracker,
  });

  const res = await loginUser({
    email: suspendedUser.email,
    password: suspendedUser.password,
  });

  expect(res.status).toBe(403);
  expect(res.body.success).toBe(false);
  expect(res.body.code).toBe("ACCOUNT_SUSPENDED");
  expect(res.body.message).toBe(
    "Your account has been suspended. Please contact an administrator.",
  );
  expect(res.accessToken).toBeUndefined();
  expect(res.refreshCookie).toBeUndefined();
});

test("T1-R2-02 Suspended user is blocked on POST /api/refresh and refresh cookie is cleared", async () => {
  const target = await createUserWithRole("t1-r2-refresh", "USER", { tracker });
  expect(target.refreshCookie).toBeTruthy();

  const db = await getDb();
  await db.user.update({
    where: { id: target.userId },
    data: { isSuspended: true },
  });

  const refreshRes = await api(uniqueIp())
    .post("/refresh")
    .set("Cookie", target.refreshCookie);

  expect(refreshRes.status).toBe(403);
  expect(refreshRes.body.success).toBe(false);
  expect(refreshRes.body.code).toBe("ACCOUNT_SUSPENDED");

  const clearedCookie = setCookie(refreshRes, "refreshToken");
  expect(clearedCookie).toBeTruthy();
  expect(
    clearedCookie.includes("refreshToken=;") ||
      /max-age=0|expires=Thu, 01 Jan 1970/i.test(clearedCookie),
  ).toBe(true);
});

test("T1-R2-03 Suspended user is blocked on authMiddleware-protected endpoints", async () => {
  const target = await createUserWithRole("t1-r2-me", "USER", { tracker });
  expect(target.accessToken).toBeTruthy();

  const db = await getDb();
  await db.user.update({
    where: { id: target.userId },
    data: { isSuspended: true },
  });

  const meRes = await api()
    .get("/users/me")
    .set(authHeader(target.accessToken));
  expect(meRes.status).toBe(403);
  expect(meRes.body.success).toBe(false);
  expect(meRes.body.code).toBe("ACCOUNT_SUSPENDED");

  const projectsRes = await api()
    .get("/projects")
    .set(authHeader(target.accessToken));
  expect(projectsRes.status).toBe(403);
  expect(projectsRes.body.success).toBe(false);
  expect(projectsRes.body.code).toBe("ACCOUNT_SUSPENDED");
});

test("T1-R2-04 Suspend and unsuspend persist AdminAuditLog with snapshots, diff, IP, and User-Agent", async () => {
  const target = await createUserWithRole("t1-r2-audit-susp", "USER", {
    tracker,
  });
  const db = await getDb();
  const ua = "CovAI-E2E-Agent/1.0";
  const clientIp = uniqueIp();

  const suspendRes = await api(clientIp)
    .patch(`/admin/users/${target.userId}/suspend`)
    .set(authHeader(adminActor.accessToken))
    .set("User-Agent", ua)
    .send({ suspended: true });
  expect(suspendRes.status).toBe(200);

  const suspendLog = await assertAuditLogRecorded(db, {
    actorId: adminActor.userId,
    action: "USER_SUSPEND",
    targetModel: "User",
    targetId: target.userId,
    expectedUserAgent: ua,
    verifyDiffKeys: ["isSuspended"],
  });
  expect(suspendLog.beforeSnapshot.isSuspended).toBe(false);
  expect(suspendLog.afterSnapshot.isSuspended).toBe(true);

  const unsuspendRes = await api(clientIp)
    .patch(`/admin/users/${target.userId}/suspend`)
    .set(authHeader(adminActor.accessToken))
    .set("User-Agent", ua)
    .send({ suspended: false });
  expect(unsuspendRes.status).toBe(200);

  const unsuspendLog = await assertAuditLogRecorded(db, {
    actorId: adminActor.userId,
    action: "USER_UNSUSPEND",
    targetModel: "User",
    targetId: target.userId,
    expectedUserAgent: ua,
    verifyDiffKeys: ["isSuspended"],
  });
  expect(unsuspendLog.beforeSnapshot.isSuspended).toBe(true);
  expect(unsuspendLog.afterSnapshot.isSuspended).toBe(false);
});

test("T1-R2-05 Unlock, role change, and AI quota mutations all persist AdminAuditLog entries", async () => {
  const target = await createUserWithRole("t1-r2-audit-all", "USER", {
    failedLoginAttempts: 5,
    lockedUntil: new Date(Date.now() + 900_000),
    aiUsageCount: 9,
    aiUsageDate: getTodayInQuotaTimezone(),
    tracker,
  });
  const db = await getDb();
  const originalLimits = await captureChannelLimits(superAdminActor.accessToken);

  try {
    const unlockRes = await api()
      .post(`/admin/users/${target.userId}/unlock`)
      .set(authHeader(superAdminActor.accessToken));
    expect(unlockRes.status).toBe(200);
    await assertAuditLogRecorded(db, {
      actorId: superAdminActor.userId,
      action: "USER_UNLOCK",
      targetModel: "User",
      targetId: target.userId,
    });

    const roleRes = await api()
      .patch(`/admin/users/${target.userId}/role`)
      .set(authHeader(superAdminActor.accessToken))
      .send({ systemRole: "ADMIN" });
    expect(roleRes.status).toBe(200);
    await assertAuditLogRecorded(db, {
      actorId: superAdminActor.userId,
      action: "USER_ROLE_CHANGE",
      targetModel: "User",
      targetId: target.userId,
      verifyDiffKeys: ["systemRole"],
    });

    const limitRes = await api()
      .patch("/settings/ai-quotas/limit")
      .set(authHeader(superAdminActor.accessToken))
      .send({ channelId: "UNIT_TEST", quotaLimit: 420_000 });
    expect(limitRes.status).toBe(200);
    await assertAuditLogRecorded(db, {
      actorId: superAdminActor.userId,
      action: "AI_QUOTA_LIMIT_UPDATE",
      targetId: "UNIT_TEST",
    });

    const resetChannelRes = await api()
      .post("/settings/ai-quotas/reset")
      .set(authHeader(superAdminActor.accessToken))
      .send({ channelId: "CHATBOX" });
    expect(resetChannelRes.status).toBe(200);
    await assertAuditLogRecorded(db, {
      actorId: superAdminActor.userId,
      action: "AI_QUOTA_RESET",
      targetId: "CHATBOX",
    });

    const resetUserRes = await api()
      .post(`/admin/users/${target.userId}/reset-ai-quota`)
      .set(authHeader(superAdminActor.accessToken));
    expect(resetUserRes.status).toBe(200);
    await assertAuditLogRecorded(db, {
      actorId: superAdminActor.userId,
      action: "USER_AI_QUOTA_RESET",
      targetModel: "User",
      targetId: target.userId,
      verifyDiffKeys: ["aiUsageCount"],
    });
  } finally {
    await restoreChannelLimits(superAdminActor.accessToken, originalLimits);
  }
});
