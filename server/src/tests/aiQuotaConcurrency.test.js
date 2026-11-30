import { expect, it, jest } from "@jest/globals";
await jest.unstable_mockModule("../config/prisma.js", () => ({ default: {} }));
const { reserveAiQuota, releaseAiQuota, consumeAiQuota, checkAndIncrementQuota } = await import("../services/aiQuota.service.js");

it("allows unlimited concurrent AI requests without daily quota blocking", async () => {
    const results = await Promise.allSettled(
        Array.from({ length: 20 }, (_, i) => reserveAiQuota({ userId: "actor", requestKey: `r${i}` }))
    );
    expect(results.every((row) => row.status === "fulfilled")).toBe(true);
    await expect(consumeAiQuota("unlimited")).resolves.toBeUndefined();
    await expect(releaseAiQuota("unlimited")).resolves.toBeUndefined();
    await expect(checkAndIncrementQuota("actor")).resolves.toBe(true);
});
