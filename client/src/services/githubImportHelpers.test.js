import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeGithubRepoUrlForMatch,
  resolveImportProjectTarget,
} from "./githubImportHelpers.js";

function makeConflictError() {
  const err = new Error("Project already exists");
  err.status = 409;
  return err;
}

test("normalizeGithubRepoUrlForMatch normalizes credentials, .git suffix, trailing slash, and case", () => {
  assert.equal(
    normalizeGithubRepoUrlForMatch("https://x-access-token:tok@github.com/OwnerB/My-App.git/"),
    "https://github.com/ownerb/my-app",
  );
  assert.equal(
    normalizeGithubRepoUrlForMatch("https://github.com/ownerB/my-app"),
    "https://github.com/ownerb/my-app",
  );
  assert.equal(normalizeGithubRepoUrlForMatch("https://gitlab.com/a/b"), "");
});

test("resolveImportProjectTarget creates project directly when no name collision exists", async () => {
  const calls = [];
  const res = await resolveImportProjectTarget({
    createProject: async (payload) => {
      calls.push(payload);
      return { data: { id: "proj-new-1" } };
    },
    getProjects: async () => {
      throw new Error("Should not fetch projects when createProject succeeds");
    },
    currentUserId: "user-A",
    owner: "ownerB",
    repoName: "my-app",
    repoUrl: "https://github.com/ownerB/my-app",
  });

  assert.deepEqual(res, {
    projectId: "proj-new-1",
    createdNewProject: true,
    reusedExisting: false,
    resolvedName: "my-app",
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "my-app");
});

test("resolveImportProjectTarget disambiguates when A already owns a different repo with same name", async () => {
  const createdCalls = [];
  const res = await resolveImportProjectTarget({
    createProject: async (payload) => {
      createdCalls.push(payload);
      if (payload.name === "my-app") throw makeConflictError();
      return { data: { id: "proj-b-1" } };
    },
    getProjects: async () => ({
      projects: [
        {
          id: "proj-a-1",
          ownerId: "user-A",
          isOwner: true,
          name: "my-app",
          repoUrl: "https://github.com/userA/my-app",
        },
      ],
    }),
    currentUserId: "user-A",
    owner: "ownerB",
    repoName: "my-app",
    repoUrl: "https://github.com/ownerB/my-app",
  });

  assert.deepEqual(res, {
    projectId: "proj-b-1",
    createdNewProject: true,
    reusedExisting: false,
    resolvedName: "ownerB-my-app",
  });
  assert.deepEqual(
    createdCalls.map((c) => c.name),
    ["my-app", "ownerB-my-app"],
  );
});

test("resolveImportProjectTarget ignores invited EDITOR/VIEWER projects with matching name", async () => {
  const createdCalls = [];
  const res = await resolveImportProjectTarget({
    createProject: async (payload) => {
      createdCalls.push(payload);
      if (payload.name === "my-app") throw makeConflictError();
      return { data: { id: "proj-a-new" } };
    },
    getProjects: async () => ({
      projects: [
        {
          id: "proj-invited-1",
          ownerId: "user-B",
          isOwner: false,
          name: "my-app",
          repoUrl: "https://github.com/ownerB/my-app",
        },
      ],
    }),
    currentUserId: "user-A",
    owner: "ownerB",
    repoName: "my-app",
    repoUrl: "https://github.com/ownerB/my-app",
  });

  assert.equal(res.projectId, "proj-a-new");
  assert.equal(res.createdNewProject, true);
  assert.equal(res.reusedExisting, false);
  assert.equal(res.resolvedName, "ownerB-my-app");
});

test("resolveImportProjectTarget reuses owned project when normalized repoUrl matches", async () => {
  const res = await resolveImportProjectTarget({
    createProject: async () => {
      throw makeConflictError();
    },
    getProjects: async () => ({
      projects: [
        {
          id: "proj-owned-same",
          ownerId: "user-A",
          isOwner: true,
          name: "my-app",
          repoUrl: "https://github.com/ownerB/my-app",
        },
      ],
    }),
    currentUserId: "user-A",
    owner: "ownerB",
    repoName: "my-app",
    repoUrl: "https://github.com/ownerb/my-app.git/",
  });

  assert.deepEqual(res, {
    projectId: "proj-owned-same",
    createdNewProject: false,
    reusedExisting: true,
    resolvedName: "my-app",
  });
});

test("resolveImportProjectTarget handles chained collisions by appending numeric suffix", async () => {
  const createdCalls = [];
  const res = await resolveImportProjectTarget({
    createProject: async (payload) => {
      createdCalls.push(payload);
      if (payload.name === "my-app") throw makeConflictError();
      return { data: { id: "proj-b-2" } };
    },
    getProjects: async () => ({
      projects: [
        {
          id: "proj-a-1",
          ownerId: "user-A",
          isOwner: true,
          name: "my-app",
          repoUrl: "https://github.com/userA/my-app",
        },
        {
          id: "proj-b-old",
          ownerId: "user-A",
          isOwner: true,
          name: "ownerB-my-app",
          repoUrl: null,
        },
      ],
    }),
    currentUserId: "user-A",
    owner: "ownerB",
    repoName: "my-app",
    repoUrl: "https://github.com/ownerB/my-app",
  });

  assert.equal(res.projectId, "proj-b-2");
  assert.equal(res.resolvedName, "ownerB-my-app-2");
});
