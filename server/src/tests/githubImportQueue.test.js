import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";

const mockPrisma = {
  project: {
    findUnique: jest.fn(),
    findFirst: jest.fn(),
    update: jest.fn(async () => ({})),
  },
  projectSnapshot: {
    findFirst: jest.fn(),
    create: jest.fn(),
    update: jest.fn(),
  },
  job: {
    update: jest.fn(async () => ({})),
  },
};

const mockCloneRepository = jest.fn();
const mockResolveToken = jest.fn(async () => ({ token: "gho_test_token" }));
const mockAddJobToQueue = jest.fn(async () => {});
const mockCreateGitHubIngestJob = jest.fn();
const mockMarkJobRunning = jest.fn(async () => {});
const mockUpdateJobProgress = jest.fn(async () => {});
const mockMarkJobSuccess = jest.fn(async () => {});
const mockMarkJobFailed = jest.fn(async () => {});
const mockMarkQueuedJobFailed = jest.fn(async () => {});
const mockGetJobById = jest.fn();
const mockAddJobLog = jest.fn(async () => {});
const mockCreateAnalysisJob = jest.fn(async () => ({ id: "analysis-job-1", reused: false }));
const mockBuildCfgForSnapshot = jest.fn(async () => {});
const mockDetectLanguageFromDirectory = jest.fn(() => ({ isSupported: true, primaryLanguage: "javascript" }));
const mockEnsureProjectCasBaseline = jest.fn(async () => {});

await jest.unstable_mockModule("../config/prisma.js", () => ({ default: mockPrisma }));
await jest.unstable_mockModule("../services/githubClone.service.js", () => ({
  GitHubCloneService: { cloneRepository: mockCloneRepository },
}));
await jest.unstable_mockModule("../services/gitCredentialHelper.service.js", () => ({
  resolveActingUserGithubToken: mockResolveToken,
}));
await jest.unstable_mockModule("../services/queue.service.js", () => ({
  addJobToQueue: mockAddJobToQueue,
}));
await jest.unstable_mockModule("../services/job.service.js", () => ({
  addJobLog: mockAddJobLog,
  createAnalysisJob: mockCreateAnalysisJob,
  createGitHubIngestJob: mockCreateGitHubIngestJob,
  getJobById: mockGetJobById,
  markJobFailed: mockMarkJobFailed,
  markJobRunning: mockMarkJobRunning,
  markJobSuccess: mockMarkJobSuccess,
  markQueuedJobFailed: mockMarkQueuedJobFailed,
  updateJobProgress: mockUpdateJobProgress,
}));
await jest.unstable_mockModule("../services/buildCfg.service.js", () => ({
  buildCfgForSnapshot: mockBuildCfgForSnapshot,
}));
await jest.unstable_mockModule("../utils/languageDetector.js", () => ({
  detectLanguageFromDirectory: mockDetectLanguageFromDirectory,
}));
await jest.unstable_mockModule("../services/snapshotCas.service.js", () => ({
  ensureProjectCasBaseline: mockEnsureProjectCasBaseline,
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
await jest.unstable_mockModule("../services/github.service.js", () => ({
  GitHubRepositoryAccessService: { getGitHubToken: jest.fn(async () => null) },
}));
await jest.unstable_mockModule("../config/firebase.js", () => ({
  getBucket: jest.fn(),
}));
await jest.unstable_mockModule("../services/zipExtraction.service.js", () => ({
  extractZipSnapshot: jest.fn(),
}));

const { enqueueGitHubImportJob } = await import("../services/githubImport.service.js");
const { processIngestJob } = await import("../services/ingestJob.service.js");
const { cloneGitHubRepositoryByUrl, importGitHubRepository } = await import("../controllers/github.controller.js");

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

describe("GitHub import queue migration (Redis + BullMQ)", () => {
  let tempDirs = [];

  beforeEach(() => {
    jest.clearAllMocks();
    mockDetectLanguageFromDirectory.mockReturnValue({ isSupported: true, primaryLanguage: "javascript" });
  });

  afterEach(() => {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    tempDirs = [];
  });

  it("enqueues INGEST job in BullMQ and marks it failed if queue dispatch fails", async () => {
    mockCreateGitHubIngestJob.mockResolvedValue({
      id: "job-gh-1",
      type: "INGEST",
      projectId: "proj-1",
      snapshotId: null,
      status: "QUEUED",
      progress: 0,
    });

    const job = await enqueueGitHubImportJob({
      projectId: "proj-1",
      userId: "user-1",
      owner: "expressjs",
      repo: "express",
      url: "https://github.com/expressjs/express",
      useAuth: false,
      isEmailSession: true,
      shallow: true,
    });

    expect(job.id).toBe("job-gh-1");
    expect(mockResolveToken).not.toHaveBeenCalled();
    expect(mockAddJobToQueue).toHaveBeenCalledWith("INGEST", "job-gh-1", {
      source: "GITHUB",
      owner: "expressjs",
      repo: "express",
    });

    mockAddJobToQueue.mockRejectedValueOnce(new Error("Redis unavailable"));
    await expect(
      enqueueGitHubImportJob({
        projectId: "proj-1",
        userId: "user-1",
        owner: "expressjs",
        repo: "express",
        useAuth: true,
      }),
    ).rejects.toThrow("Redis unavailable");
    expect(mockResolveToken).toHaveBeenCalledTimes(1);
    expect(mockMarkQueuedJobFailed).toHaveBeenCalledWith("job-gh-1", expect.any(Error));
  });

  it("returns 202 queued job for both URL and connected repo GitHub imports", async () => {
    mockCreateGitHubIngestJob.mockResolvedValue({
      id: "job-gh-202",
      type: "INGEST",
      projectId: "proj-1",
      snapshotId: null,
      status: "QUEUED",
      progress: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    mockPrisma.project.findUnique.mockResolvedValue({ id: "proj-1" });

    const urlReq = {
      params: { projectId: "proj-1" },
      body: { url: "https://github.com/expressjs/express" },
      user: { id: "user-1", authProvider: "email" },
    };
    const urlRes = makeRes();
    await cloneGitHubRepositoryByUrl(urlReq, urlRes);
    expect(urlRes.statusCode).toBe(202);
    expect(urlRes.body.jobId).toBe("job-gh-202");
    expect(mockCreateGitHubIngestJob).toHaveBeenCalledWith(
      expect.objectContaining({
        payloadJson: expect.objectContaining({
          source: "GITHUB",
          owner: "expressjs",
          repo: "express",
          useAuth: false,
          isEmailSession: true,
          shallow: true,
        }),
      }),
    );

    const repoReq = {
      params: { projectId: "proj-1" },
      body: { owner: "acme", repo: "app" },
      user: { id: "user-1", authProvider: "github" },
    };
    const repoRes = makeRes();
    await importGitHubRepository(repoReq, repoRes);
    expect(repoRes.statusCode).toBe(202);
    expect(repoRes.body.data.job.id).toBe("job-gh-202");
    expect(mockCreateGitHubIngestJob).toHaveBeenLastCalledWith(
      expect.objectContaining({
        payloadJson: expect.objectContaining({
          source: "GITHUB",
          owner: "acme",
          repo: "app",
          useAuth: true,
          isEmailSession: false,
          shallow: false,
        }),
      }),
    );
  });

  it("processes queued GitHub INGEST job in worker, strips .git for email sessions, and triggers analysis", async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "covai-gh-worker-"));
    tempDirs.push(baseDir);
    const repoDir = path.join(baseDir, "repo");
    fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "package.json"), JSON.stringify({ name: "demo" }));
    fs.writeFileSync(path.join(repoDir, "index.js"), "export const ok = true;\n");

    mockGetJobById.mockResolvedValue({
      id: "job-worker-1",
      projectId: "proj-1",
      snapshotId: null,
      userId: "user-1",
      type: "INGEST",
      payloadJson: JSON.stringify({
        source: "GITHUB",
        owner: "expressjs",
        repo: "express",
        url: "https://github.com/expressjs/express",
        useAuth: false,
        isEmailSession: true,
        shallow: true,
      }),
    });
    mockCloneRepository.mockResolvedValue({
      localPath: repoDir,
      commitSha: "deadbeef1234",
      defaultBranch: "main",
      repoUrl: "https://github.com/expressjs/express",
    });
    mockPrisma.projectSnapshot.findFirst.mockResolvedValue(null);
    mockPrisma.projectSnapshot.create.mockResolvedValue({
      id: "snap-gh-1",
      rootDir: repoDir,
      storagePath: repoDir,
    });

    await processIngestJob("job-worker-1");

    expect(mockMarkJobRunning).toHaveBeenCalledWith("job-worker-1");
    expect(mockCloneRepository).toHaveBeenCalledWith(
      null,
      "proj-1",
      "expressjs",
      "express",
      false,
      expect.objectContaining({ shallow: true }),
    );
    expect(fs.existsSync(path.join(repoDir, ".git"))).toBe(false);
    expect(mockPrisma.job.update).toHaveBeenCalledWith({
      where: { id: "job-worker-1" },
      data: { snapshotId: "snap-gh-1" },
    });
    expect(mockEnsureProjectCasBaseline).toHaveBeenCalled();
    expect(mockMarkJobSuccess).toHaveBeenCalledWith(
      "job-worker-1",
      expect.objectContaining({ snapshotId: "snap-gh-1", commitSha: "deadbeef1234" }),
    );
    expect(mockCreateAnalysisJob).toHaveBeenCalledWith({
      projectId: "proj-1",
      snapshotId: "snap-gh-1",
      userId: "user-1",
    });
    expect(mockBuildCfgForSnapshot).toHaveBeenCalledWith("snap-gh-1");
  });

  it("marks GitHub INGEST job FAILED and cleans up workspace when language is unsupported", async () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "covai-gh-unsup-"));
    tempDirs.push(baseDir);
    const repoDir = path.join(baseDir, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, "main.cpp"), "int main() { return 0; }\n");

    mockDetectLanguageFromDirectory.mockReturnValue({
      isSupported: false,
      primaryLanguage: "cpp",
      reason: "Only JavaScript/TypeScript repositories are supported.",
    });
    mockGetJobById.mockResolvedValue({
      id: "job-worker-2",
      projectId: "proj-1",
      snapshotId: null,
      userId: "user-1",
      type: "INGEST",
      payloadJson: JSON.stringify({
        source: "GITHUB",
        owner: "acme",
        repo: "cpp-demo",
        useAuth: true,
        isEmailSession: false,
        shallow: false,
      }),
    });
    mockCloneRepository.mockResolvedValue({
      localPath: repoDir,
      commitSha: "cafebabe",
      defaultBranch: "main",
      repoUrl: "https://github.com/acme/cpp-demo",
    });

    await processIngestJob("job-worker-2");

    expect(fs.existsSync(baseDir)).toBe(false);
    expect(mockMarkJobFailed).toHaveBeenCalledWith(
      "job-worker-2",
      expect.objectContaining({ message: "Only JavaScript/TypeScript repositories are supported." }),
    );
    expect(mockMarkJobSuccess).not.toHaveBeenCalled();
  });
});
