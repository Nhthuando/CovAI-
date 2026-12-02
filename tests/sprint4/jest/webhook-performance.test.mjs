import { beforeEach, expect, jest, test } from "@jest/globals";
import { mockGemini } from "../../helpers/sprint3-jest.mjs";
import { invoke, push, request, webhookDb } from "./webhook-fixtures.mjs";
import { queueWorkerConfig } from "../../../server/src/utils/queueWorkerConfig.js";

mockGemini();
process.env.COVAI_WORKER_ENABLED = "false";
process.env.ENCRYPTION_KEY = "17".repeat(32);
const db = webhookDb();
const { handleGithubWebhook } = await import("../../../server/src/controllers/webhook.controller.js");
const { webhookService } = await import("../../../server/src/services/webhook.service.js");
const { recoverQueuedProjectOperations } = await import("../../../server/src/services/projectOperationRecovery.service.js");
const { encrypt } = await import("../../../server/src/utils/crypto.js");
const addJobToQueue = jest.fn();

beforeEach(() => {
  jest.restoreAllMocks();
  jest.resetAllMocks();
  db.user.findFirst.mockResolvedValue({ id: "u-1" });
  db.project.findFirst.mockImplementation(async () => ({
    id: "p-1", name: "demo", webhookSecretEnc: encrypt("test-secret"),
  }));
  db.project.findMany.mockResolvedValue([{ id: "p-1", repoUrl: "https://github.com/octocat/demo" }]);
});

test("TC_PERF_WH_01 accepts both concurrent signed pushes", async () => {
  jest.spyOn(webhookService, "handleGithubPushEvent")
    .mockImplementation(async ({ repository }) => {
      const id = repository.name === "demo-a" ? 1 : 2;
      return { snapshot: { id: "s-" + id }, job: { id: "j-" + id } };
    });
  const results = await Promise.all(["a", "b"].map((letter, index) => invoke(handleGithubWebhook,
    request(push("octocat", "demo-" + letter, letter.repeat(40)), "test-secret", "push", "d-" + (index + 1)))));
  expect(results.map(([status]) => status)).toEqual([200, 200]);
});

test("TC_PERF_WH_02 rejects a push signed with the wrong secret", async () => {
  const req = request({ repository: { owner: { login: "octocat" }, name: "demo" } }, "wrong-secret");
  expect(await invoke(handleGithubWebhook, req)).toEqual([401, { error: "Invalid webhook signature" }]);
});

test("TC_PERF_WH_03 concurrent commit replays do not create snapshots", async () => {
  db.projectSnapshot.findFirst.mockResolvedValue({ id: "snap-1" });
  const body = push("octocat", "demo", "a".repeat(40));
  await Promise.all([1, 2].map(() => webhookService.handleGithubPushEvent(body, "u-1")));
  expect(db.projectSnapshot.create).not.toHaveBeenCalled();
});

test("TC_PERF_WH_04 retries enqueue with the original analysis job ID", async () => {
  jest.unstable_mockModule("../../../server/src/services/queue.service.js", () => ({
    addJobToQueue, isJobActivelyExecuting: () => false,
  }));
  db.projectOperation.findMany.mockResolvedValue([{ id: "op-1", primaryJob: {
    id: "j-1", status: "QUEUED", type: "ANALYSIS",
  } }]);
  addJobToQueue.mockRejectedValueOnce(Object.assign(new Error("enqueue failed"), { code: "DEPENDENCY_UNAVAILABLE" }))
    .mockResolvedValueOnce(undefined);
  try {
    await recoverQueuedProjectOperations();
    await recoverQueuedProjectOperations();
    expect(addJobToQueue).toHaveBeenNthCalledWith(2, "ANALYSIS", "j-1");
  } finally {
    jest.unstable_unmockModule?.("../../../server/src/services/queue.service.js");
  }
}, 240_000);

test("TC_PERF_WH_06 rejects missing required webhook headers", async () => {
  expect(await invoke(handleGithubWebhook, { headers: { "x-github-event": "push" }, body: {} }))
    .toEqual([400, { error: "Missing webhook signature" }]);
  expect(await invoke(handleGithubWebhook, { headers: { "x-hub-signature-256": "sha256=00" }, body: {} }))
    .toEqual([400, { error: "Missing event type" }]);
});

test("TC_PERF_WH_07 rejects invalid push bodies", async () => {
  const headers = { "x-github-event": "push", "x-hub-signature-256": "sha256=00" };
  expect(await invoke(handleGithubWebhook, { headers, body: "bad" })).toEqual([400, { error: "Invalid payload" }]);
  expect(await invoke(handleGithubWebhook, { headers, body: { repository: { name: "demo" } } }))
    .toEqual([400, { error: "Invalid repository data" }]);
});

test("TC_PERF_WH_08 acknowledges a ping", async () => {
  const headers = { "x-github-event": "ping", "x-hub-signature-256": "sha256=00" };
  expect(await invoke(handleGithubWebhook, { headers, body: {} })).toEqual([200, { message: "Event type not handled" }]);
});

test("TC_PERF_WH_09 takes no action for an unconfigured branch", async () => {
  jest.spyOn(webhookService, "decryptWebhookSecret").mockReturnValue("test-secret");
  db.project.findFirst.mockResolvedValue({ id: "p-1", webhookSecretEnc: "encrypted" });
  db.project.findMany.mockResolvedValue([]);
  const req = request(push("octocat", "demo", "a".repeat(40), "feature"), "test-secret");
  expect(await invoke(handleGithubWebhook, req)).toEqual([200, { message: "Event processed but no action taken" }]);
});

test("TC_PERF_WH_11 enforces the worker concurrency range", () => {
  expect(queueWorkerConfig({}).concurrency).toBe(4);
  for (const value of ["1", "32"]) {
    expect(queueWorkerConfig({ COVAI_WORKER_CONCURRENCY: value }).concurrency).toBe(Number(value));
  }
  for (const value of ["0", "33", "1.5"]) {
    expect(() => queueWorkerConfig({ COVAI_WORKER_CONCURRENCY: value }))
      .toThrow("COVAI_WORKER_CONCURRENCY must be an integer from 1 to 32");
  }
});
