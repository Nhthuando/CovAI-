import prisma from "../config/prisma.js";

const JOB_META_CACHE_MAX = 500;
const jobMetaCache = new Map();

function rememberJobMeta(jobId, meta) {
  if (!jobId || !meta) return;
  if (jobMetaCache.size >= JOB_META_CACHE_MAX) {
    const oldestKey = jobMetaCache.keys().next().value;
    if (oldestKey) jobMetaCache.delete(oldestKey);
  }
  jobMetaCache.set(jobId, {
    projectId: meta.projectId || null,
    userId: meta.userId || null,
  });
}

export async function resolveJobRealtimeRooms(jobId, { projectId = null, userId = null } = {}) {
  if (projectId || userId) {
    rememberJobMeta(jobId, { projectId, userId });
    return { projectId, userId };
  }
  if (!jobId) return { projectId: null, userId: null };

  const cached = jobMetaCache.get(jobId);
  if (cached) return cached;

  try {
    const job = await prisma.job.findUnique({
      where: { id: jobId },
      select: { projectId: true, userId: true },
    });
    if (job) {
      rememberJobMeta(jobId, job);
      return { projectId: job.projectId || null, userId: job.userId || null };
    }
  } catch (err) {
    console.warn(`[jobRealtime] Failed resolving rooms for job ${jobId}:`, err?.message || err);
  }
  return { projectId: null, userId: null };
}

/**
 * Emits a real-time Socket.IO event exclusively to authenticated `project:` and `user:` rooms.
 */
export async function emitJobRealtimeEvent(jobId, eventName, payload, hints = {}) {
  if (!global.io || typeof global.io.to !== "function" || !jobId || !eventName) return false;
  const { projectId, userId } = await resolveJobRealtimeRooms(jobId, hints);
  if (!projectId && !userId) return false;

  const enrichedPayload = {
    jobId,
    ...(projectId ? { projectId } : {}),
    ...payload,
  };

  if (projectId) {
    global.io.to(`project:${projectId}`).emit(eventName, enrichedPayload);
  }
  if (userId) {
    global.io.to(`user:${userId}`).emit(eventName, enrichedPayload);
  }
  return true;
}
