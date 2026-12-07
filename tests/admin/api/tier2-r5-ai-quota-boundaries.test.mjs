import { afterAll, beforeAll, expect, test } from "@jest/globals";
import { api, authHeader } from "../../helpers/api.mjs";
import { disconnectDb } from "../../helpers/db.mjs";
import {
  captureChannelLimits,
  cleanupAdminFixtures,
  createFixtureTracker,
  createUserWithRole,
  restoreChannelLimits,
} from "../helpers/admin-fixtures.mjs";

const tracker = createFixtureTracker();
let standardUser;
let operatorUser;
let adminActor;
let targetUser;
let originalLimits;

beforeAll(async () => {
  standardUser = await createUserWithRole("t2-r5-user", "USER", { tracker });
  operatorUser = await createUserWithRole("t2-r5-oper", "OPERATOR", {
    tracker,
  });
  adminActor = await createUserWithRole("t2-r5-admin", "ADMIN", { tracker });
  targetUser = await createUserWithRole("t2-r5-target", "USER", { tracker });
  originalLimits = await captureChannelLimits(adminActor.accessToken);
});

afterAll(async () => {
  await restoreChannelLimits(adminActor?.accessToken, originalLimits);
  await cleanupAdminFixtures(tracker);
  await disconnectDb();
});

test("T2-R5-01 Non-admin (USER and OPERATOR) receives 403 on mutating quota and admin ai-usage endpoints", async () => {
  for (const actor of [standardUser, operatorUser]) {
    const [patchRes, resetRes, listRes, userResetRes] = await Promise.all([
      api()
        .patch("/settings/ai-quotas/limit")
        .set(authHeader(actor.accessToken))
        .send({ channelId: "UNIT_TEST", quotaLimit: 200_000 }),
      api()
        .post("/settings/ai-quotas/reset")
        .set(authHeader(actor.accessToken))
        .send({ channelId: "UNIT_TEST" }),
      api().get("/admin/ai-usage").set(authHeader(actor.accessToken)),
      api()
        .post(`/admin/users/${targetUser.userId}/reset-ai-quota`)
        .set(authHeader(actor.accessToken)),
    ]);

    expect(patchRes.status).toBe(403);
    expect(resetRes.status).toBe(403);
    expect(listRes.status).toBe(403);
    expect(userResetRes.status).toBe(403);
  }
});

test("T2-R5-02 PATCH /api/settings/ai-quotas/limit rejects out-of-range and non-numeric quotaLimit with 400", async () => {
  for (const badLimit of [9999, 0, -1, 100_000_001, "abc", null]) {
    const res = await api()
      .patch("/settings/ai-quotas/limit")
      .set(authHeader(adminActor.accessToken))
      .send({ channelId: "UNIT_TEST", quotaLimit: badLimit });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  }
});

test("T2-R5-03 PATCH /api/settings/ai-quotas/limit accepts exact boundary values 10000 and 100000000", async () => {
  const before = await captureChannelLimits(adminActor.accessToken);
  try {
    const minRes = await api()
      .patch("/settings/ai-quotas/limit")
      .set(authHeader(adminActor.accessToken))
      .send({ channelId: "E2E_TEST", quotaLimit: 10_000 });
    expect(minRes.status).toBe(200);
    expect(
      minRes.body.data.channels.find((c) => c.channelId === "E2E_TEST")
        .quotaLimit,
    ).toBe(10_000);

    const maxRes = await api()
      .patch("/settings/ai-quotas/limit")
      .set(authHeader(adminActor.accessToken))
      .send({ channelId: "E2E_TEST", quotaLimit: 100_000_000 });
    expect(maxRes.status).toBe(200);
    expect(
      maxRes.body.data.channels.find((c) => c.channelId === "E2E_TEST")
        .quotaLimit,
    ).toBe(100_000_000);
  } finally {
    await restoreChannelLimits(adminActor.accessToken, before);
  }
});

test("T2-R5-04 Invalid channelId rejected with 400 on PATCH /limit and POST /reset without mutating INTEGRATION_TEST", async () => {
  const beforeSnapshot = await captureChannelLimits(adminActor.accessToken);
  const integrationBefore = beforeSnapshot.INTEGRATION_TEST;

  for (const badChannel of ["UNKNOWN_BOGUS_CHANNEL", "", 123]) {
    const patchRes = await api()
      .patch("/settings/ai-quotas/limit")
      .set(authHeader(adminActor.accessToken))
      .send({ channelId: badChannel, quotaLimit: 50_000 });
    expect(patchRes.status).toBe(400);
    expect(patchRes.body.success).toBe(false);
  }

  for (const badResetChannel of ["UNKNOWN_BOGUS_CHANNEL", "BAD", 123]) {
    const resetRes = await api()
      .post("/settings/ai-quotas/reset")
      .set(authHeader(adminActor.accessToken))
      .send({ channelId: badResetChannel });
    expect(resetRes.status).toBe(400);
    expect(resetRes.body.success).toBe(false);
  }

  const afterSnapshot = await captureChannelLimits(adminActor.accessToken);
  expect(afterSnapshot.INTEGRATION_TEST).toBe(integrationBefore);
});

test("T2-R5-05 Stale aiUsageDate reports effectiveUsedToday: 0, and resetting nonexistent userId returns 404", async () => {
  const staleUser = await createUserWithRole("t2-r5-stale", "USER", {
    aiUsageCount: 25,
    aiUsageDate: "2020-01-01",
    aiTokenUsage: 900,
    tracker,
  });

  const usageRes = await api()
    .get(`/admin/ai-usage?search=${encodeURIComponent(staleUser.email)}`)
    .set(authHeader(adminActor.accessToken));
  expect(usageRes.status).toBe(200);

  const row = usageRes.body.data.users.find((u) => u.id === staleUser.userId);
  expect(row).toBeDefined();
  expect(row.aiUsageCount).toBe(25);
  expect(row.aiUsageDate).toBe("2020-01-01");
  expect(row.effectiveUsedToday).toBe(0);

  const missingRes = await api()
    .post("/admin/users/nonexistent-user-id-0000/reset-ai-quota")
    .set(authHeader(adminActor.accessToken));
  expect(missingRes.status).toBe(404);
});
