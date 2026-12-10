import prisma from "../config/prisma.js";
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