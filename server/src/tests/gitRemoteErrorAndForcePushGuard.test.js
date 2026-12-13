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

describe("Task 2: Remote Git error classification & protected-branch force-with-lease guard", () => {
  const origEncKey = process.env.ENCRYPTION_KEY;
  let repoRoot;
  const projectId = "proj-err-guard-1";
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
    repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "covai-err-guard-"));
    await GitService.runCommand(repoRoot, ["init", "-b", "main"]).catch(async () => {
      await GitService.runCommand(repoRoot, ["init"]);
    });
    await GitService.runCommand(repoRoot, ["config", "user.name", "Alice"]);
    await GitService.runCommand(repoRoot, ["config", "user.email", "alice@example.com"]);
    await GitService.runCommand(repoRoot, ["config", "commit.gpgsign", "false"]);
    fs.writeFileSync(path.join(repoRoot, "index.js"), "export const x = 1;\n", "utf8");
    await GitService.runCommand(repoRoot, ["add", "."]);
    await GitService.runCommand(repoRoot, ["commit", "-m", "chore: init"]);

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
      githubAccessTokenEnc: encrypt("gho_alice_test_token_12345"),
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

  it("classifies 403 read-only, 404 inaccessible, 401 auth failure, and 409 non-fast-forward", () => {
    const readOnly = GitService._classifyRemoteGitError(
      new ServiceError("remote: Permission to B/repo.git denied to A.\nfatal: unable to access", 500, "GIT_COMMAND_FAILED"),
    );
    expect(readOnly.statusCode).toBe(403);
    expect(readOnly.code).toBe(GIT_ERROR_CODES.GIT_REPO_READ_ONLY);

    const missing = GitService._classifyRemoteGitError(
      new ServiceError("fatal: repository 'https://github.com/B/deleted.git/' not found", 500, "GIT_COMMAND_FAILED"),
    );
    expect(missing.statusCode).toBe(404);
    expect(missing.code).toBe(GIT_ERROR_CODES.GIT_REMOTE_INACCESSIBLE);

    const auth = GitService._classifyRemoteGitError(
      new ServiceError("fatal: Authentication failed for 'https://github.com/A/repo.git/'", 500, "GIT_COMMAND_FAILED"),
    );
    expect(auth.statusCode).toBe(401);
    expect(auth.code).toBe(GIT_ERROR_CODES.GIT_AUTH_FAILED);

    const rejected = GitService._classifyRemoteGitError(
      new ServiceError("! [rejected] main -> main (non-fast-forward)", 500, "GIT_COMMAND_FAILED"),
    );
    expect(rejected.statusCode).toBe(409);
    expect(rejected.code).toBe(GIT_ERROR_CODES.GIT_PUSH_REJECTED);
  });

  it("blocks --force-with-lease on main, master, and custom project.defaultBranch while allowing feature branches", async () => {
    const origRun = GitService.runCommand.bind(GitService);
    const spy = jest.spyOn(GitService, "runCommand").mockImplementation(async (dir, args, opts) => {
      if (Array.isArray(args) && args[0] === "push") {
        return { stdout: "pushed", stderr: "" };
      }
      return origRun(dir, args, opts);
    });

    await expect(
      GitService.push(projectId, userId, { branch: "main", forceWithLease: true }),
    ).rejects.toMatchObject({ statusCode: 409, code: GIT_ERROR_CODES.PROTECTED_BRANCH });

    await expect(
      GitService.push(projectId, userId, { branch: "master", forceWithLease: true }),
    ).rejects.toMatchObject({ statusCode: 409, code: GIT_ERROR_CODES.PROTECTED_BRANCH });

    mockProjectFindFirst.mockResolvedValueOnce({
      id: projectId,
      ownerId: userId,
      repoUrl,
      defaultBranch: "develop",
      activeSnapshotId: "snap-1",
      activeVcsBranchId: null,
      workspaceRevision: 1,
      members: [],
    });
    await expect(
      GitService.push(projectId, userId, { branch: "develop", forceWithLease: true }),
    ).rejects.toMatchObject({ statusCode: 409, code: GIT_ERROR_CODES.PROTECTED_BRANCH });

    // Feature branch succeeds
    const res = await GitService.push(projectId, userId, {
      branch: "feat/test",
      forceWithLease: true,
    });
    expect(res.success).toBe(true);
    expect(spy).toHaveBeenCalledWith(
      repoRoot,
      ["push", "-u", "--force-with-lease", "origin", "feat/test"],
      expect.objectContaining({ isNetwork: true }),
    );
  });

  it("propagates 403 GIT_REPO_READ_ONLY and 404 GIT_REMOTE_INACCESSIBLE across fetch, pull, and pushTag", async () => {
    const origRun = GitService.runCommand.bind(GitService);
    let nextRemoteError = new ServiceError(
      "remote: Permission to ownerB/public-repo.git denied to alice.",
      500,
      "GIT_COMMAND_FAILED",
    );

    jest.spyOn(GitService, "runCommand").mockImplementation(async (dir, args, opts) => {
      if (Array.isArray(args) && ["fetch", "pull", "push"].includes(args[0])) {
        throw nextRemoteError;
      }
      return origRun(dir, args, opts);
    });

    await expect(GitService.pushTag(projectId, userId, "v1.0.0")).rejects.toMatchObject({
      statusCode: 403,
      code: GIT_ERROR_CODES.GIT_REPO_READ_ONLY,
    });

    nextRemoteError = new ServiceError(
      "remote: Repository not found.\nfatal: repository 'https://github.com/ownerB/public-repo.git/' not found",
      500,
      "GIT_COMMAND_FAILED",
    );

    await expect(GitService.fetch(projectId, userId)).rejects.toMatchObject({
      statusCode: 404,
      code: GIT_ERROR_CODES.GIT_REMOTE_INACCESSIBLE,
    });

    await expect(GitService.pull(projectId, userId)).rejects.toMatchObject({
      statusCode: 404,
      code: GIT_ERROR_CODES.GIT_REMOTE_INACCESSIBLE,
    });
  });
});
