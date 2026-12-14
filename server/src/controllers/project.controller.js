import { installIntegrationDependenciesService,detectIntegrationFrameworksService } from '../services/integrationApiService.service.js';
import { requestedAiModel } from '../utils/selectedAiModel.js';
import fs from "fs";
import { parseCreateProject, parseUpdateProjectLifecycleStatus } from "../validators/project.validation.js";
import { processIngestJob } from "../services/ingestJob.service.js";
import { processRunTestsJob } from "../services/runTestsJob.service.js";
import { parseCoverageFilesForSnapshot } from "../services/coverageFileParser.service.js";
import { parseCoverageFunctionsForSnapshot } from "../services/coverageFunctionParser.service.js";
import { GitHubCloneService } from "../services/githubClone.service.js";
import { detectJest } from "../utils/jestDetector.js";
import { resolveProjectRoot } from "../utils/projectRootResolver.js";
import { toPortableSnapshotPath } from "../utils/snapshotWorkspace.js";
import { createAiSuggestJob, createPlaywrightSystemCoverageJob } from "../services/job.service.js";
import { detectAndSaveProject } from "../services/playwrightDetection.service.js";
import { processAiSuggestJob } from "../services/aiSuggestJob.service.js";
import {
  generateText,
} from "../services/gemini.service.js";
import { getAiTestById, listAiTests } from "../services/aiTest.service.js";
import {
  detectSystemTestFrameworks,
  detectSystemTestFrameworksForSnapshot,
} from "../services/systemTestFrameworkDetection.service.js";
import { resolveTestGenerationSetup } from "../services/testScenarioGenerationCore.service.js";
import prisma from "../config/prisma.js";
import { resolveProjectAccess, membershipWhere } from '../services/projectAccess.service.js';
import * as projectAccessModule from '../services/projectAccess.service.js';
import { detectIntegrationFrameworks as scanIntegration, installIntegrationDependencies as runInstallIntegration } from "../services/integrationDetection.service.js";
import {
  ServiceError,
  createProject,
  listProjects,
  getProjectById,
  uploadProjectZip,
  detectJestConfig,
  detectPlaywrightConfig,
  detectVitestConfig,
  detectCypressConfig,
  deleteProject,
  getProjectTree,
  getFileContent,
  createCoverageAnalysisJob,
  getProjectStructureAnalysis,
  listProjectSnapshots,
  resolveCoverageAnalysisSnapshot,
  startProjectStructureAnalysis,
  updateFileContent,
  createProjectFile,
  createProjectFolder,
  renameProjectEntry,
  deleteProjectEntry,
  createProjectCheckpoint,
  restoreProjectCheckpoint,
  activateProjectSnapshot,
  updateProjectLifecycleStatus,
} from "../services/project.service.js";
import { createBuildCfgJob } from "../services/job.service.js";
import { getArchitectureAiSummary } from "../services/architectureAiSummary.service.js";
import { addJobToQueue } from "../services/queue.service.js";
import { analysisJobResponse } from "../services/analysisResponse.service.js";
import { detectProjectFrameworks } from "../services/frameworkDetection.service.js";
import {
  getFrameworkRecommendation,
  selectTestingFramework,
} from "../services/frameworkRecommendation.service.js";
import { detectMissingTests } from "../services/missingTestDetection.service.js";
import { ensureProjectWarmup } from "../services/projectWarmup.service.js";

const queueSystemTestAnalysis = async ({
  projectId,
  snapshotId,
  runner,
  userId,
}) => {
  const { project } = await resolveProjectAccess({ projectId, userId, capability: 'tests.run' });
  if (!project)
    throw new ServiceError("Project not found or unauthorized", 404);

  const snapshot = await prisma.projectSnapshot.findFirst(
    snapshotId
      ? {
          where: { id: snapshotId, projectId },
          select: { id: true, rootDir: true },
        }
      : {
          where: { projectId },
          orderBy: { createdAt: "desc" },
          select: { id: true, rootDir: true },
        },
  );
  if (!snapshot) throw new ServiceError("Project snapshot not found", 404);
  if (!snapshot.rootDir)
    throw new ServiceError(
      "Project snapshot is not ready for system tests",
      409,
    );

  const { createSystemTestAnalysisJob, markQueuedJobFailed } =
    await import("../services/job.service.js");
  const job = await createSystemTestAnalysisJob({
    projectId,
    snapshotId: snapshot.id,
    userId,
    runner,
  });

  try {
    await addJobToQueue("SYSTEM_TEST_ANALYSIS", job.id);
  } catch (error) {
    await markQueuedJobFailed(job.id, error).catch(() => {});
    throw new ServiceError("Unable to queue system test analysis", 503);
  }

  return job;
};

const handleEntryMutation = async (req, res, operation, failureMessage) => {
  try {
    const options = { snapshotId: req.body.snapshotId, expectedVersion: req.body.expectedVersion,
      expectedWorkspaceRevision: req.body.expectedWorkspaceRevision, requestId: req.body.requestId };
    const args = [req.params.id, req.user.id, req.body.path];
    const result = operation === createProjectFolder ? await operation(...args, options)
      : operation === renameProjectEntry ? await operation(...args, req.body.content, req.body.newPath, options)
        : await operation(...args, req.body.content, options);
    return res.status(201).json({ success: true, data: result });
  } catch (error) {
    if (error instanceof ServiceError)
      return res
        .status(error.statusCode)
        .json({ success: false, message: error.message, code: error.code, details: error.details });
    console.error(error);
    return res.status(500).json({ success: false, message: failureMessage });
  }
};

class ProjectController {
  /**
   * POST /projects
   */
  async createProject(req, res) {
    try {
      const validation = parseCreateProject(req.body);
      if (!validation.success) {
        return res.status(400).json({
          success: false,
          message: validation.error.message,
        });
      }

      const project = await createProject({
        input: validation.data,
        currentUserId: req.user?.id,
      });

      return res.status(201).json({ success: true, data: project });
    } catch (error) {
      console.error(error);

      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }

      if (error && error.code === "P2002") {
        return res
          .status(409)
          .json({ success: false, message: "Duplicate data" });
      }

      if (error && error.code === "P2025") {
        return res
          .status(404)
          .json({ success: false, message: "Record not found" });
      }

      return res
        .status(500)
        .json({ success: false, message: "Internal server error" });
    }
  }

  /**
   * GET /projects
   */
  async listProjects(req, res) {
    try {
      const projects = await listProjects(req.user.id);

      return res.status(200).json({
        projects: projects.map((p) => ({
          id: p.id,
          ownerId: p.ownerId,
          isOwner: p.ownerId === req.user.id,
          name: p.name,
          description: p.description,
          repoUrl: p.repoUrl,
          defaultBranch: p.defaultBranch,
          rootDir: p.rootDir,
          jestConfigPath: p.jestConfigPath,
          storageBasePath: p.storageBasePath,
          lifecycleStatus: p.lifecycleStatus || "NOT_STARTED",
          lifecycleUpdatedAt: p.lifecycleUpdatedAt || p.updatedAt,
          isPinned: Boolean(p.isPinned),
          createdAt: p.createdAt,
          updatedAt: p.updatedAt,
          snapshotCount: p._count.snapshots,
          snapshots: (p.snapshots || []).map((snapshot) => ({
            id: snapshot.id,
            versionNumber: snapshot.versionNumber,
            label: snapshot.label,
            commitSha: snapshot.commitSha,
            contentHash: snapshot.contentHash,
            createdAt: snapshot.createdAt,
          })),
          latestSnapshotId: p.snapshots?.[0]?.id || null,
          activeSnapshotId: p.activeSnapshotId || p.snapshots?.[0]?.id || null,
        })),
      });
    } catch (error) {
      console.error(error);
      return res
        .status(500)
        .json({ success: false, message: "Failed to get projects" });
    }
  }

  /**
   * GET /projects/:id
   */
  async getProjectById(req, res) {
    try {
      const { id } = req.params;
      const project = await getProjectById(id, req.user.id);

      return res.status(200).json({ success: true, data: project });
    } catch (error) {
      console.error(error);

      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }

      return res.status(500).json({
        success: false,
        message: "Failed to get project",
      });
    }
  }

  /**
   * POST /projects/:id/warmup
   * Starts/reuses lightweight static discovery jobs for the active snapshot.
   */
  async warmupWorkspace(req, res) {
    try {
      const data = await ensureProjectWarmup({
        projectId: req.params.id,
        snapshotId: req.body?.snapshotId || null,
        userId: req.user.id,
      });
      return res.status(202).json({ success: true, data });
    } catch (error) {
      console.error("[ProjectController] Workspace warmup failed:", error);
      if (error instanceof ServiceError) {
        return res.status(error.statusCode).json({
          success: false,
          message: error.message,
          code: error.code,
          details: error.details,
        });
      }
      return res.status(500).json({ success: false, message: "Failed to warm up project workspace." });
    }
  }

  /**
   * PATCH /projects/:id/status
   */
  async updateProjectStatus(req, res) {
    try {
      const { id } = req.params;
      const validation = parseUpdateProjectLifecycleStatus(req.body);
      if (!validation.success) {
        return res.status(400).json({
          success: false,
          message: validation.error.message,
        });
      }

      const updated = await updateProjectLifecycleStatus({
        projectId: id,
        userId: req.user.id,
        ...validation.data,
      });

      return res.status(200).json({
        success: true,
        data: updated,
      });
    } catch (error) {
      console.error("[updateProjectStatus] Error:", error);
      if (error instanceof ServiceError) {
        return res.status(error.statusCode).json({
          success: false,
          message: error.message,
          code: error.code,
        });
      }
      return res.status(500).json({
        success: false,
        message: "Failed to update project status",
      });
    }
  }

  /**
   * GET /projects/:id/snapshots
   */
  async listSnapshots(req, res) {
    try {
      const data = await listProjectSnapshots({
        projectId: req.params.id,
        userId: req.user.id,
      });
      return res.status(200).json({ success: true, data });
    } catch (error) {
      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }
      console.error("[listSnapshots] Error:", error);
      return res
        .status(500)
        .json({ success: false, message: "Failed to get snapshots" });
    }
  }

  /**
   * POST /projects/:id/snapshots
   */
  async createSnapshot(req, res) {
    try {
      const { label, message } = req.body || {};
      const data = await createProjectCheckpoint({
        projectId: req.params.id,
        userId: req.user.id,
        label,
        message,
      });
      return res.status(201).json({ success: true, data });
    } catch (error) {
      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }
      console.error("[createSnapshot] Error:", error);
      return res.status(500).json({
        success: false,
        message: "Failed to create snapshot checkpoint",
      });
    }
  }

  /**
   * POST /projects/:id/snapshots/:snapshotId/restore
   */
    /**
   * POST /projects/:id/snapshots/:snapshotId/activate
   */
  async activateSnapshot(req, res) {
    try {
      const { snapshotId } = req.params;
      const data = await activateProjectSnapshot({
        projectId: req.params.id,
        snapshotId,
        userId: req.user.id,
      });
      return res.status(200).json(data);
    } catch (error) {
      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }
      console.error("[activateSnapshot] Error:", error);
      return res.status(500).json({
        success: false,
        message: "Failed to activate snapshot",
      });
    }
  }

  async restoreSnapshot(req, res) {
    try {
      const { snapshotId } = req.params;
      const data = await restoreProjectCheckpoint({
        projectId: req.params.id,
        snapshotId,
        userId: req.user.id,
      });
      return res.status(200).json(data);
    } catch (error) {
      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }
      console.error("[restoreSnapshot] Error:", error);
      return res.status(500).json({
        success: false,
        message: "Failed to restore snapshot checkpoint",
      });
    }
  }

  /**
   * GET /projects/:id/structure-analysis?snapshotId=...
   */
  async getStructureAnalysis(req, res) {
    try {
      const data = await getProjectStructureAnalysis({
        projectId: req.params.id,
        snapshotId: req.query.snapshotId,
        userId: req.user.id,
      });
      return res.status(200).json({ success: true, data });
    } catch (error) {
      if (error instanceof ServiceError) {
        if (error.statusCode === 404) {
          return res.status(200).json({ success: true, data: null });
        }
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }
      console.error(error);
      return res.status(500).json({
        success: false,
        message: "Failed to get architecture analysis",
      });
    }
  }

  /**
   * POST /projects/:id/structure-analysis
   */
  async runStructureAnalysis(req, res) {
    try {
      const queuedJob = await startProjectStructureAnalysis({
        projectId: req.params.id,
        snapshotId: req.body?.snapshotId,
        userId: req.user.id,
      });
      const reused = queuedJob.reused === true;
      const { reused: _reused, ...job } = queuedJob;
      const safeJob = analysisJobResponse(job);

      if (!reused) {
        addJobToQueue("ANALYSIS", job.id).catch((queueError) => {
          console.error("Could not queue architecture analysis", queueError);
        });
      }

      return res.status(reused ? 200 : 201).json({
        success: true,
        reused,
        needsTests: false,
        snapshotId: job.snapshotId,
        job: safeJob,
        data: { job: safeJob },
      });
    } catch (error) {
      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }
      console.error(error);
      return res.status(500).json({
        success: false,
        message: "Failed to start architecture analysis",
      });
    }
  }

  /**
   * POST /projects/:id/architecture/ai-summary
   */
  async getArchitectureAiSummary(req, res) {
    try {
      const { snapshotId, filePath, force } = req.body;
      const data = await getArchitectureAiSummary({
        projectId: req.params.id,
        snapshotId,
        filePath,
        userId: req.user.id,
        force: Boolean(force),
      });
      return res.status(200).json({ success: true, data });
    } catch (error) {
      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }
      console.error(error);
      return res.status(500).json({
        success: false,
        message: "Failed to generate architecture AI summary",
      });
    }
  }

  /**
   * GET /projects/:id/tree
   */
  async getProjectTree(req, res) {
    try {
      const { id } = req.params;
      const result = await getProjectTree(id, req.user.id, { snapshotId: req.query.snapshotId, withMetadata: true });
      return res.status(200).json({ success: true, data: result.tree, snapshotId: result.snapshotId, workspaceRevision: result.workspaceRevision });
    } catch (error) {
      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }
      console.error(error);
      return res.status(500).json({
        success: false,
        message: "Failed to get project tree",
      });
    }
  }

  /**
   * GET /projects/:id/file-content?path=...
   */
  async getFileContent(req, res) {
    try {
      const { id } = req.params;
      const filePath = req.query.path;
      const snapshotId = req.query.snapshotId;

      if (!filePath) {
        return res.status(400).json({
          success: false,
          message: "File path is required as a query parameter",
        });
      }

      const result = await getFileContent(id, req.user.id, filePath, { snapshotId: req.query.snapshotId });
      return res.status(200).json({ success: true, data: result });
    } catch (error) {
      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }
      console.error(error);
      return res.status(500).json({
        success: false,
        message: "Failed to read file content",
      });
    }
  }

  /**
   * PUT /projects/:id/file-content
   */
  async updateFileContent(req, res) {
    try {
      const { id } = req.params;
      const { path: filePath, content } = req.body;

      if (!filePath || typeof content !== "string") {
        return res.status(400).json({
          success: false,
          message: "File path and text content are required",
        });
      }

      const result = await updateFileContent(
        id,
        req.user.id,
        filePath,
        content,
        { snapshotId: req.body.snapshotId, expectedVersion: req.body.expectedVersion,
          expectedWorkspaceRevision: req.body.expectedWorkspaceRevision, requestId: req.body.requestId },
      );
      return res.status(200).json({ success: true, data: result });
    } catch (error) {
      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }
      console.error(error);
      return res.status(500).json({
        success: false,
        message: "Failed to save file content",
      });
    }
  }

  async createFile(req, res) {
    return handleEntryMutation(
      req,
      res,
      createProjectFile,
      "Failed to create file",
    );
  }

  async createFolder(req, res) {
    return handleEntryMutation(
      req,
      res,
      createProjectFolder,
      "Failed to create folder",
    );
  }

  async renameEntry(req, res) {
    return handleEntryMutation(
      req,
      res,
      renameProjectEntry,
      "Failed to rename entry",
    );
  }

  async deleteEntry(req, res) {
    try {
      const filePath = req.query.path || req.body?.path;
      const snapshotId = req.query.snapshotId || req.body?.snapshotId;
      const expectedWorkspaceRevision = req.query.expectedWorkspaceRevision !== undefined
        ? Number(req.query.expectedWorkspaceRevision)
        : req.body?.expectedWorkspaceRevision;
      const expectedVersion = req.query.expectedVersion
        ? (typeof req.query.expectedVersion === "string" ? JSON.parse(req.query.expectedVersion) : req.query.expectedVersion)
        : req.body?.expectedVersion;
      const requestId = req.query.requestId || req.body?.requestId;

      const result = await deleteProjectEntry(
        req.params.id,
        req.user.id,
        filePath,
        {
          snapshotId,
          expectedWorkspaceRevision,
          expectedVersion,
          requestId,
        },
      );
      return res.status(200).json({ success: true, data: result });
    } catch (error) {
      if (error instanceof ServiceError)
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      console.error(error);
      return res
        .status(500)
        .json({ success: false, message: "Failed to delete entry" });
    }
  }

  /**
   * POST /projects/validate-archive
   * Immediate pre-flight validation of uploaded archive language
   */
  async validateArchive(req, res) {
    const file = req.file;
    if (!file) {
      return res
        .status(400)
        .json({ success: false, message: "No file uploaded" });
    }

    const filePath = file.path;
    const fileSource = filePath || file.buffer;

    try {
      const { scanArchiveBomb } =
        await import("../middlewares/upload.middleware.js");
      const { validateArchiveLanguage } =
        await import("../utils/languageDetector.js");

      await scanArchiveBomb(fileSource, file.originalname);
      const result = await validateArchiveLanguage(
        fileSource,
        file.originalname,
      );

      return res.status(200).json({
        success: true,
        isSupported: result.isSupported,
        primaryLanguage: result.primaryLanguage,
        reason: result.reason,
        stats: result.stats,
      });
    } catch (error) {
      return res.status(400).json({
        success: false,
        message: error.message,
      });
    } finally {
      if (filePath && fs.existsSync(filePath)) {
        try {
          fs.unlinkSync(filePath);
        } catch (_) {}
      }
    }
  }

  /**
   * POST /projects/:id/upload-zip
   */
  async uploadZip(req, res) {
    try {
      const { id: projectId } = req.params;
      const file = req.file;

      const result = await uploadProjectZip({
        projectId,
        file,
        userId: req.user.id,
      });

      return res.status(201).json({
        success: true,
        message: "Snapshot and Job created successfully",
        snapshot: {
          id: result.snapshot.id,
          projectId: result.snapshot.projectId,
          source: result.snapshot.source,
          checksum: result.snapshot.checksum,
          storagePath: result.snapshot.storagePath,
          createdAt: result.snapshot.createdAt,
        },
        job: {
          id: result.job.id,
          status: result.job.status,
          progress: result.job.progress,
        },
        file: result.file,
      });
    } catch (error) {
      console.error(error);

      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }

      return res.status(500).json({
        success: false,
        message: "Internal server error",
      });
    }
  }

  async runCoverageAnalysis(req, res) {
    try {
      const { id: projectId } = req.params;
      const { mode } = req.body;

      const targetSnapshot = await resolveCoverageAnalysisSnapshot({
        projectId,
        snapshotId: req.body?.snapshotId,
        userId: req.user.id,
      });

      if (!targetSnapshot.hasJest) {
        return res.status(200).json({
          success: true,
          needsTests: true,
          snapshotId: targetSnapshot.id,
          message:
            "Project has no test files yet. Please create tests before running analysis.",
        });
      }

      const queuedJob = await createCoverageAnalysisJob({
        projectId,
        snapshotId: targetSnapshot.id,
        userId: req.user.id,
        mode: mode || "FULL",
        testType: req.body?.testType,
        requestId: req.get('Idempotency-Key') || req.body?.requestId,
      });
      const reused = queuedJob.reused === true;
      const { reused: _reused, ...job } = queuedJob;

      // Kick-off full async pipeline via Queue
      if (!reused)
        addJobToQueue("RUN_TESTS", job.id).catch((err) => {
          console.error("Error adding RUN_TESTS to queue:", err);
        });

      return res.status(201).json({
        success: true,
        data: {
          job: {
            id: job.id,
            type: job.type,
            snapshotId: job.snapshotId,
            status: job.status,
            progress: job.progress,
            createdAt: job.createdAt,
            updatedAt: job.updatedAt,
          },
        },
      });
    } catch (error) {
      console.error(error);

      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }

      return res.status(500).json({
        success: false,
        message: "Internal server error",
      });
    }
  }

  async buildCfg(req, res) {
    try {
      const { id: projectId } = req.params;
      let snapshotId = req.body?.snapshotId;

      // Auto-resolve to latest snapshot if not provided
      if (!snapshotId) {
        const latestSnapshot = await prisma.projectSnapshot.findFirst({
          where: { projectId },
          orderBy: { createdAt: "desc" },
        });
        if (!latestSnapshot) {
          return res.status(404).json({
            success: false,
            message:
              "No snapshot found for this project. Please upload a project first.",
          });
        }
        snapshotId = latestSnapshot.id;
      }

      const job = await createBuildCfgJob({
        projectId,
        snapshotId,
        userId: req.user.id,
      });

      addJobToQueue("BUILD_CFG", job.id).catch((err) => {
        console.error("Error adding BUILD_CFG to queue:", err);
      });

      return res.status(201).json({
        success: true,
        data: {
          job: {
            id: job.id,
            type: job.type,
            snapshotId: job.snapshotId,
            status: job.status,
            progress: job.progress,
            createdAt: job.createdAt,
            updatedAt: job.updatedAt,
          },
        },
      });
    } catch (error) {
      console.error(error);

      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }

      return res.status(500).json({
        success: false,
        message: "Internal server error",
      });
    }
  }

  async parseCoverageFiles(req, res) {
    try {
      const { id: projectId } = req.params;
      const { snapshotId, coverageReport } = req.body;

      if (!snapshotId || typeof snapshotId !== "string") {
        return res.status(400).json({
          success: false,
          message: "snapshotId is required and must be a string",
        });
      }

      if (!coverageReport || typeof coverageReport !== "object") {
        return res.status(400).json({
          success: false,
          message: "coverageReport is required and must be an object",
        });
      }

      const coverageResult = await parseCoverageFilesForSnapshot({
        projectId,
        snapshotId,
        coverageReport,
        userId: req.user.id,
      });

      return res.status(200).json({
        success: true,
        data: coverageResult,
      });
    } catch (error) {
      console.error(error);

      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }

      return res.status(500).json({
        success: false,
        message: "Internal server error",
      });
    }
  }

  async parseCoverageFunctions(req, res) {
    try {
      const { id: projectId } = req.params;
      const { snapshotId, coverageReport } = req.body;

      if (!snapshotId || typeof snapshotId !== "string") {
        return res.status(400).json({
          success: false,
          message: "snapshotId is required and must be a string",
        });
      }

      if (!coverageReport || typeof coverageReport !== "object") {
        return res.status(400).json({
          success: false,
          message: "coverageReport is required and must be an object",
        });
      }

      const coverageResult = await parseCoverageFunctionsForSnapshot({
        projectId,
        snapshotId,
        coverageReport,
        userId: req.user.id,
      });

      return res.status(201).json({
        success: true,
        data: coverageResult,
      });
    } catch (error) {
      console.error(error);

      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }

      return res.status(500).json({
        success: false,
        message: "Internal server error",
      });
    }
  }

  /**
   * POST /projects/:id/detect-jest
   */
  async detectJestConfig(req, res) {
    try {
      const { id } = req.params;
      const detection = await detectJestConfig(id);

      return res.status(200).json({ success: true, data: detection });
    } catch (error) {
      console.error(error);

      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }

      return res.status(500).json({
        success: false,
        message: error.message,
      });
    }
  }

  /**
   * GET /projects/:id/detect-frameworks
   * Returns detected unit-test frameworks, test file listing, and a recommendation.
   * Handles projects that have no test files gracefully.
   */
  async detectFrameworks(req, res) {
    try {
      const { id } = req.params;
      const userId = req.user.id;
      const data = await detectProjectFrameworks(id, userId);
      return res.status(200).json({ success: true, data });
    } catch (error) {
      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }
      console.error(error);
      return res.status(500).json({ success: false, message: error.message, code: error.code, details: error.details });
    }
  }

  /**
   * GET /projects/:id/missing-test-framework
   */
  async detectMissingTestFramework(req, res) {
    try {
      const { id } = req.params;
      const data = await detectMissingTests(id, req.user.id);
      return res.status(200).json(data);
    } catch (error) {
      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }
      console.error(error);
      return res.status(500).json({ success: false, message: error.message, code: error.code, details: error.details });
    }
  }

  /**
   * POST /projects/:id/detect-playwright
   */
  async detectPlaywrightConfig(req, res) {
    try {
      const { id } = req.params;
      const detection = await detectPlaywrightConfig(id);

      return res.status(200).json({ success: true, data: detection });
    } catch (error) {
      console.error(error);

      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }

      return res.status(500).json({
        success: false,
        message: error.message,
      });
    }
  }

  /**
   * POST /projects/:id/run-playwright
   */
  async runPlaywrightTests(req, res) {
    try {
      const { id: projectId } = req.params;
      const job = await queueSystemTestAnalysis({
        projectId,
        snapshotId: req.body?.snapshotId,
        runner: "playwright",
        userId: req.user.id,
      });

      return res.status(202).json({
        success: true,
        data: {
          job: {
            id: job.id,
            type: job.type,
            snapshotId: job.snapshotId,
            status: job.status,
            progress: job.progress,
            createdAt: job.createdAt,
            updatedAt: job.updatedAt,
          },
        },
      });
    } catch (error) {
      console.error(error);

      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }

      return res.status(500).json({
        success: false,
        message: "Internal server error",
      });
    }
  }

  async getFrameworkRecommendation(req, res) {
    try {
      const data = await getFrameworkRecommendation({
        projectId: req.params.id,
        snapshotId: req.query.snapshotId,
        userId: req.user.id,
      });
      return res.status(200).json({ success: true, data });
    } catch (error) {
      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }
      console.error(error);
      return res
        .status(500)
        .json({ success: false, message: "Internal server error" });
    }
  }

  async selectTestingFramework(req, res) {
    try {
      const data = await selectTestingFramework({
        projectId: req.params.id,
        snapshotId: req.body?.snapshotId,
        framework: req.body?.framework,
        userId: req.user.id,
      });
      return res.status(200).json({ success: true, data });
    } catch (error) {
      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }
      console.error(error);
      return res
        .status(500)
        .json({ success: false, message: "Internal server error" });
    }
  }

  /**
   * POST /projects/:id/run-cypress
   */
  async runCypressTests(req, res) {
    try {
      const job = await queueSystemTestAnalysis({
        projectId: req.params.id,
        snapshotId: req.body?.snapshotId,
        runner: "cypress",
        userId: req.user.id,
      });
      return res.status(202).json({ success: true, data: { job } });
    } catch (error) {
      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }
      console.error(error);
      return res
        .status(500)
        .json({ success: false, message: "Internal server error" });
    }
  }

  /**
   * POST /projects/:id/system-test-analysis
   * Body: { snapshotId?: string, runner?: "playwright" | "cypress" }
   */
  async runSystemTestAnalysis(req, res) {
    try {
      const job = await queueSystemTestAnalysis({
        projectId: req.params.id,
        snapshotId: req.body?.snapshotId,
        runner: req.body?.runner ?? null,
        userId: req.user.id,
      });
      return res.status(202).json({ success: true, data: { job } });
    } catch (error) {
      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }
      console.error(error);
      return res
        .status(500)
        .json({ success: false, message: "Internal server error" });
    }
  }

  /**
   * POST /projects/:id/run-integration-tests
   */
  async runIntegrationTests(req, res) {
    try {
      const { id: projectId } = req.params;
      const { snapshotId } = req.body;

      const { runIntegrationTestPipeline } =
        await import("../services/integrationTest.orchestrator.js");

      const result = await runIntegrationTestPipeline({
        projectId,
        snapshotId,
        userId: req.user.id,
      });

      return res.status(200).json({ success: true, data: result });
    } catch (error) {
      console.error(error);

      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }

      return res.status(500).json({
        success: false,
        message: "Internal server error",
      });
    }
  }

  /**
   * POST /projects/:id/detect-vitest
   */
  async detectVitestConfig(req, res) {
    try {
      const { id } = req.params;
      const detection = await detectVitestConfig(id);

      return res.status(200).json({ success: true, data: detection });
    } catch (error) {
      console.error(error);

      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }

      return res.status(500).json({
        success: false,
        message: "Internal server error",
      });
    }
  }

  /**
   * POST /projects/:id/detect-cypress
   */
  async detectCypressConfig(req, res) {
    try {
      const { id } = req.params;
      const detection = await detectCypressConfig(id);

      return res.status(200).json({ success: true, data: detection });
    } catch (error) {
      console.error(error);

      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }

      return res.status(500).json({
        success: false,
        message: "Internal server error",
      });
    }
  }

  /**
   * GET /projects/:id/system-test/frameworks
   * Detects available System Test frameworks (Playwright, Cypress)
   */
  async detectSystemTestFrameworks(req, res) {
    try {
      const { id: projectId } = req.params;
      const snapshotId = req.query.snapshotId;

      // Verify project ownership
      const project = await prisma.project.findFirst({
        where: { id: projectId, ...membershipWhere(req.user.id) },
        select: { id: true },
      });

      if (!project) {
        return res.status(404).json({
          success: false,
          message: "Project not found or unauthorized",
        });
      }

      // Get snapshot (use latest if not provided)
      const snapshot = await prisma.projectSnapshot.findFirst(
        snapshotId
          ? { where: { id: snapshotId, projectId } }
          : { where: { projectId }, orderBy: { createdAt: "desc" } },
      );

      if (!snapshot) {
        return res.status(404).json({
          success: false,
          message: "No snapshot found for this project",
        });
      }

      if (!snapshot.rootDir) {
        return res.status(409).json({
          success: false,
          message: "Snapshot is not ready for analysis",
        });
      }

      // Detect system test frameworks and sync flags to snapshot
      const detection = await detectSystemTestFrameworksForSnapshot(
        snapshot.id,
        snapshot,
      );

      return res.status(200).json({
        success: true,
        data: {
          ...detection,
          generationSetup: resolveTestGenerationSetup({
            layer: "SYSTEM",
            requestedFramework: detection?.recommendedFramework,
            detection,
          }),
        },
      });
    } catch (error) {
      console.error("[detectSystemTestFrameworks] Error:", error);

      if (error instanceof ServiceError) {
        return res.status(error.statusCode).json({
          success: false,
          message: error.message,
        });
      }

      return res.status(500).json({
        success: false,
        message: "Failed to detect system test frameworks",
      });
    }
  }

  /**
   * DELETE /projects/:id
   */
  async deleteProject(req, res) {
    try {
      const { id } = req.params;
      await deleteProject(id, req.user.id);

      return res
        .status(200)
        .json({ success: true, message: "Project deleted successfully" });
    } catch (error) {
      console.error(error);

      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }

      if (error && error.code === "P2025") {
        return res
          .status(404)
          .json({ success: false, message: "Record not found" });
      }

      return res
        .status(500)
        .json({ success: false, message: "Internal server error" });
    }
  }

  async importGitHub(req, res) {
    try {
      const { id: projectId } = req.params;
      const { owner, repo } = req.body;

      if (!owner || !repo) {
        return res
          .status(400)
          .json({ success: false, message: "Owner and repo are required" });
      }

      const project = await prisma.project.findFirst({
        where: { id: projectId, ...membershipWhere(req.user.id) },
        select: { id: true },
      });

      if (!project) {
        return res
          .status(404)
          .json({ success: false, message: "Project not found" });
      }

      const { enqueueGitHubImportJob } = await import(
        "../services/githubImport.service.js"
      );
      const job = await enqueueGitHubImportJob({
        projectId,
        userId: req.user.id,
        owner,
        repo,
        url: `https://github.com/${owner}/${repo}`,
        useAuth: true,
        isEmailSession: false,
        shallow: false,
      });

      return res.status(202).json({
        success: true,
        message: "Repository import queued",
        jobId: job.id,
        data: {
          job: {
            id: job.id,
            type: job.type,
            projectId: job.projectId,
            snapshotId: job.snapshotId,
            status: job.status,
            progress: job.progress,
            createdAt: job.createdAt,
            updatedAt: job.updatedAt,
          },
        },
      });
    } catch (error) {
      console.error(error);

      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }

      return res
        .status(500)
        .json({ success: false, message: "Internal server error" });
    }
  }

  async runAiSuggest(req, res) {
    try {
      const { id: projectId } = req.params;
      const { snapshotId } = req.body;

      if (!snapshotId || typeof snapshotId !== "string") {
        return res.status(400).json({
          success: false,
          message: "snapshotId is required and must be a string",
        });
      }

      const job = await createAiSuggestJob({
        payloadJson: {model: requestedAiModel(req)},
        projectId,
        snapshotId,
        userId: req.user.id,
      });

      // Kick-off full async pipeline (non-blocking)
      addJobToQueue("AI_SUGGEST", job.id).catch((err) => {
        console.error("Error adding AI_SUGGEST to queue:", err);
      });

      return res.status(202).json({
        success: true,
        data: {
          job: {
            id: job.id,
            type: job.type,
            snapshotId: job.snapshotId,
            status: job.status,
            progress: job.progress,
            createdAt: job.createdAt,
            updatedAt: job.updatedAt,
          },
        },
      });
    } catch (error) {
      console.error(error);

      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }

      return res.status(500).json({
        success: false,
        message: "Internal server error",
      });
    }
  }

  async runAiTests(req, res) {
    try {
      const { id: projectId } = req.params;
      let snapshotId = req.body?.snapshotId;

      if (!snapshotId) {
        const latestSnapshot = await prisma.projectSnapshot.findFirst({
          where: { projectId },
          orderBy: { createdAt: "desc" },
        });
        if (!latestSnapshot) {
          return res.status(404).json({
            success: false,
            message: "No snapshot found for this project",
          });
        }
        snapshotId = latestSnapshot.id;
      }

      const { createAiTestsJob } = await import("../services/job.service.js");
      const { processAiTestsJob } =
        await import("../services/aiTestsJob.service.js");

      const job = await createAiTestsJob({
        model: requestedAiModel(req),
        projectId,
        snapshotId,
        userId: req.user.id,
        mode: req.body.mode || "SKELETON",
        executionMode: req.body.executionMode || "full",
      });

      addJobToQueue("AI_TESTS", job.id).catch((err) => {
        console.error("Error adding AI_TESTS to queue:", err);
      });

      return res.status(202).json({
        success: true,
        data: {
          job: {
            id: job.id,
            type: job.type,
            snapshotId: job.snapshotId,
            status: job.status,
            progress: job.progress,
            createdAt: job.createdAt,
            updatedAt: job.updatedAt,
          },
        },
      });
    } catch (error) {
      console.error(error);

      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }

      return res.status(500).json({
        success: false,
        message: "Internal server error",
      });
    }
  }

  async getCfg(req, res) {
    try {
      const { id: projectId } = req.params;
      let { snapshotId } = req.query;

      // Verify project ownership
      const project = await prisma.project.findFirst({
        where: { id: projectId, ...membershipWhere(req.user.id) },
      });
      if (!project) {
        return res.status(404).json({
          success: false,
          message: "Project not found or unauthorized",
        });
      }

      if (!snapshotId) {
        const latestSnapshot = await prisma.projectSnapshot.findFirst({
          where: { projectId },
          orderBy: { createdAt: "desc" },
        });
        if (!latestSnapshot) {
          return res.status(404).json({
            success: false,
            message: "No snapshot found for this project",
          });
        }
        snapshotId = latestSnapshot.id;
      }

      const cfgs = await prisma.cfg.findMany({
        where: { snapshotId },
      });

      return res.status(200).json({
        success: true,
        data: cfgs,
      });
    } catch (error) {
      console.error(error);
      return res.status(500).json({
        success: false,
        message: "Internal server error",
      });
    }
  }

  async getCc(req, res) {
    try {
      const { id: projectId } = req.params;
      let { snapshotId } = req.query;

      // Verify project ownership
      const project = await prisma.project.findFirst({
        where: { id: projectId, ...membershipWhere(req.user.id) },
      });
      if (!project) {
        return res.status(404).json({
          success: false,
          message: "Project not found or unauthorized",
        });
      }

      if (!snapshotId) {
        const latestSnapshot = await prisma.projectSnapshot.findFirst({
          where: { projectId },
          orderBy: { createdAt: "desc" },
        });
        if (!latestSnapshot) {
          return res.status(404).json({
            success: false,
            message: "No snapshot found for this project",
          });
        }
        snapshotId = latestSnapshot.id;
      }

      const ccs = await prisma.cyclomatic.findMany({
        where: { snapshotId },
        orderBy: { value: "desc" },
      });

      return res.status(200).json({
        success: true,
        data: ccs,
      });
    } catch (error) {
      console.error(error);
      return res.status(500).json({
        success: false,
        message: "Internal server error",
      });
    }
  }

  async getAiTest(req, res) {
    try {
      const { id: projectId, testId } = req.params;

      const aiTest = await getAiTestById({
        projectId,
        testId,
        userId: req.user.id,
      });

      return res.status(200).json({ success: true, data: aiTest });
    } catch (error) {
      console.error(error);

      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }

      return res.status(500).json({
        success: false,
        message: "Internal server error",
      });
    }
  }

  async getAiTests(req, res) {
    try {
      const { id: projectId } = req.params;
      const { page = 1, limit = 10 } = req.query;

      const result = await listAiTests({
        projectId,
        userId: req.user.id,
        page,
        limit,
      });

      return res.status(200).json({ success: true, ...result });
    } catch (error) {
      console.error(error);

      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }

      return res.status(500).json({
        success: false,
        message: "Internal server error",
      });
    }
  }

  async generateIntegrationTest(req, res) {
    try {
      const { id: projectId } = req.params;
      const { snapshotId, framework, force, targetEndpoints } = req.body;

      if (!framework) {
        return res
          .status(400)
          .json({ success: false, message: "Framework is required" });
      }

      const { queueSupertestGeneration } =
        await import("../services/aiTest.service.js");

      const job = await queueSupertestGeneration({
        model: requestedAiModel(req),
        projectId,
        snapshotId,
        userId: req.user.id,
        force,
        targetEndpoints,
      });

      return res.status(202).json({
        success: true,
        data: { job, message: "Supertest integration generation job queued" },
      });
    } catch (error) {
      console.error(error);

      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }

      if (error.status) {
        return res
          .status(error.status)
          .json({ success: false, message: error.message, code: error.code });
      }

      return res.status(500).json({
        success: false,
        message: "Internal server error",
      });
    }
  }

  /**
   * POST /projects/:id/run-vitest
   */
  async runVitestTests(req, res) {
    try {
      const { id: projectId } = req.params;
      const { snapshotId } = req.body;

      // Import job initialization helper
      const { createVitestJob } = await import("../services/job.service.js");

      const job = await createVitestJob({
        projectId,
        snapshotId,
        userId: req.user.id,
      });

      // Push job to queue for background processing (returns immediately to client)
      addJobToQueue("RUN_VITEST_TESTS", job.id).catch((err) => {
        console.error("Error adding RUN_VITEST_TESTS to queue:", err);
      });

      return res.status(202).json({
        success: true,
        data: {
          job: {
            id: job.id,
            type: job.type,
            snapshotId: job.snapshotId,
            status: job.status,
            progress: job.progress,
            createdAt: job.createdAt,
            updatedAt: job.updatedAt,
          },
        },
      });
    } catch (error) {
      console.error(error);

      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }

      return res.status(500).json({
        success: false,
        message: "Internal server error",
      });
    }
  }

  /**
   * POST /projects/:id/vitest-coverage
   */
  async runVitestCoverage(req, res) {
    try {
      const { id: projectId } = req.params;
      const { snapshotId } = req.body;

      const { createVitestCoverageJob } =
        await import("../services/job.service.js");

      const job = await createVitestCoverageJob({
        projectId,
        snapshotId,
        userId: req.user.id,
      });

      addJobToQueue("VITEST_COVERAGE", job.id).catch((err) => {
        console.error("Error adding VITEST_COVERAGE to queue:", err);
      });

      return res.status(202).json({
        success: true,
        data: {
          job: {
            id: job.id,
            type: job.type,
            snapshotId: job.snapshotId,
            status: job.status,
            progress: job.progress,
            createdAt: job.createdAt,
            updatedAt: job.updatedAt,
          },
        },
      });
    } catch (error) {
      console.error(error);

      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }

      return res.status(500).json({
        success: false,
        message: "Internal server error",
      });
    }
  }

  async detectPlaywrightFramework(req, res, next) {
    try {
      const { id } = req.params;
      const result = await detectAndSaveProject(id);
      res.json({
        success: true,
        message: "Playwright detection completed",
        data: result,
      });
    } catch (error) {
      next(error);
    }
  }
  /**
   * POST /projects/:id/cypress-system-test
   */
  async runCypressSystemTests(req, res) {
    try {
      const { id: projectId } = req.params;
      const { snapshotId } = req.body;

      const { createCypressSystemTestJob } =
        await import("../services/job.service.js");

      const job = await createCypressSystemTestJob({
        projectId,
        snapshotId,
        userId: req.user.id,
      });

      addJobToQueue("CYPRESS_SYSTEM_TEST", job.id).catch((err) => {
        console.error("Error adding CYPRESS_SYSTEM_TEST to queue:", err);
      });

      return res.status(202).json({
        success: true,
        data: {
          job: {
            id: job.id,
            type: job.type,
            snapshotId: job.snapshotId,
            status: job.status,
            progress: job.progress,
            createdAt: job.createdAt,
            updatedAt: job.updatedAt,
          },
        },
      });
    } catch (error) {
      console.error(error);

      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }

      return res.status(500).json({
        success: false,
        message: "Internal server error",
      });
    }
  }

  /**
   * POST /projects/:id/cypress-coverage
   */
  async runCypressCoverage(req, res) {
    try {
      const { id: projectId } = req.params;
      const { snapshotId } = req.body;

      const { createCypressSystemCoverageJob } =
        await import("../services/job.service.js");

      const job = await createCypressSystemCoverageJob({
        projectId,
        snapshotId,
        userId: req.user.id,
      });

      addJobToQueue("CYPRESS_SYSTEM_COVERAGE", job.id).catch((err) => {
        console.error("Error adding CYPRESS_SYSTEM_COVERAGE to queue:", err);
      });

      return res.status(202).json({
        success: true,
        data: {
          job: {
            id: job.id,
            type: job.type,
            snapshotId: job.snapshotId,
            status: job.status,
            progress: job.progress,
            createdAt: job.createdAt,
            updatedAt: job.updatedAt,
          },
        },
      });
    } catch (error) {
      console.error(error);

      if (error instanceof ServiceError) {
        return res
          .status(error.statusCode)
          .json({ success: false, message: error.message, code: error.code, details: error.details });
      }

      return res.status(500).json({
        success: false,
        message: "Internal server error",
      });
    }
  }

  /**
   * POST /projects/:id/playwright-test
   */
  async runPlaywrightSystemTests(req, res) {
    try {
      const { id: projectId } = req.params;
      const { snapshotId, testDirectory } = req.body;

      // Late import to avoid circular dependencies
      const { createPlaywrightJob } =
        await import("../services/job.service.js");
      const { addJobToQueue } = await import("../services/queue.service.js");

      // Initialize job
      const job = await createPlaywrightJob({
        projectId,
        snapshotId,
        userId: req.user.id,
        testDirectory,
      });

      // Push job to queue for worker processing
      addJobToQueue("PLAYWRIGHT_SYSTEM_TEST", job.id).catch((err) => {
        console.error("Error adding PLAYWRIGHT_SYSTEM_TEST to queue:", err);
      });

      return res.status(202).json({
        success: true,
        data: {
          job: {
            id: job.id,
            type: job.type,
            status: job.status,
          },
        },
      });
    } catch (error) {
      console.error(error);
      return res
        .status(500)
        .json({ success: false, message: "Internal server error" });
    }
  }
  async runPlaywrightCoverage(req, res, next) {
    try {
      const { id: projectId } = req.params;
      const { snapshotId, testDirectory } = req.body;
      const userId = req.user?.id;

      if (!snapshotId) {
        throw new ServiceError("snapshotId is required", 400);
      }

      const job = await createPlaywrightSystemCoverageJob({
        projectId,
        snapshotId,
        userId,
        testDirectory,
      });

      await addJobToQueue(job.type, job.id, {
        projectId,
        snapshotId,
        userId,
        testDirectory,
      });

      res.status(202).json({
        success: true,
        data: {
          job: {
            id: job.id,
            type: job.type,
            status: job.status,
          },
        },
      });
    } catch (error) {
      next(error);
    }
  }
  /**
   * GET /api/projects/:id/integration/detection
   * Detects integration test frameworks and 4 Permutations state.
   */
  async detectIntegrationFrameworks(req, res, next) {
    try {
      const { id } = req.params;
      const project = await prisma.project.findUnique({
        where: { id },
        include: {
          snapshots: { orderBy: { createdAt: "desc" }, take: 1 },
        },
      });
      if (!project) return res.status(404).json({ success: false, message: "Project not found" });

      const latest = project.snapshots[0];
      const rootDir = latest?.rootDir || latest?.storagePath || project.rootDir;
      const data = await scanIntegration(rootDir);

      return res.status(200).json({ success: true, data });
    } catch (error) {
      next(error);
    }
  }

  /**
   * POST /api/projects/:id/integration/install-dependencies
   * Installs missing dependencies (Supertest/Jest or Playwright API) after user confirmation.
   */
  async installIntegrationDependencies(req, res, next) {
    try {
      const { id } = req.params;
      const { packages, framework } = req.body || {};

      const installResult = await installIntegrationDependenciesService({projectId:id,userId:req.user.id,packages,framework:framework || 'supertest'});
      const updatedDetection = await detectIntegrationFrameworksService({projectId:id,userId:req.user.id});

      return res.status(200).json({
        success: true,
        message: "Dependencies installed successfully",
        installResult,
        detection: updatedDetection,
      });
    } catch (error) {
      next(error);
    }
  }
}

export default new ProjectController();
