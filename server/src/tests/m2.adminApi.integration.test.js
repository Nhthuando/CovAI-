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
} from "@jest/globals";
import { createAuthTestDatabase } from "./helpers/authTestDatabase.js";
import adminRoute from "../routes/admin.route.js";
import aiQuotaSettingsRoute from "../routes/aiQuotaSettings.route.js";
import {
  getAiQuotasSnapshot,
  getTodayDateString,
  recordGeminiTokenUsage,
  resetAiQuotas,
} from "../services/geminiTokenTracker.service.js";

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

function createAdminTestApp() {
  const app = express();
  app.use(express.json());
  app.use("/api/admin", adminRoute);
  app.use("/api/settings/ai-quotas", aiQuotaSettingsRoute);
  return app;
}

describe("M2 Integration: Admin User Management & AI Quota Controls", () => {
  let testDb;
  let app;
  const originalAdminEmails = process.env.ADMIN_EMAILS;
  const originalAiDailyQuota = process.env.AI_DAILY_QUOTA;
  const originalDefaultTokenQuota = process.env.GEMINI_DEFAULT_TOKEN_QUOTA;

  beforeAll(async () => {
    process.env.JWT_SECRET = "m2-admin-integration-jwt-secret";
    process.env.GEMINI_DEFAULT_TOKEN_QUOTA = "1000000";
    testDb = await createAuthTestDatabase();
    app = createAdminTestApp();
  }, 60000);

  afterAll(async () => {
    resetAiQuotas(null, true);
    if (originalAdminEmails === undefined) delete process.env.ADMIN_EMAILS;
    else process.env.ADMIN_EMAILS = originalAdminEmails;
    if (originalAiDailyQuota === undefined) delete process.env.AI_DAILY_QUOTA;
    else process.env.AI_DAILY_QUOTA = originalAiDailyQuota;
    if (originalDefaultTokenQuota === undefined) {
      delete process.env.GEMINI_DEFAULT_TOKEN_QUOTA;
    } else {
      process.env.GEMINI_DEFAULT_TOKEN_QUOTA = originalDefaultTokenQuota;
    }
    if (testDb) await testDb.close();
  });

  beforeEach(async () => {
    delete process.env.ADMIN_EMAILS;
    delete process.env.AI_DAILY_QUOTA;
    resetAiQuotas(null, true);
    await testDb.resetAuthTables();
  });

  async function seedRoles() {
    const [superadmin, admin, operator, user, envAdmin] = await Promise.all([
      testDb.db.user.create({
        data: {
          email: "superadmin@covai.dev",
          name: "Root Superadmin",
          systemRole: "SUPERADMIN",
        },
      }),
      testDb.db.user.create({
        data: {
          email: "admin@covai.dev",
          name: "Platform Admin",
          systemRole: "ADMIN",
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
          email: "alice@covai.dev",
          name: "Alice Developer",
          systemRole: "USER",
          passwordHash: "secret-bcrypt-hash",
          refreshToken: "secret-refresh-token",
          githubAccessTokenEnc: "secret-gh-enc",
        },
      }),
      testDb.db.user.create({
        data: {
          email: "legacy.admin@covai.dev",
          name: "Legacy Env Admin",
          systemRole: "USER",
        },
      }),
    ]);

    return { superadmin, admin, operator, user, envAdmin };
  }

  describe("Authorization across /api/admin/*", () => {
    it("enforces 401/403 for unauthenticated, USER, OPERATOR, and suspended ADMIN callers", async () => {
      const { operator, user, admin } = await seedRoles();

      const unauth = await request(app).get("/api/admin/users");
      expect(unauth.status).toBe(401);

      for (const blocked of [user, operator]) {
        const token = signAccessToken(blocked);
        expect((await request(app).get("/api/admin/users").set("Authorization", `Bearer ${token}`)).status).toBe(403);
        expect((await request(app).patch(`/api/admin/users/${user.id}/suspend`).set("Authorization", `Bearer ${token}`).send({ suspended: true })).status).toBe(403);
        expect((await request(app).post(`/api/admin/users/${user.id}/unlock`).set("Authorization", `Bearer ${token}`)).status).toBe(403);
        expect((await request(app).patch(`/api/admin/users/${user.id}/role`).set("Authorization", `Bearer ${token}`).send({ systemRole: "ADMIN" })).status).toBe(403);
        expect((await request(app).get("/api/admin/ai-usage").set("Authorization", `Bearer ${token}`)).status).toBe(403);
        expect((await request(app).post(`/api/admin/users/${user.id}/reset-ai-quota`).set("Authorization", `Bearer ${token}`)).status).toBe(403);
      }

      await testDb.db.user.update({
        where: { id: admin.id },
        data: { isSuspended: true },
      });

      const suspendedRes = await request(app)
        .get("/api/admin/users")
        .set("Authorization", `Bearer ${signAccessToken(admin)}`);
      expect(suspendedRes.status).toBe(403);
      expect(suspendedRes.body.code).toBe("ACCOUNT_SUSPENDED");
    });

    it("allows ADMIN_EMAILS fallback for admin endpoints except SUPERADMIN-only role change", async () => {
      const { user, envAdmin } = await seedRoles();
      process.env.ADMIN_EMAILS = "legacy.admin@covai.dev";

      const envToken = signAccessToken(envAdmin);
      const listRes = await request(app)
        .get("/api/admin/users")
        .set("Authorization", `Bearer ${envToken}`);
      expect(listRes.status).toBe(200);

      const roleRes = await request(app)
        .patch(`/api/admin/users/${user.id}/role`)
        .set("Authorization", `Bearer ${envToken}`)
        .send({ systemRole: "ADMIN" });
      expect(roleRes.status).toBe(403);
      expect(roleRes.body.code).toBe("SUPERADMIN_REQUIRED");
    });
  });

  describe("GET /api/admin/users", () => {
    it("supports search, status filters (ACTIVE/SUSPENDED/LOCKED), edge cases, summary counts, and strips secrets", async () => {
      const { admin, user } = await seedRoles();

      const lockedUser = await testDb.db.user.create({
        data: {
          email: "locked.bob@covai.dev",
          name: "Locked Bob",
          systemRole: "USER",
          failedLoginAttempts: 5,
          lockedUntil: new Date(Date.now() + 60 * 60 * 1000),
        },
      });
      const expiredLockUser = await testDb.db.user.create({
        data: {
          email: "expired.lock@covai.dev",
          name: "Expired Lock",
          systemRole: "USER",
          failedLoginAttempts: 3,
          lockedUntil: new Date(Date.now() - 60 * 1000),
        },
      });
      const suspendedAndLockedUser = await testDb.db.user.create({
        data: {
          email: "dual.state@covai.dev",
          name: "Dual State",
          systemRole: "USER",
          isSuspended: true,
          failedLoginAttempts: 5,
          lockedUntil: new Date(Date.now() + 60 * 60 * 1000),
        },
      });

      const token = signAccessToken(admin);

      const allRes = await request(app)
        .get("/api/admin/users?page=1&limit=20")
        .set("Authorization", `Bearer ${token}`);
      expect(allRes.status).toBe(200);
      expect(allRes.body.data.summary).toEqual({
        total: 8,
        active: 6,
        suspended: 1,
        locked: 1,
      });
      expect(
        allRes.body.data.summary.active +
          allRes.body.data.summary.suspended +
          allRes.body.data.summary.locked,
      ).toBe(allRes.body.data.summary.total);

      const aliceRow = allRes.body.data.users.find((u) => u.id === user.id);
      expect(aliceRow).toBeDefined();
      expect(aliceRow.passwordHash).toBeUndefined();
      expect(aliceRow.refreshToken).toBeUndefined();
      expect(aliceRow.githubAccessTokenEnc).toBeUndefined();
      expect(aliceRow.isLocked).toBe(false);

      const expRow = allRes.body.data.users.find(
        (u) => u.id === expiredLockUser.id,
      );
      expect(expRow.isLocked).toBe(false);

      const lockedRes = await request(app)
        .get("/api/admin/users?status=locked")
        .set("Authorization", `Bearer ${token}`);
      expect(lockedRes.status).toBe(200);
      expect(lockedRes.body.data.users.map((u) => u.id)).toEqual([
        lockedUser.id,
      ]);
      expect(lockedRes.body.data.users[0].isLocked).toBe(true);

      const suspendedRes = await request(app)
        .get("/api/admin/users?status=SUSPENDED")
        .set("Authorization", `Bearer ${token}`);
      expect(suspendedRes.status).toBe(200);
      expect(suspendedRes.body.data.users.map((u) => u.id)).toEqual([
        suspendedAndLockedUser.id,
      ]);
      expect(suspendedRes.body.data.users[0].isLocked).toBe(false);

      const activeSearchRes = await request(app)
        .get("/api/admin/users?search=Alice&status=ACTIVE")
        .set("Authorization", `Bearer ${token}`);
      expect(activeSearchRes.status).toBe(200);
      expect(activeSearchRes.body.data.users.map((u) => u.id)).toEqual([
        user.id,
      ]);
      expect(activeSearchRes.body.data.summary.total).toBe(8);

      const invalidStatus = await request(app)
        .get("/api/admin/users?status=BOGUS")
        .set("Authorization", `Bearer ${token}`);
      expect(invalidStatus.status).toBe(400);

      const invalidPage = await request(app)
        .get("/api/admin/users?page=0&limit=101")
        .set("Authorization", `Bearer ${token}`);
      expect(invalidPage.status).toBe(400);
    });
  });

  describe("Suspend, Unlock, and Role Change", () => {
    it("suspends and unsuspends a user, clears refreshToken, rejects self/invalid payloads, and logs AdminAuditLog", async () => {
      const { admin, user } = await seedRoles();
      const token = signAccessToken(admin);

      for (const badBody of [{}, { suspended: "yes" }, { suspended: 1 }]) {
        const badRes = await request(app)
          .patch(`/api/admin/users/${user.id}/suspend`)
          .set("Authorization", `Bearer ${token}`)
          .send(badBody);
        expect(badRes.status).toBe(400);
      }

      const selfRes = await request(app)
        .patch(`/api/admin/users/${admin.id}/suspend`)
        .set("Authorization", `Bearer ${token}`)
        .send({ suspended: true });
      expect(selfRes.status).toBe(400);

      const missingRes = await request(app)
        .patch("/api/admin/users/non-existent-id/suspend")
        .set("Authorization", `Bearer ${token}`)
        .send({ suspended: true });
      expect(missingRes.status).toBe(404);

      expect(await testDb.db.adminAuditLog.count()).toBe(0);

      const suspendRes = await request(app)
        .patch(`/api/admin/users/${user.id}/suspend`)
        .set("Authorization", `Bearer ${token}`)
        .set("X-Forwarded-For", "203.0.113.50")
        .set("User-Agent", "CovAI-M2-Test/1.0")
        .send({ suspended: true });
      expect(suspendRes.status).toBe(200);
      expect(suspendRes.body.data.user.isSuspended).toBe(true);

      const dbAfterSuspend = await testDb.db.user.findUnique({
        where: { id: user.id },
        select: { isSuspended: true, refreshToken: true },
      });
      expect(dbAfterSuspend).toEqual({ isSuspended: true, refreshToken: null });

      const unsuspendRes = await request(app)
        .patch(`/api/admin/users/${user.id}/suspend`)
        .set("Authorization", `Bearer ${token}`)
        .send({ suspended: false });
      expect(unsuspendRes.status).toBe(200);
      expect(unsuspendRes.body.data.user.isSuspended).toBe(false);

      const logs = await testDb.db.adminAuditLog.findMany({
        orderBy: { createdAt: "asc" },
      });
      expect(logs).toHaveLength(2);
      expect(logs[0]).toMatchObject({
        actorId: admin.id,
        action: "USER_SUSPEND",
        targetModel: "User",
        targetId: user.id,
        beforeSnapshot: { isSuspended: false },
        afterSnapshot: { isSuspended: true },
        diff: { isSuspended: { before: false, after: true } },
        ipAddress: "203.0.113.50",
        userAgent: "CovAI-M2-Test/1.0",
      });
      expect(logs[1].action).toBe("USER_UNSUSPEND");
    });

    it("unlocks a locked user and records USER_UNLOCK audit log", async () => {
      const { admin } = await seedRoles();
      const locked = await testDb.db.user.create({
        data: {
          email: "locked.target@covai.dev",
          name: "Locked Target",
          failedLoginAttempts: 6,
          lockedUntil: new Date(Date.now() + 30 * 60 * 1000),
        },
      });
      const token = signAccessToken(admin);

      const missingRes = await request(app)
        .post("/api/admin/users/missing-user/unlock")
        .set("Authorization", `Bearer ${token}`);
      expect(missingRes.status).toBe(404);

      const unlockRes = await request(app)
        .post(`/api/admin/users/${locked.id}/unlock`)
        .set("Authorization", `Bearer ${token}`)
        .set("X-Forwarded-For", "198.51.100.22");
      expect(unlockRes.status).toBe(200);
      expect(unlockRes.body.data.user).toMatchObject({
        failedLoginAttempts: 0,
        lockedUntil: null,
        isLocked: false,
      });

      const logs = await testDb.db.adminAuditLog.findMany({});
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({
        actorId: admin.id,
        action: "USER_UNLOCK",
        targetModel: "User",
        targetId: locked.id,
        ipAddress: "198.51.100.22",
      });
      expect(logs[0].beforeSnapshot.failedLoginAttempts).toBe(6);
      expect(logs[0].afterSnapshot).toEqual({
        failedLoginAttempts: 0,
        lockedUntil: null,
      });
    });

    it("restricts systemRole changes strictly to SUPERADMIN, rejects OPERATOR/self/invalid roles, and logs USER_ROLE_CHANGE", async () => {
      const { superadmin, admin, user } = await seedRoles();

      const adminDenied = await request(app)
        .patch(`/api/admin/users/${user.id}/role`)
        .set("Authorization", `Bearer ${signAccessToken(admin)}`)
        .send({ systemRole: "ADMIN" });
      expect(adminDenied.status).toBe(403);
      expect(adminDenied.body.code).toBe("SUPERADMIN_REQUIRED");

      const superToken = signAccessToken(superadmin);

      for (const badRole of ["OPERATOR", "ROOT", "", 123, null]) {
        const badRes = await request(app)
          .patch(`/api/admin/users/${user.id}/role`)
          .set("Authorization", `Bearer ${superToken}`)
          .send({ systemRole: badRole });
        expect(badRes.status).toBe(400);
      }

      const selfRes = await request(app)
        .patch(`/api/admin/users/${superadmin.id}/role`)
        .set("Authorization", `Bearer ${superToken}`)
        .send({ systemRole: "USER" });
      expect(selfRes.status).toBe(400);

      const missingRes = await request(app)
        .patch("/api/admin/users/nonexistent-id/role")
        .set("Authorization", `Bearer ${superToken}`)
        .send({ systemRole: "ADMIN" });
      expect(missingRes.status).toBe(404);

      expect(await testDb.db.adminAuditLog.count()).toBe(0);

      const okRes = await request(app)
        .patch(`/api/admin/users/${user.id}/role`)
        .set("Authorization", `Bearer ${superToken}`)
        .set("X-Forwarded-For", "192.0.2.10")
        .send({ systemRole: "ADMIN" });
      expect(okRes.status).toBe(200);
      expect(okRes.body.data.user.systemRole).toBe("ADMIN");

      const logs = await testDb.db.adminAuditLog.findMany({});
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({
        actorId: superadmin.id,
        action: "USER_ROLE_CHANGE",
        targetModel: "User",
        targetId: user.id,
        beforeSnapshot: { systemRole: "USER" },
        afterSnapshot: { systemRole: "ADMIN" },
        diff: { systemRole: { before: "USER", after: "ADMIN" } },
        ipAddress: "192.0.2.10",
      });
    });
  });

  describe("Per-User AI Usage & Quota Reset", () => {
    it("lists daily usage with effectiveUsedToday date check and resets aiUsageCount preserving aiTokenUsage", async () => {
      const { admin } = await seedRoles();
      process.env.AI_DAILY_QUOTA = "75";
      const today = getTodayDateString();

      const activeTodayUser = await testDb.db.user.create({
        data: {
          email: "today.ai@covai.dev",
          name: "Today AI User",
          aiUsageCount: 14,
          aiUsageDate: today,
          aiTokenUsage: 12000,
        },
      });
      const staleUser = await testDb.db.user.create({
        data: {
          email: "stale.ai@covai.dev",
          name: "Stale AI User",
          aiUsageCount: 9,
          aiUsageDate: "2020-01-01",
          aiTokenUsage: 5000,
        },
      });

      const token = signAccessToken(admin);

      const listRes = await request(app)
        .get("/api/admin/ai-usage?search=AI")
        .set("Authorization", `Bearer ${token}`);
      expect(listRes.status).toBe(200);
      expect(listRes.body.data.dailyLimit).toBe(75);
      expect(listRes.body.data.usageDate).toBe(today);

      const todayRow = listRes.body.data.users.find(
        (u) => u.id === activeTodayUser.id,
      );
      const staleRow = listRes.body.data.users.find(
        (u) => u.id === staleUser.id,
      );
      expect(todayRow.effectiveUsedToday).toBe(14);
      expect(staleRow.aiUsageCount).toBe(9);
      expect(staleRow.effectiveUsedToday).toBe(0);

      const missingRes = await request(app)
        .post("/api/admin/users/missing-id/reset-ai-quota")
        .set("Authorization", `Bearer ${token}`);
      expect(missingRes.status).toBe(404);

      const resetRes = await request(app)
        .post(`/api/admin/users/${activeTodayUser.id}/reset-ai-quota`)
        .set("Authorization", `Bearer ${token}`)
        .set("X-Forwarded-For", "198.51.100.77");
      expect(resetRes.status).toBe(200);
      expect(resetRes.body.data.user).toMatchObject({
        aiUsageCount: 0,
        aiUsageDate: null,
        aiTokenUsage: 12000,
      });

      const logs = await testDb.db.adminAuditLog.findMany({});
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({
        actorId: admin.id,
        action: "USER_AI_QUOTA_RESET",
        targetModel: "User",
        targetId: activeTodayUser.id,
        beforeSnapshot: { aiUsageCount: 14, aiUsageDate: today },
        afterSnapshot: { aiUsageCount: 0, aiUsageDate: null },
        ipAddress: "198.51.100.77",
      });
    });
  });

  describe("/api/settings/ai-quotas access control, strict validation, and audit logging", () => {
    it("allows authenticated USER on GET, blocks USER/OPERATOR on PATCH/POST, validates channelId/quotaLimit strictly, and logs AdminAuditLog", async () => {
      const { admin, operator, user } = await seedRoles();
      const userToken = signAccessToken(user);
      const operatorToken = signAccessToken(operator);
      const adminToken = signAccessToken(admin);

      const getRes = await request(app)
        .get("/api/settings/ai-quotas")
        .set("Authorization", `Bearer ${userToken}`);
      expect(getRes.status).toBe(200);
      expect(getRes.body.success).toBe(true);

      for (const nonAdminToken of [userToken, operatorToken]) {
        const patchDenied = await request(app)
          .patch("/api/settings/ai-quotas/limit")
          .set("Authorization", `Bearer ${nonAdminToken}`)
          .send({ channelId: "UNIT_TEST", quotaLimit: 50000 });
        expect(patchDenied.status).toBe(403);

        const resetDenied = await request(app)
          .post("/api/settings/ai-quotas/reset")
          .set("Authorization", `Bearer ${nonAdminToken}`)
          .send({ channelId: "UNIT_TEST" });
        expect(resetDenied.status).toBe(403);
      }

      // Invalid channelIds must return 400 and NEVER mutate INTEGRATION_TEST fallback
      const initialIntegrationLimit = getAiQuotasSnapshot().channels.find(
        (c) => c.channelId === "INTEGRATION_TEST",
      ).quotaLimit;

      for (const badChannel of ["UNKNOWN_BOGUS_CHANNEL", "", "unit", 123, null]) {
        const badLimitChannel = await request(app)
          .patch("/api/settings/ai-quotas/limit")
          .set("Authorization", `Bearer ${adminToken}`)
          .send({ channelId: badChannel, quotaLimit: 25000 });
        expect(badLimitChannel.status).toBe(400);
      }

      for (const badResetChannel of ["UNKNOWN_BOGUS_CHANNEL", "", 123]) {
        const badReset = await request(app)
          .post("/api/settings/ai-quotas/reset")
          .set("Authorization", `Bearer ${adminToken}`)
          .send({ channelId: badResetChannel });
        expect(badReset.status).toBe(400);
      }

      for (const badLimit of [
        9999,
        0,
        -1,
        100_000_001,
        "abc",
        "",
        true,
        [50000],
        null,
      ]) {
        const res = await request(app)
          .patch("/api/settings/ai-quotas/limit")
          .set("Authorization", `Bearer ${adminToken}`)
          .send({ channelId: "UNIT_TEST", quotaLimit: badLimit });
        expect(res.status).toBe(400);
      }

      expect(
        getAiQuotasSnapshot().channels.find(
          (c) => c.channelId === "INTEGRATION_TEST",
        ).quotaLimit,
      ).toBe(initialIntegrationLimit);
      expect(await testDb.db.adminAuditLog.count()).toBe(0);

      // Valid boundary updates (10,000 and 100,000,000)
      const minRes = await request(app)
        .patch("/api/settings/ai-quotas/limit")
        .set("Authorization", `Bearer ${adminToken}`)
        .set("X-Forwarded-For", "203.0.113.99")
        .send({ channelId: "UNIT_TEST", quotaLimit: 10_000 });
      expect(minRes.status).toBe(200);
      expect(
        minRes.body.data.channels.find((c) => c.channelId === "UNIT_TEST")
          .quotaLimit,
      ).toBe(10_000);

      const maxRes = await request(app)
        .patch("/api/settings/ai-quotas/limit")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ channelId: "UNIT_TEST", quotaLimit: 100_000_000 });
      expect(maxRes.status).toBe(200);

      // Seed token usage and test single-channel reset + reset-all
      recordGeminiTokenUsage({
        taskType: "chatbox",
        usageMetadata: {
          promptTokenCount: 1000,
          candidatesTokenCount: 500,
          totalTokenCount: 1500,
        },
      });
      recordGeminiTokenUsage({
        taskType: "unit",
        usageMetadata: {
          promptTokenCount: 2000,
          candidatesTokenCount: 500,
          totalTokenCount: 2500,
        },
      });

      const chatResetRes = await request(app)
        .post("/api/settings/ai-quotas/reset")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ channelId: "CHATBOX" });
      expect(chatResetRes.status).toBe(200);
      expect(
        chatResetRes.body.data.channels.find((c) => c.channelId === "CHATBOX")
          .channelUsedTokens.totalTokens,
      ).toBe(0);

      const allResetRes = await request(app)
        .post("/api/settings/ai-quotas/reset")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({});
      expect(allResetRes.status).toBe(200);
      expect(
        allResetRes.body.data.channels.find((c) => c.channelId === "UNIT_TEST")
          .channelUsedTokens.totalTokens,
      ).toBe(0);

      const logs = await testDb.db.adminAuditLog.findMany({
        orderBy: { createdAt: "asc" },
      });
      expect(logs).toHaveLength(4);
      expect(logs[0]).toMatchObject({
        actorId: admin.id,
        action: "AI_QUOTA_LIMIT_UPDATE",
        targetModel: "GeminiQuota",
        targetId: "UNIT_TEST",
        ipAddress: "203.0.113.99",
      });
      expect(logs[0].beforeSnapshot).toBeTruthy();
      expect(logs[0].afterSnapshot).toBeTruthy();
      expect(logs[0].diff).toBeTruthy();
      expect(logs[2]).toMatchObject({
        action: "AI_QUOTA_RESET",
        targetModel: "GeminiQuota",
        targetId: "CHATBOX",
      });
      expect(logs[3]).toMatchObject({
        action: "AI_QUOTA_RESET",
        targetModel: "GeminiQuota",
        targetId: "ALL",
      });
    });
  });
});
