import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, expect, test } from "@jest/globals";
import { api, authHeader } from "../../helpers/api.mjs";
import { disconnectDb, getDb, readServerEnv } from "../../helpers/db.mjs";
import { createTestProject, createTestUser } from "../../helpers/fixtures.mjs";

const expressUrl = "https://github.com/expressjs/express";
const urlImport = (id) => `/github/projects/${id}/import-github-url`;
const repoImport = (id) => `/github/projects/${id}/import-github-repo`;
const projectImport = (id) => `/projects/${id}/import-github`;

afterAll(disconnectDb);

async function createPendingLink({ email, userId }) {
  const db = await getDb();
  const linkToken = randomBytes(32).toString("hex");
  await db.githubPendingLink.create({
    data: {
      tokenHash: createHash("sha256").update(linkToken).digest("hex"),
      userId,
      email,
      githubUserId: randomUUID(),
      githubAccessTokenEnc: "qa-placeholder-never-used",
      expiresAt: new Date(Date.now() + 10 * 60_000),
    },
  });
  return linkToken;
}

async function githubFixtureHeaders({ userId, email, name }) {
  await getDb();
  const serverEnv = readServerEnv();
  for (const key of ["JWT_SECRET", "JWT_REFRESH_SECRET", "JWT_ACCESS_EXPIRES_IN", "JWT_REFRESH_EXPIRES_IN"]) {
    if (!process.env[key] && serverEnv[key]) process.env[key] = serverEnv[key];
  }
  if (!process.env.JWT_SECRET) {
    throw new Error("The GitHub session fixture needs the dev API's JWT_SECRET.");
  }

  const { issueSessionTokensForUser } = await import("../../../server/src/services/auth.service.js");
  const { accessToken } = await issueSessionTokensForUser(
    { id: userId, email, name },
    {},
    { authProvider: "github" },
  );
  return authHeader(accessToken);
}

test("TC_GH_01 importing a public GitHub URL queues an INGEST job that produces a snapshot", async () => {
  const user = await createTestUser("gh01");
  const project = await createTestProject(user, "gh01");
  const response = await api().post(urlImport(project.id)).set(authHeader(user.accessToken))
    .send({ url: expressUrl });

  expect([200, 202]).toContain(response.status);
  if (response.status === 200) {
    expect(response.body.snapshotId).toMatch(/\S/);
    return;
  }

  const jobId = response.body?.jobId || response.body?.data?.job?.id;
  expect(jobId).toMatch(/\S/);

  let finalJob = null;
  for (let attempt = 0; attempt < 60; attempt++) {
    const jobRes = await api().get(`/jobs/${jobId}`).set(authHeader(user.accessToken));
    expect(jobRes.status).toBe(200);
    finalJob = jobRes.body?.data?.job || jobRes.body?.job || jobRes.body;
    if (["SUCCESS", "FAILED", "CANCELED"].includes(finalJob?.status)) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }

  expect(finalJob?.status).toBe("SUCCESS");
  expect(finalJob?.snapshotId).toMatch(/\S/);
});

// MANUAL: Authorize a GitHub fixture account whose linked token can read its private repository, then import its URL.
test.skip("TC_GH_07 URL import rejects a private GitHub repository", () => {});

test("TC_GH_08 the OAuth URL contains the parameters for each requested mode", async () => {
  const clientId = process.env.GITHUB_CLIENT_ID || readServerEnv().GITHUB_CLIENT_ID;
  expect(clientId).toBeTruthy();

  for (const mode of ["login", "connect"]) {
    const response = await api().get("/auth/github/url").query({ mode });
    expect(response.status).toBe(200);
    const url = new URL(response.body.url);
    expect(url.origin + url.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(url.searchParams.get("client_id")).toBe(clientId);
    expect(url.searchParams.get("redirect_uri")).toMatch(/\/auth\/github\/callback$/);
    expect(url.searchParams.get("scope")).toBe("repo read:user user:email");
    expect(url.searchParams.get("state")).toMatch(new RegExp(`^${mode}\\.`));
  }
});

test("TC_GH_09 link confirmation rejects an incorrect local password", async () => {
  const user = await createTestUser("gh09");
  const linkToken = await createPendingLink(user);
  const response = await api().post("/auth/github/confirm-link")
    .send({ linkToken, password: "WrongPass123!" });

  expect(response.status).toBe(401);
  expect(response.body.message)
    .toBe("Incorrect password. Please enter the local password for your existing CovAI account.");
});

test("TC_GH_10 a cancelled link token cannot be confirmed", async () => {
  const user = await createTestUser("gh10");
  const linkToken = await createPendingLink(user);
  const cancelled = await api().post("/auth/github/cancel-link").send({ linkToken });
  expect(cancelled.status).toBe(200);

  const response = await api().post("/auth/github/confirm-link").send({ linkToken, password: user.password });
  expect(response.status).toBe(400);
  expect(response.body.code).toBe("INVALID_LINK_TOKEN");
});

test("TC_GH_11 OAuth completion rejects state without the cookie", async () => {
  const { accessToken } = await createTestUser("gh11");
  const requests = [
    api().get("/auth/github/callback").query({ code: "fixture-code", state: "login.fixture" }),
    api().post("/auth/github/connect").set(authHeader(accessToken))
      .send({ code: "fixture-code", state: "connect.fixture" }),
  ];

  for (const request of requests) {
    const response = await request;
    expect(response.status).toBe(400);
    expect(response.body.message)
      .toBe("Invalid or expired OAuth session state. Please try signing in with GitHub again.");
  }
});

// MANUAL: Link a real GitHub token with access to private-js-fixture and verify the repository is listed as private.
test.skip("TC_GH_12 the linked repository endpoint lists the private fixture", () => {});

test("TC_GH_13 protected GitHub endpoints reject requests without a bearer token", async () => {
  const id = "qa-fixture-project";
  const requests = [
    api().get("/auth/github/repositories"),
    ...["/auth/github/connect", urlImport(id), repoImport(id), projectImport(id)]
      .map((path) => api().post(path).send({})),
  ];

  for (const request of requests) {
    const response = await request;
    expect(response.status).toBe(401);
    expect(response.body.message).toBe("Token not found!");
  }
});

test("TC_GH_14 a project Viewer cannot import a GitHub repository", async () => {
  const owner = await createTestUser("gh14-owner");
  const viewer = await createTestUser("gh14-viewer");
  const project = await createTestProject(owner, "gh14");
  const db = await getDb();
  await db.projectMember.create({
    data: { projectId: project.id, userId: viewer.userId, role: "VIEWER" },
  });
  const response = await api().post(urlImport(project.id)).set(await githubFixtureHeaders(viewer))
    .send({ url: expressUrl });

  expect(response.status).toBe(403);
  expect(response.body.message).toBe("Your role does not allow this action");
});

test("TC_GH_15 import endpoints return their input validation errors", async () => {
  const user = await createTestUser("gh15");
  const project = await createTestProject(user, "gh15");
  const headers = await githubFixtureHeaders(user);

  const fixtures = [
    [urlImport(project.id), {}, "Invalid repository URL provided."],
    [urlImport(project.id), { url: "https://gitlab.com/owner/repo" }, "Invalid GitHub URL format."],
    [repoImport(project.id), { owner: "expressjs" }, "Invalid repository information provided. Please provide owner and repo."],
    [projectImport(project.id), { repo: "express" }, "Owner and repo are required"],
  ];
  for (const [path, body, message] of fixtures) {
    const response = await api().post(path).set(headers).send(body);
    expect(response.status).toBe(400);
    expect(response.body.message).toBe(message);
  }
});

// MANUAL: Import snapshot-js-fixture with a linked GitHub token that can read the repository.
test.skip("TC_GH_16 project import creates a GitHub snapshot", () => {});

// MANUAL: Use a linked GitHub token to import the same fixture repository twice without changing its head.
test.skip("TC_GH_17 importing an unchanged commit rejects the duplicate snapshot", () => {});
