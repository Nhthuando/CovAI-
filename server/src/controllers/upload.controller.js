import { createHash, randomUUID } from "crypto";
import { fileURLToPath } from "url";
import fs from "fs/promises";
import path from "path";
import { getBucket } from "../config/firebase.js";
import prisma from "../config/prisma.js";
import { scanArchiveBomb } from "../middlewares/upload.middleware.js";
import { validateArchiveLanguage } from "../utils/languageDetector.js";
import { addJobToQueue } from "../services/queue.service.js";
import { createSnapshotIngestJob } from "../services/job.service.js";
import { ServiceError } from "../utils/serviceError.js";

export const uploadZip = async (req, res) => {
  try {
    if (!req.user?.id) {
      return res.status(401).json({ message: "Unauthorized." });
    }

    const { projectId } = req.body;
    const file = req.file;

    if (
      !file ||
      !projectId ||
      typeof projectId !== "string" ||
      projectId.trim().length === 0
    ) {
      return res
        .status(400)
        .json({
          message: "Please provide a compressed archive file and a valid projectId.",
        });
    }

    try {
      await scanArchiveBomb(file.buffer, file.originalname);
      await validateArchiveLanguage(file.buffer, file.originalname);
    } catch (scanError) {
      return res.status(400).json({
        message: scanError.message,
        ...(scanError.violatingFiles && {
          violatingFiles: scanError.violatingFiles,
        }),
      });
    }

    const projectExists = await prisma.project.findFirst({
      where: { id: projectId, ownerId: req.user.id },
    });
    if (!projectExists) {
      return res
        .status(404)
        .json({ message: "Project not found or not authorized." });
    }

    const checksum = createHash("sha256").update(file.buffer).digest("hex");
    const existingSnapshot = await prisma.projectSnapshot.findFirst({
      where: { projectId, checksum },
    });
    if (existingSnapshot) {
      return res
        .status(409)
        .json({ message: "Duplicate snapshot already exists." });
    }

    const safeOriginalName = path
      .basename(file.originalname)
      .replace(/[^a-zA-Z0-9._-]/g, "_");
    const uniqueFileName = `${randomUUID()}-${safeOriginalName}`;
    const storagePath = `projects/${projectId}/${uniqueFileName}`;
    const { snapshot, job } = await createSnapshotIngestJob({
      projectId,
      userId: req.user.id,
      checksum,
      storagePath,
    });

    // Keep the archive in the server temp workspace; the worker owns the long-running upload/extraction.
    const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
    const tempDir = path.join(serverRoot, ".covai-temp");
    const uploadTempPath = path.join(tempDir, `${job.id}.zip`);
    await fs.mkdir(tempDir, { recursive: true });
    await fs.writeFile(uploadTempPath, file.buffer, { flag: "wx" });
    await prisma.job.update({
      where: { id: job.id },
      data: {
        payloadJson: JSON.stringify({
          checksum,
          storagePath,
          uploadTempPath,
          mimeType: file.mimetype,
        }),
      },
    });
    try {
      await addJobToQueue("INGEST", job.id, {
        uploadTempPath,
        mimeType: file.mimetype,
        storagePath,
      });
    } catch (queueError) {
      await fs.rm(uploadTempPath, { force: true }).catch((cleanupError) => {
        console.error(`[UploadJob ${job.id}] Temp archive cleanup failed:`, cleanupError);
      });
      throw queueError;
    }

    // Respond immediately to client
    return res.status(200).json({
      message: "File is uploading and processing in the background!",
      snapshotId: snapshot.id,
      jobId: job.id,
      jobStatus: job.status,
      progress: job.progress,
      file: {
        originalName: file.originalname,
        mimeType: file.mimetype,
        size: file.size,
        storagePath,
      },
    });
  } catch (error) {
    console.error(error);
    if (error instanceof ServiceError) {
      return res.status(error.statusCode).json({ message: error.message });
    }
    return res.status(500).json({ message: "Internal server error!" });
  }
};
