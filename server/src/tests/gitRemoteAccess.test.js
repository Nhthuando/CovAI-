import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { ServiceError } from "../utils/serviceError.js";
import { GIT_REMOTE_ACCESS_REASONS } from "../../../shared/gitProtocol.js";

const mockGetRepositoryPermissions = jest.fn();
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
await jest.unstable_mockModule("../services/githubPlatform.service.js", () => ({
  GitHubPlatformService: {
    getRepositoryPermissions: mockGetRepositoryPermissions,
    listPullRequests: jest.fn(),
    createPullRequest: jest.fn(),
    getCommitChecks: jest.fn(),
    createRepository: jest.fn(),
  },
}));

const {
  GitService,
  clearGitRepoPermissionsCache,
  invalidateGitRepoCache,
} = await import("../services/git.service.js");

describe("GitService.getRemoteAccess & cached status integration", () => {
  let repoRoot;
  const projectId = "proj-remote-access-1";
  const userId = "user-A";
  const repoUrl = "https://github.com/ownerB/public-repo";

  beforeEach(async () => {
    jest.clearAllMocks();
    clearGitRepoPermissionsCache();
    repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "covai-remote-acc-"));
    fs.mkdirSync(path.join(repoRoot, ".git", "info"), { recursive: true });
    await GitService.runCommand(repoRoot, ["init", "-b", "main"]).catch(async () => {
      await GitService.runCommand(repoRoot, ["init"]);
    });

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
    });
  });

  afterEach(() => {
    invalidateGitRepoCache(repoRoot);
    clearGitRepoPermissionsCache();
    if (repoRoot && fs.existsSync(repoRoot)) {
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  it("reports read-only repository when GitHub permissions.push is false", async () => {
    mockGetRepositoryPermissions.mockResolvedValueOnce({
      fullName: "ownerB/public-repo",
      private: false,
      defaultBranch: "main",
      permissions: { admin: false, push: false, pull: true },
    });

    const access = await GitService.getRemoteAccess(projectId, userId);
    expect(access).toMatchObject({
      linked: true,
      accessible: true,
      canPush: false,
      isReadOnly: true,
      fullName: "ownerB/public-repo",
      reason: GIT_REMOTE_ACCESS_REASONS.READ_ONLY_REPOSITORY,
    });
  });

  it("reports writable repository when GitHub permissions.push is true", async () => {
    mockGetRepositoryPermissions.mockResolvedValueOnce({
      fullName: "ownerB/public-repo",
      private: false,
      defaultBranch: "main",
      permissions: { admin: false, push: true, pull: true },
    });

    const access = await GitService.getRemoteAccess(projectId, userId);
    expect(access).toMatchObject({
      linked: true,
      accessible: true,
      canPush: true,
      isReadOnly: false,
      reason: null,
    });
  });

  it("maps 404 to REPO_NOT_FOUND_OR_PRIVATE and 401 to GITHUB_TOKEN_REVOKED", async () => {
    mockGetRepositoryPermissions.mockRejectedValueOnce(
      new ServiceError("Not Found", 404, "GITHUB_API_ERROR"),
    );
    const missing = await GitService.getRemoteAccess(projectId, userId, { force: true });
    expect(missing).toMatchObject({
      linked: true,
      accessible: false,
      canPush: false,
      isReadOnly: true,
      reason: GIT_REMOTE_ACCESS_REASONS.REPO_NOT_FOUND_OR_PRIVATE,
    });

    mockGetRepositoryPermissions.mockRejectedValueOnce(
      new ServiceError("Token revoked", 401, "GITHUB_TOKEN_REVOKED"),
    );
    const revoked = await GitService.getRemoteAccess(projectId, userId, { force: true });
    expect(revoked).toMatchObject({
      linked: true,
      accessible: false,
      canPush: false,
      isReadOnly: true,
      reason: GIT_REMOTE_ACCESS_REASONS.GITHUB_TOKEN_REVOKED,
    });
  });

  it("degrades gracefully on transient 502/network errors without caching failure", async () => {
    mockGetRepositoryPermissions.mockRejectedValueOnce(
      new ServiceError("Bad Gateway", 502, "GITHUB_API_ERROR"),
    );

    const stale = await GitService.getRemoteAccess(projectId, userId, { force: true });
    expect(stale).toMatchObject({
      linked: true,
      accessible: true,
      canPush: null,
      isReadOnly: false,
      stale: true,
      reason: GIT_REMOTE_ACCESS_REASONS.CHECK_UNAVAILABLE,
    });

    const status = await GitService.getStatus(projectId, userId);
    expect(status.remoteAccess).toBeNull();
  });

  it("attaches cached remoteAccess in getStatus without calling GitHub API and clears via clearGitRepoPermissionsCache", async () => {
    mockGetRepositoryPermissions.mockResolvedValueOnce({
      fullName: "ownerB/public-repo",
      private: false,
      defaultBranch: "main",
      permissions: { admin: false, push: false, pull: true },
    });

    await GitService.getRemoteAccess(projectId, userId);
    expect(mockGetRepositoryPermissions).toHaveBeenCalledTimes(1);

    const status = await GitService.getStatus(projectId, userId);
    expect(status.remoteAccess).toMatchObject({
      linked: true,
      canPush: false,
      isReadOnly: true,
      reason: GIT_REMOTE_ACCESS_REASONS.READ_ONLY_REPOSITORY,
    });
    // Pure in-memory lookup: zero additional API calls
    expect(mockGetRepositoryPermissions).toHaveBeenCalledTimes(1);

    clearGitRepoPermissionsCache(userId);
    const statusAfterClear = await GitService.getStatus(projectId, userId);
    expect(statusAfterClear.remoteAccess).toBeNull();
  });
});
