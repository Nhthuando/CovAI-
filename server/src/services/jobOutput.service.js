import prisma from "../config/prisma.js";
import { ServiceError } from "../utils/serviceError.js";
import { addJobLog } from "./job.service.js";

export const MAX_DB_OUTPUT_CHARS = 512 * 1024;
const pendingOutputWrites = new Map();

const assertStringField = (value, fieldName) => {
    if (!value || typeof value !== "string" || value.trim().length === 0) {
        throw new ServiceError(`${fieldName} is required`, 400);
    }
};

const capTail = (text, maxChars = MAX_DB_OUTPUT_CHARS) => {
    if (typeof text !== "string") return "";
    return text.length > maxChars ? text.slice(-maxChars) : text;
};

/**
 * Save or replace job output (stdout/stderr).
 */
export const saveJobOutput = async (jobId, { stdout = null, stderr = null } = {}) => {
    assertStringField(jobId, "jobId");

    const job = await prisma.job.findUnique({ where: { id: jobId }, select: { id: true } });
    if (!job) {
        throw new ServiceError("Job not found", 404);
    }

    const data = {};
    if (typeof stdout === "string") data.stdout = capTail(stdout);
    if (typeof stderr === "string") data.stderr = capTail(stderr);

    if (Object.keys(data).length === 0) {
        throw new ServiceError("No output provided", 400);
    }

    const result = await prisma.jobOutput.upsert({
        where: { jobId },
        create: { jobId, ...data },
        update: { ...data },
    });

    await addJobLog(jobId, "INFO", "Job output saved").catch(() => { });
    return result;
};

/**
 * Append text to existing stdout/stderr (serialized per jobId and tail-capped).
 */
export const appendJobOutput = async (jobId, { stdout = null, stderr = null } = {}) => {
    assertStringField(jobId, "jobId");

    const prev = pendingOutputWrites.get(jobId) || Promise.resolve();
    const next = prev.catch(() => {}).then(async () => {
        const job = await prisma.job.findUnique({ where: { id: jobId }, select: { id: true } });
        if (!job) {
            throw new ServiceError("Job not found", 404);
        }

        const existing = await prisma.jobOutput.findUnique({
            where: { jobId },
            select: { stdout: true, stderr: true },
        });

        const newStdout = capTail((existing?.stdout || "") + (typeof stdout === "string" ? stdout : ""));
        const newStderr = capTail((existing?.stderr || "") + (typeof stderr === "string" ? stderr : ""));

        return prisma.jobOutput.upsert({
            where: { jobId },
            create: { jobId, stdout: newStdout, stderr: newStderr },
            update: { stdout: newStdout, stderr: newStderr },
        });
    });

    pendingOutputWrites.set(jobId, next);
    try {
        return await next;
    } finally {
        if (pendingOutputWrites.get(jobId) === next) {
            pendingOutputWrites.delete(jobId);
        }
    }
};

/**
 * Get output for a job.
 */
export const getOutputByJob = async (jobId) => {
    assertStringField(jobId, "jobId");

    const job = await prisma.job.findUnique({ where: { id: jobId }, select: { id: true } });
    if (!job) {
        throw new ServiceError("Job not found", 404);
    }

    const out = await prisma.jobOutput.findUnique({
        where: { jobId },
        select: { jobId: true, stdout: true, stderr: true },
    });
    return out || { jobId, stdout: null, stderr: null };
};

export const getJobOutput = getOutputByJob;
