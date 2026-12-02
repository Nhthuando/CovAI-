import { afterAll, beforeAll, expect, test } from "@jest/globals";
import { createRequire } from "node:module";
import supertest from "supertest";
import { disconnectDb, getDb, readServerEnv } from "../../helpers/db.mjs";
import { addProjectMember, projectApi } from "../../helpers/project.mjs";
import { projectFixture } from "../fixtures.mjs";

const jwt = createRequire(new URL("../../../server/package.json", import.meta.url))("jsonwebtoken");
const fixture = projectFixture("s4-webhook-workflow");
const unlinked = projectFixture("s4-webhook-unlinked");
let editor, db;

function githubApi(user) {
  const accessToken = jwt.sign({
    userId: user.userId, userName: user.name, userEmail: user.email, authProvider: "github",
  }, process.env.JWT_SECRET || readServerEnv().JWT_SECRET, { expiresIn: "15m" });
  // The test account has no upstream credential. Even a validation regression cannot create a PR.
  return projectApi({ ...user, accessToken });
}

beforeAll(async () => {
  await fixture.start();
  editor = await addProjectMember(fixture.project, "EDITOR", "s4-webhook-editor");
  db = await getDb();
  await db.project.update({
    where: { id: fixture.project.id },
    data: { repoUrl: "https://github.com/qa-auto-fixtures/" + fixture.project.id, defaultBranch: "main" },
  });
  await unlinked.start({ user: fixture.user, files: { "index.js": "module.exports = 1;" } });
}, 300_000);

afterAll(async () => {
  try {
    await fixture.dispose();
    await unlinked.dispose();
  } finally {
    await disconnectDb();
  }
}, 300_000);

const path = (action) => "/webhook/" + action;
const config = () => path("config/" + fixture.project.id);
const enable = () => fixture.client.post(path("enable")).send({ projectId: fixture.project.id, branch: "main" });
const pulls = "/git/github/pulls";
const pr = () => ({ projectId: fixture.project.id, title: "Add calculator tests", head: "covai/tests-wpr", base: "main" });

test("TC_WPR_01 configuration omits the issued webhook secret and encrypted field", async () => {
  const enabled = await enable();
  expect(enabled.body.secret).toEqual(expect.any(String));
  const response = await fixture.client.get(config());
  expect(response.status).toBe(200);
  expect(JSON.stringify(response.body.config)).not.toContain(enabled.body.secret);
  expect(response.body.config).not.toHaveProperty("webhookSecretEnc");
});

test("TC_WPR_02 stores both of the supplied branch strings", async () => {
  await enable();
  for (const branch of ["develop", "bad branch name"]) {
    const response = await fixture.client.post(path("update-branch")).send({ projectId: fixture.project.id, branch });
    expect(response.status).toBe(200);
    expect(response.body.project?.webhookBranch).toBe(branch);
  }
});

test("TC_WPR_07 rejects malformed webhook JSON", async () => {
  const response = await supertest(new URL(process.env.API_URL).origin).post("/webhook/github")
    .type("application/json").send("{bad_json");
  expect(response.status).toBe(400);
});

test("TC_WPR_15 forbids PR creation for an Editor", async () => {
  const response = await githubApi(editor).post(pulls).send(pr());
  expect(response.status).toBe(403);
  expect(response.body.message).toBe("Your role does not allow this action");
});

test("TC_WPR_18 rotates the setup secret on re-enable", async () => {
  const first = (await enable()).body.secret;
  const second = (await enable()).body.secret;
  expect(first).toEqual(expect.any(String));
  expect(second).toEqual(expect.any(String));
  expect(second).not.toBe(first);
});

test("TC_WPR_19 clears the persisted encrypted secret on disable", async () => {
  expect((await enable()).status).toBe(200);
  await fixture.client.post(path("disable")).send({ projectId: fixture.project.id });
  const project = await db.project.findUnique({ where: { id: fixture.project.id } });
  expect(project.webhookSecretEnc).toBeNull();
});

test("TC_WPR_20 validates required fields for each webhook configuration write", async () => {
  const cases = [
    ["enable", {}, "projectId is required"], ["disable", {}, "projectId is required"],
    ["update-branch", { projectId: fixture.project.id }, "projectId and branch are required"],
    ["update-branch", { branch: "develop" }, "projectId and branch are required"],
  ];
  for (const [action, body, message] of cases) {
    const response = await fixture.client.post(path(action)).send(body);
    expect([response.status, response.body.error]).toEqual([400, message]);
  }
});

test("TC_WPR_21 returns 404 when a project Editor reads webhook config", async () => {
  const response = await projectApi(editor).get(config());
  expect(response.status).toBe(404);
  expect(response.body.error).toBe("Project not found or unauthorized");
});

test("TC_WPR_23 validates every invalid PR payload without calling GitHub", async () => {
  const variants = [
    ["title", undefined], ["title", " "], ["title", "a".repeat(257)],
    ["head", undefined], ["head", " "], ["head", "a".repeat(201)],
    ["base", " "], ["base", "a".repeat(201)], ["body", "a".repeat(10001)], ["draft", "false"],
  ];
  const client = githubApi(fixture.user);
  const responses = await Promise.all(variants.map(([field, value]) => client.post(pulls).send({ ...pr(), [field]: value })));
  expect(responses.map(({ status, body }) => [status, body.code])).toEqual(variants.map(() => [400, "VALIDATION_ERROR"]));
});

test("TC_WPR_24 rejects remediation preview for PR number zero", async () => {
  const response = await githubApi(fixture.user).get(pulls + "/0/remediation-preview")
    .query({ projectId: fixture.project.id });
  expect(response.status).toBe(400);
  expect(response.body.message).toBe("Invalid Pull Request number");
});

test("TC_WPR_25 rejects commit checks for an unlinked repository", async () => {
  const response = await githubApi(unlinked.user).get("/git/github/checks")
    .query({ projectId: unlinked.project.id, ref: "main" });
  expect(response.status).toBe(400);
  expect(response.body.code).toBe("GIT_REMOTE_MISSING");
});
