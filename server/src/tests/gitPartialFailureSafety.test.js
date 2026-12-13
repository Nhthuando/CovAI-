import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { ServiceError } from "../utils/serviceError.js";
import { encrypt } from "../utils/crypto.js";
import { GIT_ERROR_CODES } from "../../../shared/gitProtocol.js";

const mockProjectFindFirst = jest.fn();
const mockSnapshotFindFirst = jest.fn();
const mockUserFindUnique = jest.fn();

await jest.unstable_mockModule("../config/prisma.js", () => ({
  default: {
    project: {
      findFirst: mockProjectFindFirst,
      update: jest.fn(async () => ({})),
    },
    projectSnapshot: {
      findFirst: mockSnapshotFindFirst,
      findMany: jest.fn(async () => []),
      update: jest.fn(async () => ({})),
    },
    user: {
      findUnique: mockUserFindUnique,
    },
    editorDocument: {
      findMany: jest.fn(async () => []),
    },
  },
}));
await jest.unstable_mockModule("../services/queue.service.js", () => ({
  QUEUE_NAME: "covai-jobs-test",
  isJobActivelyExecuting: jest.fn(() => false),
  jobQueue: {},
  getSystemEvidenceRedis: jest.fn(() => null),
  flowProducer: {},
  executeJobDirectly: jest.fn(async () => {}),
  getQueueRuntimeTelemetry: jest.fn(() => ({})),
  addJobToQueue: jest.fn(async () => {}),
  ensureQueuedJobDelivery: jest.fn(async () => {}),
  removeQueuedJob: jest.fn(async () => {}),
  waitForJobDeliveryToFinish: jest.fn(async () => {}),
  addSupertestCoveragePipeline: jest.fn(async () => {}),
}));
await jest.unstable_mockModule("../services/projectSubscription.service.js", () => ({
  deliverScopedProjectTransport: jest.fn(async () => {}),
}));

const { GitService, invalidateGitRepoCache } = await import("../services/git.service.js");

describe("Task 3: Destructive partial failure safety", () => {
  const origEncKey = process.env.ENCRYPTION_KEY;
  let repoRoot;
  const projectId = "proj-partial-safety-1";
  const userId = "user-A";
  const repoUrl = "https://github.com/ownerB/public-repo";

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || "0123456789abcdef".repeat(4);
  });

  afterAll(() => {
    if (origEncKey === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = origEncKey;
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "covai-partial-safe-"));
    await GitService.runCommand(repoRoot, ["init", "-b", "main"]).catch(async () => {
      await GitService.runCommand(repoRoot, ["init"]);
    });
    await GitService.runCommand(repoRoot, ["config", "user.name", "Alice"]);
    await GitService.runCommand(repoRoot, ["config", "user.email", "alice@example.com"]);
    await GitService.runCommand(repoRoot, ["config", "commit.gpgsign", "false"]);
    fs.writeFileSync(path.join(repoRoot, "index.js"), "export const a = 1;\n", "utf8");
    await GitService.runCommand(repoRoot, ["add", "."]);
    await GitService.runCommand(repoRoot, ["commit", "-m", "chore: initial commit"]);

    mockProjectFindFirst.mockResolvedValue({
      id: projectId,
      ownerId: userId,
      repoUrl,
      defaultBranch: "main",
      activeSnapshotId: "snap-1",
      activeVcsBranchId: null,
      workspaceRevision: 1,
      members: [],
    });
    mockSnapshotFindFirst.mockResolvedValue({
      id: "snap-1",
      projectId,
      source: "GITHUB",
      rootDir: repoRoot,
      storagePath: repoRoot,
      casMaterialized: false,
    });
    mockUserFindUnique.mockResolvedValue({
      id: userId,
      name: "Alice",
      email: "alice@example.com",
      githubLogin: "alice",
      githubAccessTokenEnc: encrypt("gho_alice_token_12345"),
      githubOAuthScopes: "repo,read:user,user:email",
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    invalidateGitRepoCache(repoRoot);
    if (repoRoot && fs.existsSync(repoRoot)) {
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  function mockRemotePush403() {
    const origRun = GitService.runCommand.bind(GitService);
    return jest.spyOn(GitService, "runCommand").mockImplementation(async (dir, args, opts) => {
      if (Array.isArray(args) && args[0] === "push") {
        throw new ServiceError(
          "remote: Permission to ownerB/public-repo.git denied to alice.",
          500,
          "GIT_COMMAND_FAILED",
        );
      }
      return origRun(dir, args, opts);
    });
  }

  it("preserves local branch when deleteRemote=true push fails with 403", async () => {
    await GitService.createBranch(projectId, userId, { branch: "feature-a" });
    const spy = mockRemotePush403();

    await expect(
      GitService.deleteBranch(projectId, userId, "feature-a", {
        force: true,
        deleteRemote: true,
      }),
    ).rejects.toMatchObject({
      statusCode: 403,
      code: GIT_ERROR_CODES.GIT_REPO_READ_ONLY,
    });

    spy.mockRestore();
    const { stdout: branchOut } = await GitService.runCommand(repoRoot, ["branch", "--list", "feature-a"]);
    expect(branchOut).toContain("feature-a");
  });

  it("preserves local tag when deleteRemote=true push fails with 403", async () => {
    await GitService.createTag(projectId, userId, { name: "v1.0.0" });
    const spy = mockRemotePush403();

    await expect(
      GitService.deleteTag(projectId, userId, "v1.0.0", { deleteRemote: true }),
    ).rejects.toMatchObject({
      statusCode: 403,
      code: GIT_ERROR_CODES.GIT_REPO_READ_ONLY,
    });

    spy.mockRestore();
    const { stdout: tagOut } = await GitService.runCommand(repoRoot, ["tag", "-l"]);
    expect(tagOut).toContain("v1.0.0");
  });

  it("reports localTagCreated and tags metadata when createTag with pushAfter=true fails push", async () => {
    const spy = mockRemotePush403();

    let caught;
    try {
      await GitService.createTag(projectId, userId, {
        name: "v2.0.0",
        message: "release 2",
        pushAfter: true,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ServiceError);
    expect(caught.statusCode).toBe(403);
    expect(caught.code).toBe(GIT_ERROR_CODES.GIT_REPO_READ_ONLY);
    expect(caught.details?.localTagCreated).toBe(true);
    expect(caught.details?.name).toBe("v2.0.0");
    expect(caught.details?.tags?.map((t) => t.name)).toContain("v2.0.0");

    spy.mockRestore();
    const { stdout: tagOut } = await GitService.runCommand(repoRoot, ["tag", "-l"]);
    expect(tagOut).toContain("v2.0.0");
  });

  it("reports committedLocally, commitSha, and clean status when commit with pushAfter=true fails push", async () => {
    fs.writeFileSync(path.join(repoRoot, "feature.js"), "export const b = 2;\n", "utf8");
    const spy = mockRemotePush403();

    let caught;
    try {
      await GitService.commit(projectId, userId, {
        message: "feat: local ok",
        stageAll: true,
        pushAfter: true,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ServiceError);
    expect(caught.statusCode).toBe(403);
    expect(caught.code).toBe(GIT_ERROR_CODES.GIT_REPO_READ_ONLY);
    expect(caught.details?.committedLocally).toBe(true);
    expect(caught.details?.commitSha).toMatch(/^[a-f0-9]{40}$/i);
    expect(caught.details?.status?.clean).toBe(true);

    spy.mockRestore();
    const { stdout: logOut } = await GitService.runCommand(repoRoot, ["log", "-n", "1", "--oneline"]);
    expect(logOut).toContain("feat: local ok");
  });
});
