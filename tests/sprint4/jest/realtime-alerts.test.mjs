import { afterEach, expect, jest, test } from "@jest/globals";
import { createRequire } from "node:module";
import { mockGemini } from "../../helpers/sprint3-jest.mjs";

const jwt = createRequire(new URL("../../../server/package.json", import.meta.url))("jsonwebtoken");
const oldSecret = process.env.JWT_SECRET;
const oldKey = process.env.ENCRYPTION_KEY;
const oldIo = global.io;
const jobLookup = jest.fn();
jest.unstable_mockModule("../../../server/src/config/prisma.js", () => ({
  default: { job: { findUnique: jobLookup } },
}));
jest.unstable_mockModule("ioredis", () => ({
  default: class DisconnectedRedis {
    status = "end";
    on() { return this; }
  },
}));
mockGemini();

const { refreshSocketAuthToken, subscribeToUserRoom } = await import("../../../server/src/utils/socketSubscription.js");
const { notificationService } = await import("../../../server/src/services/notification.service.js");
const { emitDashboardJobProgress } = await import("../../../server/src/services/dashboardEvents.service.js");
const { dispatchInvitationDeliveries } = await import("../../../server/src/services/invitationDelivery.service.js");
const { encrypt } = await import("../../../server/src/utils/crypto.js");

function sign(userId) {
  process.env.JWT_SECRET = "sprint4-realtime-fixture-secret";
  return jwt.sign({ userId }, process.env.JWT_SECRET);
}

afterEach(() => {
  if (oldSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = oldSecret;
  if (oldKey === undefined) delete process.env.ENCRYPTION_KEY;
  else process.env.ENCRYPTION_KEY = oldKey;
  global.io = oldIo;
  jest.useRealTimers();
  jest.restoreAllMocks();
});

test("TC_SRT_01 joins the authenticated user's room", () => {
  const socket = { handshake: { auth: { token: sign("user-a") } }, join: jest.fn() };
  subscribeToUserRoom(socket, "user-a");
  expect(socket.join.mock.calls).toEqual([["user:user-a"]]);
});

test("TC_SRT_02 refuses to join another user's room", () => {
  const socket = { handshake: { auth: { token: sign("user-a") } }, join: jest.fn() };
  subscribeToUserRoom(socket, "user-b");
  expect(socket.join).not.toHaveBeenCalled();
});

test("TC_SRT_03 acknowledges token refresh or returns the auth failure code", () => {
  const cases = [
    [sign("user-a"), { ok: true, userId: "user-a" }],
    [sign("user-b"), { ok: false, code: "AUTH_IDENTITY_MISMATCH" }],
    ["", { ok: false, code: "AUTH_REQUIRED" }],
    ["invalid", { ok: false, code: "AUTH_REQUIRED" }],
  ];
  for (const [token, expected] of cases) {
    expect(refreshSocketAuthToken({ data: { authenticatedUserId: "user-a" } }, token)).toEqual(expected);
  }
});

test("TC_SRT_12 creates an AI_READY notification for each successful AI job type", async () => {
  const create = jest.spyOn(notificationService, "createNotification").mockResolvedValue({});
  for (const type of ["AI_SUGGEST", "AI_TESTS"]) {
    jobLookup.mockResolvedValueOnce({
      id: "job-ai", userId: "user-a", type, status: "SUCCESS", project: { name: "Storefront" },
    });
    await notificationService.createJobFinishedNotification("job-ai");
  }
  expect(create.mock.calls.map(([{ type, title, message }]) => ({ type, title, message })))
    .toEqual(Array.from({ length: 2 }, () => ({
      type: "AI_READY", title: "AI Results Ready",
      message: "The AI has finished generating results for project 'Storefront'.",
    })));
});

test("TC_SRT_13 throttles intermediate progress for 400 ms per job", async () => {
  const start = Date.parse("2026-01-01T00:00:00Z");
  jest.useFakeTimers({ now: start });
  const emit = jest.fn();
  global.io = { to: jest.fn(() => ({ emit })) };
  for (const [offset, progress] of [[0, 0], [399, 20], [400, 30], [401, 100]]) {
    jest.setSystemTime(start + offset);
    await emitDashboardJobProgress("prj_storefront", { jobId: "job-1", progress });
  }
  expect(global.io.to.mock.calls).toEqual(Array.from({ length: 3 }, () => ["project:prj_storefront"]));
  expect(emit.mock.calls.map(([event, payload]) => [event, payload.progress]))
    .toEqual([0, 30, 100].map((value) => ["dashboard:job-progress", value]));
});

test("TC_SRT_19 reports degraded telemetry when Redis is disconnected", async () => {
  const workerEnabled = process.env.COVAI_WORKER_ENABLED;
  process.env.COVAI_WORKER_ENABLED = "false";
  try {
    const { getQueueRuntimeTelemetry } = await import("../../../server/src/services/queue.service.js");
    expect(getQueueRuntimeTelemetry().runnerStatus).toBe("DEGRADED");
  } finally {
    if (workerEnabled === undefined) delete process.env.COVAI_WORKER_ENABLED;
    else process.env.COVAI_WORKER_ENABLED = workerEnabled;
  }
});

test("TC_SRT_22 reschedules rejected invitations at the configured backoff", async () => {
  jest.useFakeTimers({ now: new Date("2026-01-01T00:00:00Z") });
  process.env.ENCRYPTION_KEY = "17".repeat(32);
  const encryptedPayload = encrypt(JSON.stringify({ token: "fixture-token", email: "qa@example.test" }));
  const send = jest.fn().mockRejectedValue(new Error("Fixture delivery rejected"));
  for (const [attempts, retryTime] of [[1, "00:01"], [2, "00:05"], [3, "00:30"], [6, "00:30"]]) {
    const candidate = { id: "delivery", status: "QUEUED", attempts: attempts - 1 };
    const delivery = {
      ...candidate, status: "SENDING", attempts, encryptedPayload, invitationRevision: 1,
      invitation: { status: "PENDING", revision: 1, role: "EDITOR",
        expiresAt: new Date("2026-01-02T00:00:00Z"), project: { name: "Storefront" } },
    };
    const invitationDelivery = {
      findMany: jest.fn().mockResolvedValue([candidate]),
      findUnique: jest.fn().mockResolvedValue(delivery),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    };
    await dispatchInvitationDeliveries({ db: { invitationDelivery }, send });
    expect(invitationDelivery.updateMany.mock.lastCall?.[0].data.nextAttemptAt)
      .toEqual(new Date("2026-01-01T" + retryTime + ":00Z"));
  }
});
