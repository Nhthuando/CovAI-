import { expect, jest, test } from "@jest/globals";
import { geminiQuotaError } from "../../../server/src/utils/geminiQuota.js";
import { meValid } from "../../../server/src/validators/user.validation.js";
import { withQuotaTracker } from "../quota-fixture.mjs";

const unitKey = { GEMINI_KEY_UNIT_TEST: "fixture-unit-7654" };
const reference = new Date("2026-11-29T12:00:00.000Z");
const taskType = "UNIT_TEST";

test("TC_QUO_02 metadata and text fallback produce the expected token counts", async () => {
  await withQuotaTracker(unitKey, ({ recordGeminiTokenUsage }) => {
    for (const [input, totalTokens] of [
      [{ usageMetadata: { promptTokenCount: 1200, candidatesTokenCount: 800, totalTokenCount: 2000 } }, 2000],
      [{ promptText: "a".repeat(401), responseText: "b".repeat(200) }, 151],
      [{ promptText: "", responseText: "" }, 2],
    ]) {
      expect(recordGeminiTokenUsage({ taskType, ...input }).totalTokens).toBe(totalTokens);
    }
  });
});

test("TC_QUO_03 tracker reports the Gemini channel status for each quota condition", async () => {
  jest.useFakeTimers({ now: reference });
  try {
    for (const [keys, tokens, rateLimit, status] of [
      [{}, undefined, false, "MISSING_KEY"],
      [{ GEMINI_API_KEY: "fixture-shared-1234" }, undefined, false, "WARNING"],
      [unitKey, 7994, false, "ACTIVE"],
      [unitKey, 7995, false, "WARNING"],
      [unitKey, 10000, false, "RATE_LIMITED"],
      [unitKey, undefined, true, "RATE_LIMITED"],
      [unitKey, 8500, true, "WARNING"],
    ]) {
      await withQuotaTracker(keys, (tracker) => {
        const readChannel = () => tracker.getAiQuotasSnapshot().channels.find(({ channelId }) => channelId === taskType);
        const originalLimit = readChannel().quotaLimit;
        try {
          tracker.updateQuotaLimit(taskType, 10000);
          if (rateLimit) tracker.recordGeminiRateLimit({ taskType, error: { message: "retry in 30s" } });
          if (tokens !== undefined) tracker.recordGeminiTokenUsage({ taskType, usageMetadata: { totalTokenCount: tokens } });
          expect(readChannel().status).toBe(status);
        } finally {
          tracker.updateQuotaLimit(taskType, originalLimit);
        }
      });
    }
  } finally {
    jest.useRealTimers();
  }
});

test("TC_QUO_08 provider quota errors report their timing information", () => {
  for (const [input, timing] of [
    [{ message: "GenerateRequestsPerDay" }, ["day", "2026-11-30T08:00:00.000Z", null]],
    [{ message: "429", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "32s" }] },
      ["unknown", null, "2026-11-29T12:00:32.000Z"]],
    [{ message: "429" }, ["unknown", null, null]],
  ]) {
    const error = geminiQuotaError(input, "fixture-model", reference);
    expect(error).toMatchObject({ statusCode: 429, code: "AI_QUOTA_EXCEEDED" });
    expect([error.quotaPeriod, error.resetAt, error.retryAt]).toEqual(timing);
  }
});

test("TC_QUO_11 the profile schema accepts the three avatar URL fixtures", () => {
  for (const avatarUrl of ["javascript:0", "data:text/plain;base64,SGVsbG8=", "file:///avatar.png"]) {
    expect(meValid.safeParse({ avatarUrl }).success).toBe(true);
  }
});
