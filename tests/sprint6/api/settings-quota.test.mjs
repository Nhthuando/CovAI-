import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, expect, test } from "@jest/globals";
import express from "express";
import jwt from "jsonwebtoken";
import supertest from "supertest";
import { api, authHeader } from "../../helpers/api.mjs";
import { disconnectDb, getDb } from "../../helpers/db.mjs";
import { createTestUser } from "../../helpers/fixtures.mjs";
import { projectApi } from "../../helpers/project.mjs";
import { withQuotaTracker } from "../quota-fixture.mjs";

const quotaPath = "/settings/ai-quotas";
const me = "/users/me";
const userQuota = "/users/ai-quota";
const unitKey = { GEMINI_KEY_UNIT_TEST: "fixture-unit-7654" };
const sharedKey = { GEMINI_API_KEY: "fixture-shared-1234" };
let user, client;

beforeAll(async () => {
  user = await createTestUser("s6-quota");
  client = projectApi(user);
});

afterAll(disconnectDb);

function withQuotaApi(keys, run) {
  return withQuotaTracker(keys, async (tracker) => {
    const { default: router } = await import("../../../server/src/routes/aiQuotaSettings.route.js");
    const app = express();
    app.use(express.json());
    app.use("/api" + quotaPath, router);
    const previousSecret = process.env.JWT_SECRET;
    const secret = randomBytes(32).toString("hex");
    process.env.JWT_SECRET = secret;
    try {
      const request = supertest(app);
      const headers = authHeader(jwt.sign({ userId: user.userId, userEmail: user.email, userName: user.name }, secret));
      const endpoint = "/api" + quotaPath;
      await run({
        read: () => request.get(endpoint).set(headers),
        patch: (body) => request.patch(endpoint + "/limit").set(headers).send(body),
        reset: (body) => request.post(endpoint + "/reset").set(headers).send(body),
        recordGeminiTokenUsage: tracker.recordGeminiTokenUsage,
      });
    } finally {
      if (previousSecret === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = previousSecret;
    }
  });
}

const channel = (response, id) => response.body.data.channels.find(({ channelId }) => channelId === id);

async function checkLimit(quota, requestedId, affectedId, quotaLimit) {
  const originalLimit = channel(await quota.read().expect(200), affectedId).quotaLimit;
  try {
    const response = await quota.patch({ channelId: requestedId, quotaLimit });
    expect(response.status).toBe(200);
    expect(channel(response, affectedId).quotaLimit).toBe(quotaLimit);
  } finally {
    const restored = await quota.patch({ channelId: affectedId, quotaLimit: originalLimit }).expect(200);
    expect(channel(restored, affectedId).quotaLimit).toBe(originalLimit);
  }
}

function seedSharedUsage({ recordGeminiTokenUsage }) {
  for (const [taskType, totalTokenCount] of [["CHATBOX", 200], ["INTEGRATION_TEST", 500]]) {
    recordGeminiTokenUsage({ taskType, usageMetadata: { totalTokenCount } });
  }
}

test("TC_QUO_01 the Gemini pool counts the shared key once", async () => {
  await withQuotaApi({ ...unitKey, ...sharedKey }, async ({ read }) => {
    const response = await read();
    expect(response.status).toBe(200);
    expect(response.body.data.summary.totalQuotaPool).toBe(2000000);
  });
});

test("TC_QUO_04 invalid Gemini quota limits are rejected", async () => {
  await withQuotaApi(unitKey, async ({ patch }) => {
    for (const quotaLimit of [9999, 100000001, "not-a-num", undefined]) {
      const response = await patch({ channelId: "UNIT_TEST", quotaLimit });
      expect(response.status).toBe(400);
      expect(response.body.message).toBe("quotaLimit must be a number between 10,000 and 100,000,000 tokens.");
    }
  });
});

test("TC_QUO_05 an unknown update channel changes the integration quota", () =>
  withQuotaApi({}, (quota) => checkLimit(quota, "UNKNOWN_BOGUS_CHANNEL", "INTEGRATION_TEST", 25000)));

test("TC_QUO_06 a fractional Gemini quota limit is accepted", () =>
  withQuotaApi(unitKey, (quota) => checkLimit(quota, "UNIT_TEST", "UNIT_TEST", 10000.75)));

test("TC_QUO_07 a single-channel reset leaves the other channel's shared usage", async () => {
  await withQuotaApi(sharedKey, async (quota) => {
    seedSharedUsage(quota);
    const response = await quota.reset({ channelId: "CHATBOX" });
    expect(response.status).toBe(200);
    expect(channel(response, "CHATBOX").effectiveUsedTokens).toBe(500);
  });
});

test("TC_QUO_09 the per-user quota returns the expected usage fields", async () => {
  const db = await getDb();
  await db.user.update({
    where: { id: user.userId, email: user.email },
    data: { aiUsageDate: "2020-01-01", aiUsageCount: 50, aiTokenUsage: 1350 },
  });
  const response = await client.get(userQuota);
  expect(response.status).toBe(200);
  expect(response.body).toEqual({ dailyLimit: null, usedToday: 0, remainingRequests: null, totalTokens: 1350 });
});

test("TC_QUO_10 profile updates return the matching validation errors", async () => {
  for (const [field, value, message] of [
    ["name", "", "Name is required!"], ["name", " ", "Name is required!"],
    ["name", "a".repeat(101), "Name must not exceed 100 characters!"],
    ["jobTitle", "a".repeat(101), "Job title must not exceed 100 characters!"],
    ["bio", "a".repeat(501), "Bio must not exceed 500 characters!"],
    ["avatarUrl", "not-a-url", "Must be a valid URL!"],
    ["avatarUrl", "data:image/png;base64," + "A".repeat(2900000), "Avatar image size must not exceed 2MB!"],
  ]) {
    const response = await client.patch(me).send({ [field]: value });
    expect(response.status).toBe(400);
    expect(response.body.error?.[field]?.[0]).toBe(message);
  }
});

test("TC_QUO_12 all six Settings and AI Quota endpoints require authentication", async () => {
  const live = api();
  for (const request of [
    live.get(quotaPath), live.post(quotaPath + "/reset"), live.patch(quotaPath + "/limit"),
    live.get(me), live.patch(me), live.get(userQuota),
  ]) {
    expect((await request).status).toBe(401);
  }
});

test("TC_QUO_14 the quota snapshot masks both configured keys", async () => {
  await withQuotaApi({ ...unitKey, GEMINI_API_KEY: "fallback-key-1234" }, async ({ read }) => {
    const response = await read().expect(200);
    expect(response.text).toContain("fixtur...7654");
    expect(response.text).toContain("fallba...1234");
    expect(response.text).not.toContain("fixture-unit-7654");
    expect(response.text).not.toContain("fallback-key-1234");
  });
});

test("TC_QUO_15 a limit update requires a channel ID", async () => {
  await withQuotaApi(unitKey, async ({ patch }) => {
    const response = await patch({ quotaLimit: 25000 });
    expect(response.status).toBe(400);
    expect(response.body.message).toBe("channelId is required.");
  });
});

test("TC_QUO_16 resetting all channels clears pooled usage", async () => {
  await withQuotaApi(sharedKey, async (quota) => {
    seedSharedUsage(quota);
    const response = await quota.reset({});
    expect(response.status).toBe(200);
    expect(response.body.data.summary.totalEffectiveUsedTokens).toBe(0);
  });
});

test("TC_QUO_17 profile updates persist valid fields and trim the name", async () => {
  const fields = { name: "Q".repeat(100), jobTitle: "T".repeat(100), bio: "B".repeat(500),
    avatarUrl: "https://example.test/quy.png" };
  const response = await client.patch(me).send({ ...fields, name: " " + fields.name + " " });
  expect(response.status).toBe(200);
  expect(response.body.message).toBe("Profile updated successfully");
  const db = await getDb();
  expect(await db.user.findUnique({
    where: { id: user.userId },
    select: { name: true, jobTitle: true, bio: true, avatarUrl: true },
  })).toEqual(fields);
});
