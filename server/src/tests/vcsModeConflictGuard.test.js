import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { VC_MODES, VCS_MODE_CONFLICT_CODE } from "../../../shared/versionControlMode.js";

const mockProjectFindFirst = jest.fn();
const mockSnapshotFindFirst = jest.fn();
const mockSnapshotFindMany = jest.fn(async () => []);
const mockBranchFindFirst = jest.fn();
const mockBranchFindUnique = jest.fn();
const mockUserFindUnique = jest.fn();
const mockEnsureProjectCasBaseline = jest.fn();

await jest.unstable_mockModule("../config/prisma.js", () => ({
  default: {
    project: {
      findFirst: mockProjectFindFirst,
      findUnique: mockProjectFindFirst,
      update: jest.fn(async () => ({})),
    },
    projectSnapshot: {
      findFirst: mockSnapshotFindFirst,
      findMany: mockSnapshotFindMany,
      update: jest.fn(async () => ({})),
    },
    snapshotVcsBranch: {
      findFirst: mockBranchFindFirst,
      findUnique: mockBranchFindUnique,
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
await jest.unstable_mockModule("../config/firebase.js", () => ({
  getBucket: jest.fn(),
}));
await jest.unstable_mockModule("../services/projectSubscription.service.js", () => ({
  deliverScopedProjectTransport: jest.fn(async () => {}),
}));
await jest.unstable_mockModule("../services/snapshotCas.service.js", () => {
  const actualPromise = import("../services/snapshotCas.service.js");
  return {
    computeManifestHash: (...args) => actualPromise.then((m) => m.computeManifestHash(...args)),
    ensureProjectCasBaseline: mockEnsureProjectCasBaseline,
    getBlobDiskPath: jest.fn(),
    readCasBlob: jest.fn(),
    runSnapshotCasGc: jest.fn(),
    sanitizeVcsRelativePath: jest.fn((p) => p),
    scanWorkingTree: jest.fn(() => new Map()),
    syncWorkspaceFromManifest: jest.fn(),
    validateSafeId: jest.fn((v) => v),
    writeCasBlob: jest.fn(),
  };
});

const { GitService, invalidateGitRepoCache } = await import("../services/git.service.js");
const { SnapshotVcsService } = await import("../services/snapshotVcs.service.js");
const {
  activateProjectSnapshot,
  createProjectCheckpoint,
  restoreProjectCheckpoint,
} = await import("../services/project.service.js");

describe("Task 8: Cross-VCS mode conflict guard (Git & GitHub <-> Snapshots & Checkpoints)", () => {
  let workspaceRoot;
  const projectId = "proj-vcs-guard-1";
  const ownerId = "user-owner";

  beforeEach(() => {
    jest.clearAllMocks();
    workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "covai-vcs-guard-"));
    fs.writeFileSync(path.join(workspaceRoot, "index.js"), "export const x = 1;\n", "utf8");
    mockUserFindUnique.mockResolvedValue({
      id: ownerId,
      name: "Test User",
      email: "test@example.com",
      githubLogin: "testuser",
    });
  });

  afterEach(() => {
    invalidateGitRepoCache(workspaceRoot);
    if (workspaceRoot && fs.existsSync(workspaceRoot)) {
      fs.rmSync(workspaceRoot, { recursive: true, force: true });
    }
  });

  it("blocks SnapshotVcsService and legacy snapshot endpoints on a Git-managed project (409 VCS_MODE_CONFLICT) with zero CAS writes", async () => {
    fs.mkdirSync(path.join(workspaceRoot, ".git"), { recursive: true });
    mockProjectFindFirst.mockResolvedValue({
      id: projectId,
      ownerId,
      repoUrl: "https://github.com/ownerB/public-repo",
      defaultBranch: "main",
      activeSnapshotId: "snap-git-1",
      activeVcsBranchId: null,
      workspaceRevision: 1,
      members: [],
    });
    mockSnapshotFindFirst.mockResolvedValue({
      id: "snap-git-1",
      projectId,
      source: "GITHUB",
      rootDir: workspaceRoot,
      storagePath: workspaceRoot,
      casMaterialized: false,
    });

    await expect(SnapshotVcsService.getStatus(projectId, ownerId)).rejects.toMatchObject({
      statusCode: 409,
      code: VCS_MODE_CONFLICT_CODE,
      details: {
        projectVcMode: VC_MODES.GIT_GITHUB,
        sessionVcMode: VC_MODES.SNAPSHOT_VCS,
      },
    });
    await expect(
      SnapshotVcsService.captureCheckpoint(projectId, ownerId, { label: "should fail" }),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: VCS_MODE_CONFLICT_CODE,
    });
    expect(mockEnsureProjectCasBaseline).not.toHaveBeenCalled();

    await expect(
      activateProjectSnapshot({ projectId, snapshotId: "snap-git-1", userId: ownerId }),
    ).rejects.toMatchObject({ statusCode: 409, code: VCS_MODE_CONFLICT_CODE });

    await expect(
      createProjectCheckpoint({ projectId, userId: ownerId, label: "legacy" }),
    ).rejects.toMatchObject({ statusCode: 409, code: VCS_MODE_CONFLICT_CODE });

    await expect(
      restoreProjectCheckpoint({ projectId, snapshotId: "snap-git-1", userId: ownerId }),
    ).rejects.toMatchObject({ statusCode: 409, code: VCS_MODE_CONFLICT_CODE });
  });

  it("blocks GitService.getStatus and initRepo on a Snapshot-VCS-managed project (409 VCS_MODE_CONFLICT) without creating .git", async () => {
    mockProjectFindFirst.mockResolvedValue({
      id: projectId,
      ownerId,
      repoUrl: null,
      defaultBranch: "main",
      activeSnapshotId: "snap-cas-1",
      activeVcsBranchId: "vcs-br-1",
      workspaceRevision: 2,
      members: [],
    });
    mockSnapshotFindFirst.mockResolvedValue({
      id: "snap-cas-1",
      projectId,
      source: "ZIP",
      rootDir: workspaceRoot,
      storagePath: workspaceRoot,
      casMaterialized: true,
    });

    await expect(GitService.getStatus(projectId, ownerId)).rejects.toMatchObject({
      statusCode: 409,
      code: VCS_MODE_CONFLICT_CODE,
      details: {
        projectVcMode: VC_MODES.SNAPSHOT_VCS,
        sessionVcMode: VC_MODES.GIT_GITHUB,
      },
    });

    await expect(
      GitService.initRepo(projectId, ownerId, { createInitialCommit: true }),
    ).rejects.toMatchObject({
      statusCode: 409,
      code: VCS_MODE_CONFLICT_CODE,
    });

    expect(fs.existsSync(path.join(workspaceRoot, ".git"))).toBe(false);
  });

  it("allows uninitialized ZIP projects (neither Git nor CAS initialized) to open and initialize in Git mode", async () => {
    mockProjectFindFirst.mockResolvedValue({
      id: projectId,
      ownerId,
      repoUrl: null,
      defaultBranch: "main",
      activeSnapshotId: "snap-zip-1",
      activeVcsBranchId: null,
      workspaceRevision: 1,
      members: [],
    });
    mockSnapshotFindFirst.mockResolvedValue({
      id: "snap-zip-1",
      projectId,
      source: "ZIP",
      rootDir: workspaceRoot,
      storagePath: workspaceRoot,
      casMaterialized: false,
    });

    const preStatus = await GitService.getStatus(projectId, ownerId);
    expect(preStatus.hasGit).toBe(false);
    expect(preStatus.canInitialize).toBe(true);

    const initStatus = await GitService.initRepo(projectId, ownerId, {
      defaultBranch: "main",
      createInitialCommit: true,
    });
    expect(initStatus.hasGit).toBe(true);
    expect(fs.existsSync(path.join(workspaceRoot, ".git"))).toBe(true);
  });
});
