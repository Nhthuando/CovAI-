import prisma from "../config/prisma.js";
import { getQueueRuntimeTelemetry } from "./queue.service.js";
import { getAiQuotasSnapshot } from "./geminiTokenTracker.service.js";

const AI_JOB_TYPES = ["AI_TESTS", "AI_SUGGEST", "AI_EVALUATION", "AI_EVALUATION_PREPARE"];
/**
 * Retrieve global system overview metrics concurrently.
 */
export const getSystemOverview = async () => {
  const [
    totalUsers,
    totalProjects,
    totalJobs,
    aiUsageAggr,
    computeAggr,
    jobsByStatusRaw,
    jobsByTypeRaw,
    totalAiJobs,
  ] = await Promise.all([
    prisma.user.count(),
    prisma.project.count(),
    prisma.job.count(),
    prisma.user.aggregate({
      _sum: { aiUsageCount: true, aiTokenUsage: true },
    }),
    prisma.job.aggregate({
      _sum: { computeTimeMs: true },
    }),
    prisma.job.groupBy({
      by: ["status"],
      _count: { id: true },
    }),
    prisma.job.groupBy({
      by: ["type"],
      _count: { id: true },
    }),
    prisma.job.count({
      where: { type: { in: AI_JOB_TYPES } },
    }),
  ]);

  let quotaSnap = null;
  try {
    quotaSnap = getAiQuotasSnapshot({ includeKeyDetails: false });
  } catch (err) {
    console.warn("[analytics.service] Unable to read AI quota snapshot:", err?.message || err);
  }

  const trackerRequests = quotaSnap?.summary?.totalRequests || 0;
  const totalAiUsage = Math.max(
    aiUsageAggr?._sum?.aiUsageCount || 0,
    totalAiJobs,
    trackerRequests,
  );
  const totalAiTokens = Math.max(
    aiUsageAggr?._sum?.aiTokenUsage || 0,
    quotaSnap?.summary?.totalEffectiveUsedTokens || 0,
  );
  const totalComputeTimeMs = computeAggr?._sum?.computeTimeMs || 0;

  const jobsByStatus = (jobsByStatusRaw || []).map((item) => ({
    status: item.status,
    count: item._count.id,
  }));
  const jobsByType = (jobsByTypeRaw || [])
    .map((item) => ({
      type: item.type,
      count: item._count.id,
    }))
    .sort((a, b) => b.count - a.count);

  return {
    totalUsers,
    totalProjects,
    totalJobs,
    totalAiUsage,
    totalAiJobs,
    totalAiTokens,
    totalComputeTimeMs,
    jobsByStatus,
    jobsByType,
    geminiUsageSummary: quotaSnap
      ? {
          totalRequests: quotaSnap.summary?.totalRequests || 0,
          totalEffectiveUsedTokens: quotaSnap.summary?.totalEffectiveUsedTokens || 0,
          models: quotaSnap.models || [],
        }
      : { totalRequests: 0, totalEffectiveUsedTokens: 0, models: [] },
  };
};

/**
 * Retrieve top AI active users
 */
export const getTopAiUsers = async (limit = 10) => {
  const safeLimit = Math.min(50, Math.max(1, Number(limit) || 10));
  const [users, aiJobGroups] = await Promise.all([
    prisma.user.findMany({
      orderBy: { aiTokenUsage: "desc" },
      take: safeLimit,
      select: {
        id: true,
        email: true,
        name: true,
        aiUsageCount: true,
        aiTokenUsage: true,
      },
    }),
    prisma.job.groupBy({
      by: ["userId"],
      where: { type: { in: AI_JOB_TYPES } },
      _count: { id: true },
    }),
  ]);

  const jobCountByUser = new Map(
    (aiJobGroups || []).map((row) => [row.userId, row._count?.id || 0]),
  );

  return users.map((u) => ({
    ...u,
    aiJobCount: jobCountByUser.get(u.id) || 0,
  }));
};

/**
 * Retrieve recent jobs list
 */
export const getRecentJobs = async (limit = 10) => {
  const safeLimit = Math.min(50, Math.max(1, Number(limit) || 10));
  return prisma.job.findMany({
    orderBy: { createdAt: "desc" },
    take: safeLimit,
    select: {
      id: true,
      type: true,
      status: true,
      computeTimeMs: true,
      startedAt: true,
      finishedAt: true,
      createdAt: true,
      user: { select: { name: true, email: true } },
      project: { select: { name: true } },
    },
  });
};

/**
 * Retrieve live Database and Redis/Worker infrastructure health.
 * Never invokes raw Redis PING on unready connections so offline queues never stall.
 */
export const getInfrastructureHealth = async ({
  db = prisma,
  getQueueTelemetry = getQueueRuntimeTelemetry,
  pingRedis,
} = {}) => {
  let dbHealth;
  const dbStart = Date.now();
  try {
    await db.$queryRaw`SELECT 1`;
    dbHealth = {
      connected: true,
      latencyMs: Math.max(0, Date.now() - dbStart),
    };
  } catch (error) {
    console.error("[analytics] Database health check failed:", error);
    dbHealth = {
      connected: false,
      latencyMs: null,
    };
  }

  let redisHealth = {
    connected: false,
    workerEnabled: false,
    activeWorkers: 0,
    runnerStatus: "DEGRADED",
  };

  try {
    const telemetry = typeof getQueueTelemetry === "function" ? getQueueTelemetry() : null;
    let connected = Boolean(telemetry?.isRedisConnected);

    if (connected && typeof pingRedis === "function") {
      const pingResult = await pingRedis();
      if (pingResult === false) {
        connected = false;
      }
    }

    const workerEnabled = Boolean(telemetry?.workerEnabled);
    const activeWorkers = Number.isFinite(telemetry?.activeWorkers)
      ? telemetry.activeWorkers
      : 0;
    const runnerStatus = connected
      ? (typeof telemetry?.runnerStatus === "string" && telemetry.runnerStatus
          ? telemetry.runnerStatus
          : workerEnabled
            ? "READY"
            : "API_ONLY")
      : "DEGRADED";

    redisHealth = {
      connected,
      workerEnabled,
      activeWorkers,
      runnerStatus,
    };
  } catch (error) {
    console.error("[analytics] Redis health check failed:", error);
    redisHealth = {
      connected: false,
      workerEnabled: false,
      activeWorkers: 0,
      runnerStatus: "DEGRADED",
    };
  }

  return {
    db: dbHealth,
    redis: redisHealth,
  };
};

/**
 * Build chart-ready analytics series for the Admin Overview dashboard:
 * - 14-day daily job execution trend (success / failed / other)
 * - Top job types with counts and cumulative compute time
 * - User distribution by system role and account status
 * - Platform AI token allocation vs consumption summary
 */
export const getAnalyticsCharts = async (days = 14) => {
  const safeDays = Math.min(30, Math.max(7, Number(days) || 14));
  const now = new Date();
  const startUtc = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (safeDays - 1)),
  );

  const [
    recentWindowJobs,
    jobsByTypeRaw,
    usersByRoleRaw,
    activeUsers,
    suspendedUsers,
    lockedUsers,
    tokenAggr,
  ] = await Promise.all([
    prisma.job.findMany({
      where: { createdAt: { gte: startUtc } },
      select: { status: true, createdAt: true },
    }),
    prisma.job.groupBy({
      by: ["type"],
      _count: { id: true },
      _sum: { computeTimeMs: true },
      orderBy: { _count: { id: "desc" } },
      take: 8,
    }),
    prisma.user.groupBy({
      by: ["systemRole"],
      _count: { id: true },
    }),
    prisma.user.count({
      where: {
        isSuspended: false,
        OR: [{ lockedUntil: null }, { lockedUntil: { lte: now } }],
      },
    }),
    prisma.user.count({ where: { isSuspended: true } }),
    prisma.user.count({ where: { isSuspended: false, lockedUntil: { gt: now } } }),
    prisma.user.aggregate({
      _sum: { aiTokenQuotaLimit: true, aiTokenUsage: true },
    }),
  ]);

  const buckets = new Map();
  for (let i = 0; i < safeDays; i++) {
    const d = new Date(startUtc.getTime() + i * 86_400_000);
    const key = d.toISOString().slice(0, 10);
    const label = d.toLocaleDateString("en-US", {
      month: "short",
      day: "2-digit",
      timeZone: "UTC",
    });
    buckets.set(key, {
      date: key,
      label,
      total: 0,
      success: 0,
      failed: 0,
      other: 0,
    });
  }

  for (const job of recentWindowJobs) {
    if (!job?.createdAt) continue;
    const key = new Date(job.createdAt).toISOString().slice(0, 10);
    const bucket = buckets.get(key);
    if (!bucket) continue;
    bucket.total += 1;
    const st = String(job.status || "").toUpperCase();
    if (st === "SUCCESS" || st === "COMPLETED") {
      bucket.success += 1;
    } else if (st === "FAILED" || st === "ERROR") {
      bucket.failed += 1;
    } else {
      bucket.other += 1;
    }
  }

  const jobsByType = jobsByTypeRaw.map((entry) => ({
    type: entry.type,
    count: entry._count.id,
    computeTimeMs: entry._sum.computeTimeMs || 0,
  }));

  const usersByRole = usersByRoleRaw.map((entry) => ({
    role: entry.systemRole,
    count: entry._count.id,
  }));

  const totalAllocated = tokenAggr._sum.aiTokenQuotaLimit || 0;
  const totalConsumed = tokenAggr._sum.aiTokenUsage || 0;

  return {
    windowDays: safeDays,
    jobsTrend: Array.from(buckets.values()),
    jobsByType,
    usersByRole,
    usersByStatus: {
      active: activeUsers,
      suspended: suspendedUsers,
      locked: lockedUsers,
    },
    tokenPool: {
      totalAllocated,
      totalConsumed,
      totalRemaining: Math.max(0, totalAllocated - totalConsumed),
    },
  };
};