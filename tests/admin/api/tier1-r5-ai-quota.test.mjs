import { afterAll, beforeAll, expect, test } from "@jest/globals";
import { api, authHeader } from "../../helpers/api.mjs";
import { disconnectDb, getDb } from "../../helpers/db.mjs";
import {
  captureChannelLimits,
  cleanupAdminFixtures,
  createFixtureTracker,
  createUserWithRole,
  GEMINI_CHANNEL_IDS,
  getTodayInQuotaTimezone,
  restoreChannelLimits,
} from "../helpers/admin-fixtures.mjs";

const tracker = createFixtureTracker();
let standardUser;
let adminActor;
let originalLimits;

beforeAll(async () => {
  standardUser = await createUserWithRole("t1-r5-user", "USER", { tracker });
  adminActor = await createUserWithRole("t1-r5-admin", "ADMIN", { tracker });
  originalLimits = await captureChannelLimits(adminActor.accessToken);
});

afterAll(async () => {
  await restoreChannelLimits(adminActor?.accessToken, originalLimits);
  await cleanupAdminFixtures(tracker);
  await disconnectDb();
});

test("T1-R5-01 GET /api/settings/ai-quotas remains accessible to standard authenticated USER", async () => {
  const res = await api()
    .get("/settings/ai-quotas")
    .set(authHeader(standardUser.accessToken));

  expect(res.status).toBe(200);
  expect(res.body.success).toBe(true);
  expect(res.body.data.summary).toBeDefined();
  expect(Array.isArray(res.body.data.channels)).toBe(true);

  const channelIds = res.body.data.channels.map((c) => c.channelId);
  for (const id of GEMINI_CHANNEL_IDS) {
    expect(channelIds).toContain(id);
  }
  for (const ch of res.body.data.channels) {
    expect(typeof ch.maskedKey).toBe("string");
  }
});

test("T1-R5-02 ADMIN can update Gemini channel quota limit via PATCH /api/settings/ai-quotas/limit", async () => {
  const before = await captureChannelLimits(adminActor.accessToken);
  try {
    const res = await api()
      .patch("/settings/ai-quotas/limit")
      .set(authHeader(adminActor.accessToken))
      .send({ channelId: "UNIT_TEST", quotaLimit: 250_000 });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const unitChannel = res.body.data.channels.find(
      (c) => c.channelId === "UNIT_TEST",
    );
    expect(unitChannel).toBeDefined();
    expect(unitChannel.quotaLimit).toBe(250_000);
  } finally {
    await restoreChannelLimits(adminActor.accessToken, before);
  }
});

test("T1-R5-03 ADMIN can reset single channel and all channels via POST /api/settings/ai-quotas/reset", async () => {
  const singleRes = await api()
    .post("/settings/ai-quotas/reset")
    .set(authHeader(adminActor.accessToken))
    .send({ channelId: "CHATBOX" });
  expect(singleRes.status).toBe(200);
  expect(singleRes.body.success).toBe(true);
  const chatbox = singleRes.body.data.channels.find(
    (c) => c.channelId === "CHATBOX",
  );
  expect(chatbox.channelUsedTokens.totalTokens).toBe(0);

  const allRes = await api()
    .post("/settings/ai-quotas/reset")
    .set(authHeader(adminActor.accessToken))
    .send({});
  expect(allRes.status).toBe(200);
  expect(allRes.body.success).toBe(true);
  expect(allRes.body.data.summary.totalEffectiveUsedTokens).toBe(0);
});

test("T1-R5-04 GET /api/admin/ai-usage returns per-user daily AI usage fields and daily limit", async () => {
  const today = getTodayInQuotaTimezone();
  const usageTarget = await createUserWithRole("t1-r5-usage", "USER", {
    aiUsageCount: 7,
    aiUsageDate: today,
    aiTokenUsage: 4200,
    tracker,
  });

  const res = await api()
    .get(`/admin/ai-usage?search=${encodeURIComponent(usageTarget.email)}`)
    .set(authHeader(adminActor.accessToken));

  expect(res.status).toBe(200);
  expect(res.body.success).toBe(true);
  expect(typeof res.body.data.dailyLimit).toBe("number");
  expect(res.body.data.dailyLimit).toBeGreaterThan(0);
  expect(res.body.data.usageDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);

  const row = res.body.data.users.find((u) => u.id === usageTarget.userId);
  expect(row).toBeDefined();
  expect(row.aiUsageCount).toBe(7);
  expect(row.effectiveUsedToday).toBe(7);
  expect(row.aiUsageDate).toBe(today);
  expect(row.aiTokenUsage).toBe(4200);
});

test("T1-R5-05 POST /api/admin/users/:userId/reset-ai-quota resets aiUsageCount and aiUsageDate", async () => {
  const today = getTodayInQuotaTimezone();
  const usageTarget = await createUserWithRole("t1-r5-reset-u", "USER", {
    aiUsageCount: 15,
    aiUsageDate: today,
    aiTokenUsage: 1500,
    tracker,
  });

  const res = await api()
    .post(`/admin/users/${usageTarget.userId}/reset-ai-quota`)
    .set(authHeader(adminActor.accessToken));

  expect(res.status).toBe(200);
  expect(res.body.success).toBe(true);
  expect(res.body.data.user.aiUsageCount).toBe(0);
  expect(res.body.data.user.aiUsageDate).toBeNull();

  const db = await getDb();
  const dbRow = await db.user.findUnique({
    where: { id: usageTarget.userId },
    select: { aiUsageCount: true, aiUsageDate: true, aiTokenUsage: true },
  });
  expect(dbRow.aiUsageCount).toBe(0);
  expect(dbRow.aiUsageDate).toBeNull();
  expect(dbRow.aiTokenUsage).toBe(1500);
});
