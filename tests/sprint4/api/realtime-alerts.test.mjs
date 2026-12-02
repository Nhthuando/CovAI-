import { afterAll, beforeAll, expect, test } from "@jest/globals";
import { createRequire } from "node:module";
import { api, authHeader } from "../../helpers/api.mjs";
import { getDb, disconnectDb } from "../../helpers/db.mjs";
import { createTestUser } from "../../helpers/fixtures.mjs";
import { projectFixture, seedJob, seedNotifications } from "../fixtures.mjs";

const { io } = createRequire(new URL("../../../server/package.json", import.meta.url))("socket.io-client");
const fixture = projectFixture("s4-realtime");
let other, db;
const readAt = new Date("2026-01-01T10:00:00Z");

beforeAll(async () => {
  await fixture.start({ name: "Storefront" });
  other = await createTestUser("s4-realtime-other");
  db = await getDb();
  await db.project.update({ where: { id: fixture.project.id }, data: { accessRevision: 1 } });
}, 240_000);

afterAll(async () => {
  try {
    if (db) await db.notification.deleteMany({
      where: { userId: { in: [fixture.user?.userId, other?.userId].filter(Boolean) } },
    });
    await fixture.dispose();
  } finally {
    await disconnectDb();
  }
}, 240_000);

test("TC_SRT_11 forbids notification creation by a standard user", async () => {
  const response = await fixture.client.post("/notifications").send({
    type: "SYSTEM", title: "Maintenance", message: "Starts at 20:00.",
  });
  expect(response.status).toBe(403);
  expect(response.body.message).toBe("No permission");
});

test("TC_SRT_14 acknowledges the owner's project room subscription", async () => {
  const socket = io(new URL(process.env.API_URL).origin, {
    auth: { token: fixture.user.accessToken }, reconnection: false, timeout: 20_000,
  });
  try {
    const result = await socket.timeout(20_000).emitWithAck("project:subscribe", { projectId: fixture.project.id });
    expect(result).toEqual({ ok: true, projectId: fixture.project.id, role: "OWNER", accessRevision: 1 });
  } finally {
    socket.disconnect();
  }
});

test("TC_SRT_15 counts only the caller's unread notifications", async () => {
  await seedNotifications(fixture.user, [{ title: "One" }, { title: "Two" }, { title: "Three", readAt }]);
  await seedNotifications(other, [{ title: "Other user's unread" }]);
  const response = await fixture.client.get("/notifications/unread-count");
  expect(response.body.count).toBe(2);
});

test("TC_SRT_16 filters unread notifications before applying the limit", async () => {
  await seedNotifications(fixture.user, [{ title: "Build finished", readAt }, { title: "Review finished" }]);
  const response = await fixture.client.get("/notifications").query({ page: 1, limit: 1, unreadOnly: true });
  expect(response.body.data?.map(({ title }) => title)).toEqual(["Review finished"]);
});

test("TC_SRT_17 rejects invalid notification page and limit values", async () => {
  const cases = ["page", "limit"].flatMap((field) => ["0", "1.5", "abc"].map((value) => ({ [field]: value })));
  const results = await Promise.all(cases.map((query) => fixture.client.get("/notifications").query(query)));
  expect(results.map(({ status, body }) => [status, body.message]))
    .toEqual(cases.map(() => [400, "Invalid pagination parameters."]));
});

test("TC_SRT_18 exposes public health while the database is available", async () => {
  const response = await api().get("/health");
  expect([response.status, response.body]).toEqual([200, { success: true }]);
});

test("TC_SRT_20 streams exactly one final SUCCESS frame", async () => {
  const job = await seedJob(fixture, { type: "RUN_TESTS", status: "SUCCESS", progress: 100, errorMessage: null });
  const response = await fetch(process.env.API_URL.replace(/\/$/, "") + "/job/" + job.id + "/stream", {
    headers: authHeader(fixture.user.accessToken), signal: AbortSignal.timeout(30_000),
  });
  expect(response.headers.get("content-type")).toMatch(/^text\/event-stream/);
  const frames = (await response.text()).split(/\r?\n/).filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)));
  expect(frames).toEqual([{ status: "SUCCESS", progress: 100, logs: [], errorMessage: null }]);
}, 240_000);

test("TC_SRT_21 returns 404 for an unknown job stream", async () => {
  const response = await fixture.client.get("/job/job-missing/stream");
  expect(response.status).toBe(404);
  expect(response.body).toMatchObject({ code: "RESOURCE_NOT_FOUND", message: "Job not found" });
});
