import { afterAll, beforeAll, expect, test } from "@jest/globals";
import { api, authHeader } from "../../helpers/api.mjs";
import { disconnectDb, getDb } from "../../helpers/db.mjs";
import { createTestProject, createTestUser } from "../../helpers/fixtures.mjs";
import { cleanupProject } from "../../helpers/project-fixtures.mjs";

let alice;
let bob;
let project;
let notification;
let job;

beforeAll(async () => {
  [alice, bob] = await Promise.all([
    createTestUser("s4-monitor-alice", { name: "Alice" }),
    createTestUser("s4-monitor-bob", { name: "Bob" }),
  ]);
  project = await createTestProject(alice, "s4-monitor-api");
  const db = await getDb();
  [notification, job] = await Promise.all([
    db.notification.create({ data: {
      projectId: project.id, userId: alice.userId, type: "JOB_FINISHED",
      title: "Unit run finished",
    } }),
    db.job.create({ data: {
      projectId: project.id, userId: alice.userId, type: "VITEST_COVERAGE",
      status: "SUCCESS", payloadJson: JSON.stringify({ analysisType: "unit" }),
      progress: 100, finishedAt: new Date(),
    } }),
  ]);
}, 180_000);

afterAll(async () => {
  try {
    if (project) await cleanupProject(alice, project.id);
  } finally {
    await disconnectDb();
  }
}, 130_000);

test("TC_WH_11 returns 404 for an unknown webhook configuration", async () => {
  const response = await api().get("/webhook/config/00000000-0000-4000-8000-000000000099")
    .set(authHeader(alice.accessToken));
  expect(response.status).toBe(404);
  expect(response.body.error).toBe("Project not found or unauthorized");
});

test("TC_WH_14 cannot mark another user's notification as read", async () => {
  const response = await api().patch("/notifications/" + notification.id + "/read")
    .set(authHeader(bob.accessToken));
  expect(response.status).toBe(404);
  expect(response.body.message).toBe("Notification not found.");
});

test("TC_WH_20 rejects cancellation of a successful coverage job", async () => {
  const response = await api().post("/job/" + job.id + "/cancel").set(authHeader(alice.accessToken));
  expect(response.status).toBe(400);
  expect(response.body.message).toBe("Cannot cancel a job that has already completed successfully");
});
