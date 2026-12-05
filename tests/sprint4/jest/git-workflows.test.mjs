import { afterAll, beforeAll, expect, jest, test } from "@jest/globals";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { disconnectDb, getDb } from "../../helpers/db.mjs";
import { mockGemini } from "../../helpers/sprint3-jest.mjs";
import { projectFixture, seedJob } from "../fixtures.mjs";

mockGemini();
process.env.COVAI_WORKER_ENABLED = "false";
const credentialsPath = "../../../server/src/services/gitCredentialHelper.service.js";
const credentials = await import(credentialsPath);
const resolveToken = jest.fn().mockResolvedValue({ token: "fixture-token", scopes: ["repo"] });
jest.unstable_mockModule(credentialsPath, () => ({
  ...credentials, resolveActingUserGithubToken: resolveToken,
}));
const { GitHubPlatformService } = await import("../../../server/src/services/githubPlatform.service.js");
const { GitService } = await import("../../../server/src/services/git.service.js");
const { processGitRemoteJob } = await import("../../../server/src/services/gitJob.service.js");
const { snapshotWorkspaceRoot } = await import("../../../server/src/utils/snapshotWorkspace.js");
const exec = promisify(execFile);
const fixture = projectFixture("s4-git-workflow");

beforeAll(() => fixture.start({ files: { "index.js": "module.exports = 1;" } }), 240_000);
afterAll(async () => {
  try {
    await fixture.dispose();
  } finally {
    await disconnectDb();
  }
}, 240_000);

const repo = "https://github.com/acme/demo";
const branch = "covai/tests-wpr";
const pr = { title: "Add calculator tests", head: branch, base: "main" };

test("TC_WPR_13 creates the requested branch in the fixture Git workspace", async () => {
  const db = await getDb();
  const snapshot = await db.projectSnapshot.findUnique({ where: { id: fixture.snapshot.id } });
  const cwd = snapshotWorkspaceRoot(snapshot);
  const git = (...args) => exec("git", args, { cwd });
  await git("init", "-b", "main");
  await git("add", "index.js");
  await git("-c", "user.name=QA Fixture", "-c", "user.email=qa@example.test", "commit", "-m", "Fixture");
  await GitService.checkout(fixture.project.id, fixture.user.userId, {
    branch, fromRef: "main", createNew: true,
  });
  expect((await git("branch", "--show-current")).stdout.trim()).toBe(branch);
}, 240_000);

test("TC_WPR_14 returns the browser URL from a mocked GitHub PR response", async () => {
  const htmlUrl = repo + "/pull/101";
  const fetchImpl = jest.fn().mockResolvedValue(Response.json({ number: 101, html_url: htmlUrl }, { status: 201 }));
  const result = await GitHubPlatformService.createPullRequest("owner-1", repo, pr, { fetchImpl });
  expect(result.htmlUrl).toBe(htmlUrl);
});

test("TC_WPR_16 maps all five mocked upstream PR error status codes", async () => {
  for (const [upstream, statusCode] of [[401, 401], [403, 403], [404, 404], [422, 422], [429, 502]]) {
    const fetchImpl = jest.fn(async () => Response.json({ message: "Fixture error" }, { status: upstream }));
    await expect(GitHubPlatformService.createPullRequest("owner-1", repo, pr, { fetchImpl }))
      .rejects.toMatchObject({ statusCode });
  }
});

test("TC_WPR_17 persists FAILED when the remote push rejects", async () => {
  const db = await getDb();
  const job = await seedJob(fixture, { type: "GIT_PUSH", status: "QUEUED" });
  const push = jest.spyOn(GitService, "push").mockRejectedValue(new Error("Push rejected"));
  try {
    await processGitRemoteJob("GIT_PUSH", job.id).catch(() => {});
    expect((await db.job.findUnique({ where: { id: job.id } })).status).toBe("FAILED");
  } finally {
    push.mockRestore();
  }
}, 240_000);
