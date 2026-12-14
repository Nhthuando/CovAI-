import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";
import { resolveServerStoragePath } from "../utils/snapshotWorkspace.js";

const execFileCalls = [];
const mockUserFindUnique = jest.fn();
const mockProjectSnapshotFindFirst = jest.fn(async () => null);
const mockProjectSnapshotCreate = jest.fn(async ({ data }) => ({
  id: "snap-clone-1",
  ...data,
}));
const mockProjectUpdate = jest.fn(async () => ({}));
const mockJobUpdate = jest.fn(async () => ({}));
const mockMarkJobSuccess = jest.fn(async () => {});
const mockUpdateJobProgress = jest.fn(async () => {});
const mockAddJobLog = jest.fn(async () => {});
const mockBuildCfgForSnapshot = jest.fn(async () => {});

await jest.unstable_mockModule("node:child_process", () => ({
  execFile: (file, args, options, callback) => {
    const cb = typeof options === "function" ? options : callback;
    const opts = typeof options === "function" ? {} : options || {};
    execFileCalls.push({ file, args, cwd: opts.cwd });

    if (args.includes("clone") && opts.cwd) {
      fs.mkdirSync(path.join(opts.cwd, ".git", "info"), { recursive: true });
      fs.writeFileSync(path.join(opts.cwd, "package.json"), JSON.stringify({ name: "public-repo" }));
      fs.writeFileSync(path.join(opts.cwd, "index.js"), "export const ok = true;\n");
    }
    if (args.includes("rev-parse") && args.includes("--abbrev-ref")) {
      queueMicrotask(() => cb(null, "main\n", ""));
      return { stdin: null };
    }
    if (args.includes("rev-parse") && args.includes("HEAD")) {
      queueMicrotask(() => cb(null, "0123456789abcdef0123456789abcdef01234567\n", ""));
      return { stdin: null };
    }
    queueMicrotask(() => cb(null, "", ""));
    return { stdin: null };
  },
}));

await jest.unstable_mockModule("../config/prisma.js", () => ({
  default: {
    user: { findUnique: mockUserFindUnique },
    project: { update: mockProjectUpdate },
    projectSnapshot: {
      findFirst: mockProjectSnapshotFindFirst,
      create: mockProjectSnapshotCreate,
      update: jest.fn(async () => ({})),
    },
    job: { update: mockJobUpdate },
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
await jest.unstable_mockModule("../services/job.service.js", () => ({
  addJobLog: mockAddJobLog,
  createGitHubIngestJob: jest.fn(),
  markJobSuccess: mockMarkJobSuccess,
  markQueuedJobFailed: jest.fn(async () => {}),
  updateJobProgress: mockUpdateJobProgress,
}));
await jest.unstable_mockModule("../services/buildCfg.service.js", () => ({
  buildCfgForSnapshot: mockBuildCfgForSnapshot,
}));
await jest.unstable_mockModule("../services/project.service.js", () => ({
  clearProjectTreeCache: jest.fn(),
}));
await jest.unstable_mockModule("../services/projectAccess.service.js", () => ({
  invalidateProjectAccessCache: jest.fn(),
}));
await jest.unstable_mockModule("../services/portfolioDashboard.service.js", () => ({
  clearPortfolioCache: jest.fn(),
}));

const { GitHubCloneService } = await import("../services/githubClone.service.js");
const { processGitHubIngestJob } = await import("../services/githubImport.service.js");

describe("Task 4: GitHub clone author identity uses acting user (not repo owner B)", () => {
  const testProjectIds = ["proj-author-test-1", "proj-author-test-2", "proj-author-test-3"];

  beforeEach(() => {
    jest.clearAllMocks();
    execFileCalls.length = 0;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    for (const pid of testProjectIds) {
      const dir = resolveServerStoragePath("storage", "projects", pid);
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("configures acting user A's identity via options.authorUserId even when useAuth=false", async () => {
    mockUserFindUnique.mockResolvedValueOnce({
      id: "user-A",
      name: "Alice Dev",
      email: "alice@example.com",
      githubLogin: "alice-dev",
    });

    await GitHubCloneService.cloneRepository(
      null,
      "proj-author-test-1",
      "ownerB",
      "public-repo",
      false,
      { authorUserId: "user-A" },
    );

    const configCalls = execFileCalls
      .filter((c) => c.args.includes("config"))
      .map((c) => c.args.slice(c.args.indexOf("config")));

    expect(configCalls).toContainEqual(["config", "user.name", "Alice Dev"]);
    expect(configCalls).toContainEqual(["config", "user.email", "alice@example.com"]);
    expect(JSON.stringify(configCalls)).not.toContain("ownerB");
  });

  it("falls back to neutral CovAI Developer identity when both userId and authorUserId are null", async () => {
    await GitHubCloneService.cloneRepository(
      null,
      "proj-author-test-2",
      "ownerB",
      "public-repo",
      false,
    );

    const configCalls = execFileCalls
      .filter((c) => c.args.includes("config"))
      .map((c) => c.args.slice(c.args.indexOf("config")));

    expect(configCalls).toContainEqual(["config", "user.name", "CovAI Developer"]);
    expect(configCalls).toContainEqual(["config", "user.email", "developer@covai.dev"]);
    expect(JSON.stringify(configCalls)).not.toContain("ownerB");
  });

  it("processGitHubIngestJob forwards authorUserId: job.userId when useAuth is false", async () => {
    const cloneSpy = jest.spyOn(GitHubCloneService, "cloneRepository");
    mockUserFindUnique.mockResolvedValueOnce({
      id: "user-A",
      name: "Alice Dev",
      email: "alice@example.com",
      githubLogin: "alice-dev",
    });

    await processGitHubIngestJob({
      job: {
        id: "job-clone-author-1",
        projectId: "proj-author-test-3",
        userId: "user-A",
        payloadJson: JSON.stringify({
          source: "GITHUB",
          owner: "ownerB",
          repo: "public-repo",
          url: "https://github.com/ownerB/public-repo",
          useAuth: false,
          isEmailSession: false,
          shallow: false,
        }),
      },
    });

    expect(cloneSpy).toHaveBeenCalledWith(
      null,
      "proj-author-test-3",
      "ownerB",
      "public-repo",
      false,
      expect.objectContaining({ authorUserId: "user-A" }),
    );
  });
});
