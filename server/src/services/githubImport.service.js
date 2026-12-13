import fs from "node:fs";
import path from "node:path";
import prisma from "../config/prisma.js";
import { ServiceError } from "../utils/serviceError.js";
import { detectJest } from "../utils/jestDetector.js";
import { detectLanguageFromDirectory } from "../utils/languageDetector.js";
import { resolveProjectRoot } from "../utils/projectRootResolver.js";
import { normalizeDiskPath, toPortableSnapshotPath } from "../utils/snapshotWorkspace.js";
import { GitHubCloneService } from "./githubClone.service.js";
import { resolveActingUserGithubToken } from "./gitCredentialHelper.service.js";
import { buildCfgForSnapshot } from "./buildCfg.service.js";
import { clearProjectTreeCache } from "./project.service.js";
import * as projectAccessModule from "./projectAccess.service.js";
import { clearPortfolioCache } from "./portfolioDashboard.service.js";
import {
  addJobLog,
  createGitHubIngestJob,
  markJobSuccess,
  markQueuedJobFailed,
  updateJobProgress,
} from "./job.service.js";
import { addJobToQueue } from "./queue.service.js";

const GITHUB_CLONE_TIMEOUT_MS = Number(process.env.GITHUB_IMPORT_CLONE_TIMEOUT_MS || 300_000);

function removeClonedWorkspace(localPath) {
  if (!localPath) return;
  try {
    const parent = path.dirname(localPath);
    if (path.basename(localPath) === "repo" && fs.existsSync(parent)) {
      fs.rmSync(parent, { recursive: true, force: true });
    } else if (fs.existsSync(localPath)) {
      fs.rmSync(localPath, { recursive: true, force: true });
    }
  } catch (cleanupErr) {
    console.warn("[GitHubImport] Cleanup warning:", cleanupErr?.message || cleanupErr);
  }
}

function stripGitDirectoryForEmailSession(localPath) {
  const candidates = new Set([localPath, resolveProjectRoot(localPath)].filter(Boolean));
  for (const candidateDir of candidates) {
    const gitDir = path.join(candidateDir, ".git");
    if (fs.existsSync(gitDir)) {
      try {
        fs.rmSync(gitDir, { recursive: true, force: true });
      } catch (cleanupErr) {
        console.warn(
          "[GitHubImport] Failed removing .git from email snapshot workspace:",
          cleanupErr?.message || cleanupErr,
        );
      }
    }
  }
}

/**
 * Persists or reuses a ProjectSnapshot from a cloned GitHub workspace and activates it.
 */
export async function finalizeGitHubImportSnapshot({ projectId, ownerId, cloneResult, repoUrl }) {
  const existing = await prisma.projectSnapshot.findFirst({
    where: { projectId, commitSha: cloneResult.commitSha },
    select: {
      id: true,
      testingFrameworksJson: true,
      rootDir: true,
      storagePath: true,
    },
  });

  const existingLocalRoot = existing?.rootDir ? normalizeDiskPath(existing.rootDir) : null;
  if (existing && existingLocalRoot && fs.existsSync(existingLocalRoot)) {
    removeClonedWorkspace(cloneResult.localPath);

    await prisma.project
      .update({
        where: { id: projectId },
        data: {
          ...(repoUrl ? { repoUrl } : {}),
          defaultBranch: cloneResult.defaultBranch || "main",
          activeSnapshotId: existing.id,
          workspaceRevision: { increment: 1 },
        },
      })
      .catch((err) => console.error("Error activating existing GitHub snapshot:", err));

    projectAccessModule.invalidateProjectAccessCache?.(projectId);
    clearProjectTreeCache();
    if (ownerId) clearPortfolioCache(ownerId);

    let testingFrameworks = [];
    try {
      testingFrameworks = JSON.parse(existing.testingFrameworksJson || "[]");
    } catch (_) {}

    return { snapshot: existing, testingFrameworks, reused: true };
  }

  const resolvedRootDir = resolveProjectRoot(cloneResult.localPath) || cloneResult.localPath;
  const detection = detectJest(resolvedRootDir);
  const portableStoragePath = toPortableSnapshotPath(cloneResult.localPath);
  const portableRootDir = toPortableSnapshotPath(resolvedRootDir);

  const snapshot = existing
    ? await prisma.projectSnapshot.update({
        where: { id: existing.id },
        data: {
          storagePath: portableStoragePath,
          rootDir: portableRootDir,
          hasJest: detection.hasJest,
          jestConfigPath: detection.configPath,
          jestCommand: detection.jestCommand,
          testingFrameworksJson: JSON.stringify(detection.testingFrameworks),
        },
      })
    : await prisma.projectSnapshot.create({
        data: {
          projectId,
          source: "GITHUB",
          commitSha: cloneResult.commitSha,
          storagePath: portableStoragePath,
          rootDir: portableRootDir,
          hasJest: detection.hasJest,
          jestConfigPath: detection.configPath,
          jestCommand: detection.jestCommand,
          testingFrameworksJson: JSON.stringify(detection.testingFrameworks),
        },
      });

  await prisma.project
    .update({
      where: { id: projectId },
      data: {
        ...(repoUrl ? { repoUrl } : {}),
        defaultBranch: cloneResult.defaultBranch || "main",
        activeSnapshotId: snapshot.id,
        workspaceRevision: { increment: 1 },
      },
    })
    .catch((err) => console.error("Error updating project repoUrl:", err));

  projectAccessModule.invalidateProjectAccessCache?.(projectId);
  clearProjectTreeCache();
  if (ownerId) clearPortfolioCache(ownerId);

  return { snapshot, testingFrameworks: detection.testingFrameworks, reused: false };
}

/**
 * Validates pre-conditions and enqueues a GitHub repository import as a BullMQ INGEST job.
 */
export async function enqueueGitHubImportJob({
  projectId,
  userId,
  owner,
  repo,
  url = null,
  useAuth = true,
  isEmailSession = false,
  shallow = false,
}) {
  if (useAuth) {
    await resolveActingUserGithubToken(userId, { requireRepoScope: false });
  }

  const job = await createGitHubIngestJob({
    projectId,
    userId,
    payloadJson: {
      source: "GITHUB",
      owner,
      repo,
      url,
      useAuth,
      isEmailSession,
      shallow,
    },
  });

  try {
    await addJobToQueue("INGEST", job.id, { source: "GITHUB", owner, repo });
  } catch (error) {
    await markQueuedJobFailed(job.id, error).catch((markErr) => {
      console.error(`[GitHubImport] Unable to mark queued job ${job.id} failed:`, markErr);
    });
    throw error;
  }

  return job;
}

/**
 * Executes a queued GitHub INGEST job inside the BullMQ worker.
 */
export async function processGitHubIngestJob({ job, signal, onPostIngest }) {
  let payload = {};
  try {
    payload = job.payloadJson ? JSON.parse(job.payloadJson) : {};
  } catch (parseErr) {
    throw new ServiceError(`Invalid GitHub import payload: ${parseErr.message}`, 400);
  }

  const { owner, repo, url = null, useAuth = true, isEmailSession = false, shallow = false } = payload;
  if (!owner || !repo) {
    throw new ServiceError("GitHub import job is missing owner or repo", 400);
  }

  await updateJobProgress(job.id, 10);
  await addJobLog(job.id, "INFO", `Cloning ${owner}/${repo} from GitHub...`).catch(() => {});

  const cloneResult = await GitHubCloneService.cloneRepository(
    useAuth ? job.userId : null,
    job.projectId,
    owner,
    repo,
    useAuth,
    {
      shallow: Boolean(shallow),
      timeoutMs: GITHUB_CLONE_TIMEOUT_MS,
      authorUserId: job.userId || null,
    },
  );

  if (signal?.aborted) {
    removeClonedWorkspace(cloneResult.localPath);
    return { canceled: true };
  }

  await updateJobProgress(job.id, 50);

  const langCheck = detectLanguageFromDirectory(cloneResult.localPath);
  if (!langCheck.isSupported) {
    removeClonedWorkspace(cloneResult.localPath);
    throw new ServiceError(langCheck.reason, 400, "UNSUPPORTED_LANGUAGE", {
      detectedLanguage: langCheck.primaryLanguage,
    });
  }

  if (isEmailSession) {
    stripGitDirectoryForEmailSession(cloneResult.localPath);
  }

  const repoUrl = isEmailSession ? null : (url || `https://github.com/${owner}/${repo}`);
  const { snapshot, testingFrameworks, reused } = await finalizeGitHubImportSnapshot({
    projectId: job.projectId,
    ownerId: job.userId,
    cloneResult,
    repoUrl,
  });

  await prisma.job.update({
    where: { id: job.id },
    data: { snapshotId: snapshot.id },
  });

  if (!reused && isEmailSession) {
    try {
      const { ensureProjectCasBaseline } = await import("./snapshotCas.service.js");
      await ensureProjectCasBaseline({
        projectId: job.projectId,
        snapshotId: snapshot.id,
        userId: job.userId || null,
        rootDir: snapshot.rootDir || cloneResult.localPath,
      });
    } catch (casErr) {
      console.warn(`[Job ${job.id}] CAS baseline warning:`, casErr?.message || casErr);
    }
  }

  if (signal?.aborted) return { canceled: true };

  await updateJobProgress(job.id, 85);
  await markJobSuccess(job.id, {
    snapshotId: snapshot.id,
    rootDir: snapshot.rootDir,
    commitSha: cloneResult.commitSha,
    testingFrameworks,
  });

  if (!reused) {
    await onPostIngest?.({
      projectId: job.projectId,
      snapshotId: snapshot.id,
      userId: job.userId,
    });
    buildCfgForSnapshot(snapshot.id).catch((err) => {
      console.error(`[Job ${job.id}] Error building CFG after GitHub import:`, err);
    });
  }

  return { snapshot, testingFrameworks, reused };
}
