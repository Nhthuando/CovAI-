import { beforeEach, expect, jest, test } from "@jest/globals";
import { mockGemini, withWorkspace } from "../../helpers/sprint3-jest.mjs";
import { webhookHeaders } from "../fixtures.mjs";
import { invoke, push, request, webhookDb } from "./webhook-fixtures.mjs";

mockGemini();
process.env.COVAI_WORKER_ENABLED = "false";
const db = webhookDb();
const realJobs = await import("../../../server/src/services/job.service.js");
const createAnalysisJob = jest.fn();
jest.unstable_mockModule("../../../server/src/services/job.service.js", () => ({
  ...realJobs, createAnalysisJob,
}));
const realWebhook = await import("../../../server/src/services/webhook.service.js");
const verify = jest.fn(realWebhook.verifyGithubWebhookSignature);
jest.unstable_mockModule("../../../server/src/services/webhook.service.js", () => ({
  ...realWebhook, verifyGithubWebhookSignature: verify,
}));
const { handleGithubWebhook } = await import("../../../server/src/controllers/webhook.controller.js");
const { webhookService, normalizeWebhookRepoUrl, verifyGithubWebhookSignature } = realWebhook;
const { GitHubCloneService } = await import("../../../server/src/services/githubClone.service.js");

const secret = "fixture-webhook-secret";
const sha = "0123456789abcdef0123456789abcdef01234567";
const fixturePush = push("acme", "demo", sha);

beforeEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
  db.project.findMany.mockResolvedValue([{ id: "demo", repoUrl: "https://github.com/acme/demo", defaultBranch: "main" }]);
  db.projectSnapshot.findFirst.mockResolvedValue(null);
  db.user.findUnique.mockResolvedValue(null);
});

test("TC_WPR_03 rejects a tracked push when the owner has no GitHub token", async () => {
  await expect(webhookService.handleGithubPushEvent(fixturePush, "owner-1"))
    .rejects.toMatchObject({ statusCode: 400, message: "User GitHub token not available" });
});

test("TC_WPR_04 normalizes webhook repository URLs", () => {
  const cases = [
    [" HTTPS://GitHub.com/Acme/Demo.GIT/ ", "https://github.com/acme/demo"],
    ["https://github.com/acme/demo-v2", "https://github.com/acme/demo-v2"],
    ["git@github.com:Acme/Demo.git", "git@github.com:acme/demo"],
  ];
  expect(cases.map(([url]) => normalizeWebhookRepoUrl(url))).toEqual(cases.map(([, expected]) => expected));
});

const signedBody = '{ "name": "demo" }';
const signature = webhookHeaders(signedBody, secret, "push")["X-Hub-Signature-256"];

test("TC_WPR_05 verifies the HMAC over the original UTF-8 body", () => {
  expect(verifyGithubWebhookSignature(Buffer.from(signedBody), signature, secret)).toBe(true);
});

test("TC_WPR_06 rejects malformed signatures and changes to the exact request bytes", () => {
  const body = '{"name":"demo"}';
  const valid = webhookHeaders(body, secret, "push")["X-Hub-Signature-256"];
  const wrongHex = valid[7] === "a" ? "b" : "a";
  const variants = [
    [body, "sha1=deadbeef"], [body, "sha256=deadbeef"],
    [body, "sha256=" + wrongHex + valid.slice(8)], [body + " ", valid],
  ];
  expect(variants.map(([body, value]) => verifyGithubWebhookSignature(body, value, secret)))
    .toEqual(variants.map(() => false));
});

test("TC_WPR_08 responds 401 when signature verification fails", async () => {
  db.user.findFirst.mockResolvedValue({ id: "owner-1" });
  db.project.findFirst.mockResolvedValue({ id: "demo", webhookSecretEnc: "encrypted" });
  jest.spyOn(webhookService, "decryptWebhookSecret").mockReturnValue(secret);
  verify.mockReturnValueOnce(false);
  expect(await invoke(handleGithubWebhook, request(fixturePush, secret)))
    .toEqual([401, { error: "Invalid webhook signature" }]);
});

test("TC_WPR_09 acknowledges a signed ping", async () => {
  const req = request({ zen: "Keep it simple", hook_id: 42 }, secret, "ping");
  expect(await invoke(handleGithubWebhook, req)).toEqual([200, { message: "Event type not handled" }]);
});

test("TC_WPR_10 schedules analysis for the newly activated snapshot", async () => {
  await withWorkspace({ "index.js": "module.exports = 1;" }, async (localPath) => {
    db.user.findUnique.mockResolvedValue({ githubAccessTokenEnc: "fixture-token" });
    jest.spyOn(GitHubCloneService, "cloneRepository").mockResolvedValue({ localPath, commitSha: sha });
    db.projectSnapshot.create.mockResolvedValue({ id: "snap-new", rootDir: localPath, storagePath: localPath });
    db.project.update.mockResolvedValue({ id: "demo" });
    await webhookService.handleGithubPushEvent(fixturePush, "owner-1");
    const active = db.project.update.mock.lastCall?.[0].data.activeSnapshotId;
    expect(active).toBe("snap-new");
    expect(createAnalysisJob).toHaveBeenCalledWith(expect.objectContaining({ snapshotId: active }));
  });
}, 240_000);

test("TC_WPR_11 ignores a push on an untracked branch", async () => {
  db.project.findMany.mockImplementation(async ({ where }) =>
    where.webhookBranch === "main" ? [{ id: "demo", repoUrl: fixturePush.repository.html_url }] : []);
  await expect(webhookService.handleGithubPushEvent(push("acme", "demo", sha, "develop"), "owner-1"))
    .resolves.toBeNull();
});

test("TC_WPR_12 returns the already recorded snapshot for the same commit", async () => {
  const snapshot = { id: "snap-existing", createdAt: new Date("2026-01-01T00:00:00Z") };
  db.projectSnapshot.findFirst.mockResolvedValue(snapshot);
  await expect(webhookService.handleGithubPushEvent(fixturePush, "owner-1")).resolves.toEqual(snapshot);
});

test("TC_WPR_22 requires the signature header", async () => {
  expect(await invoke(handleGithubWebhook, { headers: { "x-github-event": "push" } }))
    .toEqual([400, { error: "Missing webhook signature" }]);
});
