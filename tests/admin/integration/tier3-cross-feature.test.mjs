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
let originalLimits;

beforeAll(async () => {
  adminActor = await createUserWithRole("t3-admin", "ADMIN", { tracker });
  superAdminActor = await createUserWithRole("t3-super", "SUPERADMIN", {
    tracker,
  });
  originalLimits = await captureChannelLimits(adminActor.accessToken);
});

afterAll(async () => {
  await restoreChannelLimits(adminActor?.accessToken, originalLimits);
  await cleanupAdminFixtures(tracker);
  await disconnectDb();
});

test("T3-01 Suspend active user -> active JWT & refresh immediately fail 403 -> unsuspend -> old refresh stays dead & fresh login succeeds", async () => {
  const target = await createUserWithRole("t3-01-susp", "USER", { tracker });
  const db = await getDb();

  const initialMe = await api()
    .get("/users/me")
    .set(authHeader(target.accessToken));
  expect(initialMe.status).toBe(200);

  const suspendRes = await api()
    .patch(`/admin/users/${target.userId}/suspend`)
    .set(authHeader(adminActor.accessToken))
    .send({ suspended: true });
  expect(suspendRes.status).toBe(200);

  const activeJwtMe = await api()
    .get("/users/me")
    .set(authHeader(target.accessToken));
  expect(activeJwtMe.status).toBe(403);
  expect(activeJwtMe.body.code).toBe("ACCOUNT_SUSPENDED");

  const suspendedRefresh = await api(uniqueIp())
    .post("/refresh")
    .set("Cookie", target.refreshCookie);
  expect(suspendedRefresh.status).toBe(403);
  expect(suspendedRefresh.body.code).toBe("ACCOUNT_SUSPENDED");
  expect(setCookie(suspendedRefresh, "refreshToken")).toBeTruthy();

  const suspendedLogin = await loginUser({
    email: target.email,
    password: target.password,
  });
  expect(suspendedLogin.status).toBe(403);
  expect(suspendedLogin.body.code).toBe("ACCOUNT_SUSPENDED");

  const unsuspendRes = await api()
    .patch(`/admin/users/${target.userId}/suspend`)
    .set(authHeader(adminActor.accessToken))
    .send({ suspended: false });
  expect(unsuspendRes.status).toBe(200);

  const oldRefreshAfterUnsuspend = await api(uniqueIp())
    .post("/refresh")
    .set("Cookie", target.refreshCookie);
  expect(oldRefreshAfterUnsuspend.status).toBe(403);

  const freshLogin = await loginUser({
    email: target.email,
    password: target.password,
  });
  expect(freshLogin.status).toBe(200);
  expect(freshLogin.accessToken).toBeTruthy();

  const freshMe = await api()
    .get("/users/me")
    .set(authHeader(freshLogin.accessToken));
  expect(freshMe.status).toBe(200);

  await assertAuditLogRecorded(db, {
    actorId: adminActor.userId,
    action: "USER_SUSPEND",
    targetModel: "User",
    targetId: target.userId,
  });
  await assertAuditLogRecorded(db, {
    actorId: adminActor.userId,
    action: "USER_UNSUSPEND",
    targetModel: "User",
    targetId: target.userId,
  });
});

test("T3-02 SUPERADMIN promotes USER -> ADMIN -> verify elevated privileges & SUPERADMIN boundary -> demotes back to USER", async () => {
  const target = await createUserWithRole("t3-02-promo", "USER", { tracker });
  const bystander = await createUserWithRole("t3-02-other", "USER", {
    tracker,
  });
  const db = await getDb();
  const beforeLimits = await captureChannelLimits(superAdminActor.accessToken);

  try {
    const preDash = await api()
      .get("/analytics/dashboard")
      .set(authHeader(target.accessToken));
    expect(preDash.status).toBe(403);

    const preUsers = await api()
      .get("/admin/users")
      .set(authHeader(target.accessToken));
    expect(preUsers.status).toBe(403);

    const preQuota = await api()
      .patch("/settings/ai-quotas/limit")
      .set(authHeader(target.accessToken))
      .send({ channelId: "UNIT_TEST", quotaLimit: 300_000 });
    expect(preQuota.status).toBe(403);

    const promoteRes = await api()
      .patch(`/admin/users/${target.userId}/role`)
      .set(authHeader(superAdminActor.accessToken))
      .send({ systemRole: "ADMIN" });
    expect(promoteRes.status).toBe(200);
    expect(promoteRes.body.data.user.systemRole).toBe("ADMIN");

    const meRes = await api()
      .get("/users/me")
      .set(authHeader(target.accessToken));
    expect(meRes.status).toBe(200);
    const me = meRes.body.data ?? meRes.body;
    expect(me.isAdmin).toBe(true);
    expect(me.isSuperAdmin).toBe(false);

    const adminDash = await api()
      .get("/analytics/dashboard")
      .set(authHeader(target.accessToken));
    expect(adminDash.status).toBe(200);

    const adminUsers = await api()
      .get("/admin/users")
      .set(authHeader(target.accessToken));
    expect(adminUsers.status).toBe(200);

    const adminQuota = await api()
      .patch("/settings/ai-quotas/limit")
      .set(authHeader(target.accessToken))
      .send({ channelId: "UNIT_TEST", quotaLimit: 310_000 });
    expect(adminQuota.status).toBe(200);

    const adminRoleBoundary = await api()
      .patch(`/admin/users/${bystander.userId}/role`)
      .set(authHeader(target.accessToken))
      .send({ systemRole: "ADMIN" });
    expect(adminRoleBoundary.status).toBe(403);

    const demoteRes = await api()
      .patch(`/admin/users/${target.userId}/role`)
      .set(authHeader(superAdminActor.accessToken))
      .send({ systemRole: "USER" });
    expect(demoteRes.status).toBe(200);

    const postDash = await api()
      .get("/analytics/dashboard")
      .set(authHeader(target.accessToken));
    expect(postDash.status).toBe(403);

    const postUsers = await api()
      .get("/admin/users")
      .set(authHeader(target.accessToken));
    expect(postUsers.status).toBe(403);

    const roleAudits = await db.adminAuditLog.findMany({
      where: {
        actorId: superAdminActor.userId,
        targetId: target.userId,
        action: "USER_ROLE_CHANGE",
      },
      orderBy: { createdAt: "asc" },
    });
    expect(roleAudits.length).toBeGreaterThanOrEqual(2);
    expect(roleAudits[0].afterSnapshot.systemRole).toBe("ADMIN");
    expect(roleAudits[roleAudits.length - 1].afterSnapshot.systemRole).toBe(
      "USER",
    );
  } finally {
    await restoreChannelLimits(superAdminActor.accessToken, beforeLimits);
  }
});

test("T3-03 Failed-login lockout (5 wrong passwords -> 423) -> status=LOCKED -> Admin unlocks -> login succeeds", async () => {
  const target = await createUserWithRole("t3-03-lock", "USER", { tracker });
  const db = await getDb();

  for (let i = 0; i < 4; i++) {
    const attempt = await loginUser({
      email: target.email,
      password: "WrongPassword123!",
    });
    expect(attempt.status).toBe(401);
  }

  const fifthAttempt = await loginUser({
    email: target.email,
    password: "WrongPassword123!",
  });
  expect(fifthAttempt.status).toBe(423);

  const blockedCorrect = await loginUser({
    email: target.email,
    password: target.password,
  });
  expect(blockedCorrect.status).toBe(423);

  const lockedListRes = await api()
    .get(`/admin/users?status=LOCKED&search=${encodeURIComponent(target.email)}`)
    .set(authHeader(adminActor.accessToken));
  expect(lockedListRes.status).toBe(200);
  expect(lockedListRes.body.data.users).toHaveLength(1);
  expect(lockedListRes.body.data.users[0].isLocked).toBe(true);
  expect(lockedListRes.body.data.users[0].failedLoginAttempts).toBe(5);

  const unlockRes = await api()
    .post(`/admin/users/${target.userId}/unlock`)
    .set(authHeader(adminActor.accessToken));
  expect(unlockRes.status).toBe(200);
  expect(unlockRes.body.data.user.failedLoginAttempts).toBe(0);
  expect(unlockRes.body.data.user.lockedUntil).toBeNull();

  const postLockedList = await api()
    .get(`/admin/users?status=LOCKED&search=${encodeURIComponent(target.email)}`)
    .set(authHeader(adminActor.accessToken));
  expect(postLockedList.body.data.users).toHaveLength(0);

  const postActiveList = await api()
    .get(`/admin/users?status=ACTIVE&search=${encodeURIComponent(target.email)}`)
    .set(authHeader(adminActor.accessToken));
  expect(postActiveList.body.data.users).toHaveLength(1);

  const recoveredLogin = await loginUser({
    email: target.email,
    password: target.password,
  });
  expect(recoveredLogin.status).toBe(200);

  await assertAuditLogRecorded(db, {
    actorId: adminActor.userId,
    action: "USER_UNLOCK",
    targetModel: "User",
    targetId: target.userId,
  });
});

test("T3-04 Dual state (Suspended + Locked) -> unlock does NOT bypass suspension -> unsuspend restores login", async () => {
  const target = await createUserWithRole("t3-04-dual", "USER", { tracker });

  for (let i = 0; i < 5; i++) {
    await loginUser({
      email: target.email,
      password: "WrongPassword123!",
    });
  }

  const suspendRes = await api()
    .patch(`/admin/users/${target.userId}/suspend`)
    .set(authHeader(adminActor.accessToken))
    .send({ suspended: true });
  expect(suspendRes.status).toBe(200);

  const suspendedList = await api()
    .get(
      `/admin/users?status=SUSPENDED&search=${encodeURIComponent(target.email)}`,
    )
    .set(authHeader(adminActor.accessToken));
  expect(suspendedList.body.data.users).toHaveLength(1);

  const lockedList = await api()
    .get(`/admin/users?status=LOCKED&search=${encodeURIComponent(target.email)}`)
    .set(authHeader(adminActor.accessToken));
  expect(lockedList.body.data.users).toHaveLength(0);

  const unlockRes = await api()
    .post(`/admin/users/${target.userId}/unlock`)
    .set(authHeader(adminActor.accessToken));
  expect(unlockRes.status).toBe(200);
  expect(unlockRes.body.data.user.failedLoginAttempts).toBe(0);
  expect(unlockRes.body.data.user.isSuspended).toBe(true);

  const loginWhileSuspended = await loginUser({
    email: target.email,
    password: target.password,
  });
  expect(loginWhileSuspended.status).toBe(403);
  expect(loginWhileSuspended.body.code).toBe("ACCOUNT_SUSPENDED");

  const unsuspendRes = await api()
    .patch(`/admin/users/${target.userId}/suspend`)
    .set(authHeader(adminActor.accessToken))
    .send({ suspended: false });
  expect(unsuspendRes.status).toBe(200);

  const loginAfterUnsuspend = await loginUser({
    email: target.email,
    password: target.password,
  });
  expect(loginAfterUnsuspend.status).toBe(200);
});

test("T3-06 Per-user aiUsageCount reset updates /api/admin/ai-usage, /api/analytics/dashboard, and AdminAuditLog", async () => {
  const today = getTodayInQuotaTimezone();
  const target = await createUserWithRole("t3-06-usage", "USER", {
    aiUsageCount: 18,
    aiUsageDate: today,
    aiTokenUsage: 2500,
    tracker,
  });
  const db = await getDb();

  const beforeDash = await api()
    .get("/analytics/dashboard")
    .set(authHeader(adminActor.accessToken));
  expect(beforeDash.status).toBe(200);
  const baselineTotalAiUsage = beforeDash.body.data.overview.totalAiUsage;

  const resetRes = await api()
    .post(`/admin/users/${target.userId}/reset-ai-quota`)
    .set(authHeader(adminActor.accessToken));
  expect(resetRes.status).toBe(200);
  expect(resetRes.body.data.user.aiUsageCount).toBe(0);

  const usageList = await api()
    .get(`/admin/ai-usage?search=${encodeURIComponent(target.email)}`)
    .set(authHeader(adminActor.accessToken));
  expect(usageList.status).toBe(200);
  const row = usageList.body.data.users.find((u) => u.id === target.userId);
  expect(row).toBeDefined();
  expect(row.aiUsageCount).toBe(0);
  expect(row.effectiveUsedToday).toBe(0);

  const afterDash = await api()
    .get("/analytics/dashboard")
    .set(authHeader(adminActor.accessToken));
  expect(afterDash.status).toBe(200);
  expect(afterDash.body.data.overview.totalAiUsage).toBeLessThanOrEqual(
    baselineTotalAiUsage - 18,
  );

  await assertAuditLogRecorded(db, {
    actorId: adminActor.userId,
    action: "USER_AI_QUOTA_RESET",
    targetModel: "User",
    targetId: target.userId,
    verifyDiffKeys: ["aiUsageCount"],
  });
});
