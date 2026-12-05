import { createHmac, randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { zipFiles } from "../helpers/archive.mjs";
import { getDb } from "../helpers/db.mjs";
import { createTestProject, createTestUser } from "../helpers/fixtures.mjs";
import { cleanupProject } from "../helpers/project-fixtures.mjs";
import { projectApi, uploadArchive } from "../helpers/project.mjs";

export const sourcePath = "src/calculator.js";
export const jestFiles = {
  "package.json": JSON.stringify({
    name: "qa-sprint4", version: "1.0.0", scripts: { test: "jest" },
    devDependencies: { jest: "29.7.0" },
  }),
  [sourcePath]: "module.exports = (a, b) => a + b;",
  "tests/calculator.test.js":
    "test('adds', () => expect(require('../src/calculator')(2, 3)).toBe(5));",
};

export function webhookHeaders(rawBody, secret, event, delivery = randomUUID()) {
  return {
    "X-Hub-Signature-256": "sha256=" + createHmac("sha256", secret).update(rawBody).digest("hex"),
    "X-GitHub-Event": event,
    "X-GitHub-Delivery": delivery,
  };
}

export async function addSnapshot(fixture, files, filename) {
  const response = await uploadArchive(fixture.user, fixture.project.id, zipFiles(files), filename);
  expect(response.status).toBe(201);
  await waitForJob(fixture.client, response.body.job.id);
  return response.body.snapshot;
}

export async function waitForJob(client, jobId) {
  await expect.poll(async () => {
    const { body } = await client.get("/job/" + jobId).query({ summary: "true" });
    return body.job?.status;
  }, { timeout: 180_000 }).toBe("SUCCESS");
}

export function projectFixture(tag) {
  const fixture = {
    async start({ files, filename, name, user, userOptions } = {}) {
      fixture.user = user ?? await createTestUser(tag, userOptions);
      fixture.client = projectApi(fixture.user);
      fixture.project = await createTestProject(fixture.user, tag, name);
      if (files) fixture.snapshot = await addSnapshot(fixture, files, filename);
      return fixture;
    },
    async dispose() {
      if (fixture.project) await cleanupProject(fixture.user, fixture.project.id);
    },
  };
  return fixture;
}

export async function seedJob(fixture, data) {
  const db = await getDb();
  return db.job.create({ data: {
    projectId: fixture.project.id, snapshotId: fixture.snapshot?.id,
    userId: fixture.user.userId, ...data,
  } });
}

export async function seedNotifications(user, entries) {
  const db = await getDb();
  const where = { userId: user.userId };
  await db.notification.deleteMany({ where });
  await db.notification.createMany({
    data: entries.map((entry, index) => ({
      ...where, type: "SYSTEM",
      createdAt: new Date(Date.UTC(2026, 0, 2, 0, 0, -index)),
      ...entry,
    })),
  });
}
