import { GitHubRepositoryAccessService } from "../services/github.service.js";
import prisma from "../config/prisma.js";
import { enqueueGitHubImportJob } from "../services/githubImport.service.js";
import { ServiceError } from "../utils/serviceError.js";

function formatQueuedJobResponse(job) {
  return {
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
  };
}

export const cloneGitHubRepositoryByUrl = async (req, res) => {
  try {
    const { projectId } = req.params;
    const { url } = req.body;

    if (!url) {
      return res.status(400).json({
        message: "Invalid repository URL provided.",
      });
    }

    const match = url.match(/github\.com\/([^/]+)\/([^/]+)/);
    if (!match) {
      return res.status(400).json({ message: "Invalid GitHub URL format." });
    }

    const owner = match[1];
    const repo = match[2].replace(".git", "");

    // For GitHub sessions only, probe private repo status using acting user's token
    if (req.user?.id && req.user?.authProvider === "github") {
      try {
        const userToken = await GitHubRepositoryAccessService.getGitHubToken(
          req.user.id,
        );
        if (userToken) {
          const apiRes = await fetch(
            `https://api.github.com/repos/${owner}/${repo}`,
            {
              headers: {
                Authorization: `Bearer ${userToken}`,
                Accept: "application/vnd.github.v3+json",
                "User-Agent": "CovAI-App",
              },
            },
          );
          if (apiRes.ok) {
            const repoData = await apiRes.json();
            if (repoData.private) {
              return res
                .status(400)
                .json({ message: "This Repository is private" });
            }
          }
        }
      } catch (_) {}
    }

    const isEmailSession = req.user?.authProvider === "email";
    const job = await enqueueGitHubImportJob({
      projectId,
      userId: req.user.id,
      owner,
      repo,
      url,
      useAuth: false,
      isEmailSession,
      shallow: isEmailSession,
    });

    return res.status(202).json(formatQueuedJobResponse(job));
  } catch (error) {
    console.error("Error queuing GitHub repository URL import:", error);
    if (error instanceof ServiceError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
        code: error.code,
        details: error.details,
      });
    }
    const errMsg = error.message || "";
    if (
      errMsg.includes("This Repository is private") ||
      errMsg.includes("Authentication failed") ||
      errMsg.includes("could not read Username") ||
      errMsg.includes("terminal prompts disabled") ||
      errMsg.includes("Access denied") ||
      errMsg.includes("Repository not found")
    ) {
      return res.status(400).json({ message: "This Repository is private" });
    }
    return res.status(500).json({ message: "Error during repository cloning." });
  }
};

export const importGitHubRepository = async (req, res) => {
  try {
    const userId = req.user.id;
    const { projectId } = req.params;
    const { owner, repo } = req.body;

    if (!owner || !repo) {
      return res.status(400).json({
        message:
          "Invalid repository information provided. Please provide owner and repo.",
      });
    }

    const project = await prisma.project.findUnique({
      where: { id: projectId, ownerId: userId },
      select: { id: true },
    });

    if (!project) {
      return res
        .status(404)
        .json({ message: "Project not found or not accessible." });
    }

    const job = await enqueueGitHubImportJob({
      projectId,
      userId,
      owner,
      repo,
      url: `https://github.com/${owner}/${repo}`,
      useAuth: true,
      isEmailSession: false,
      shallow: false,
    });

    return res.status(202).json(formatQueuedJobResponse(job));
  } catch (error) {
    console.error("Error queuing GitHub repository import:", error);
    if (error instanceof ServiceError) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
        code: error.code,
        details: error.details,
      });
    }
    return res.status(500).json({
      message: "An unexpected error occurred while queuing repository import.",
    });
  }
};
