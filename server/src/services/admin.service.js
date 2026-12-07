import prisma from "../config/prisma.js";
import { ServiceError } from "../utils/serviceError.js";
import {
  ADMIN_AUDIT_ACTIONS,
  recordAdminAuditLog,
} from "./adminAuditLog.service.js";
import { getTodayDateString } from "./geminiTokenTracker.service.js";

const DEFAULT_USER_TOKEN_QUOTA = 100_000;
const MAX_USER_TOKEN_QUOTA = 100_000_000;

let runtimeDailyAiQuotaOverride = null;

const ADMIN_USER_SELECT = Object.freeze({
  id: true,
  email: true,
  name: true,
  avatarUrl: true,
  jobTitle: true,
  systemRole: true,
  isSuspended: true,
  failedLoginAttempts: true,
  lockedUntil: true,
  lastAuthProvider: true,
  githubLogin: true,
  githubUserId: true,
  aiUsageCount: true,
  aiUsageDate: true,
  aiDailyQuotaLimit: true,
  aiTokenUsage: true,
  aiTokenQuotaLimit: true,
  createdAt: true,
  updatedAt: true,
  _count: {
    select: {
      projects: true,
      jobs: true,
    },
  },
});

const ADMIN_AI_USAGE_SELECT = Object.freeze({
  id: true,
  email: true,
  name: true,
  systemRole: true,
  isSuspended: true,
  aiUsageCount: true,
  aiUsageDate: true,
  aiDailyQuotaLimit: true,
  aiTokenUsage: true,
  aiTokenQuotaLimit: true,
});

function formatAdminUserRow(user, now = new Date()) {
  const isLocked = Boolean(
    !user.isSuspended && user.lockedUntil && new Date(user.lockedUntil) > now,
  );
  const aiTokenQuotaLimit = Number.isFinite(Number(user.aiTokenQuotaLimit))
    ? Number(user.aiTokenQuotaLimit)
    : DEFAULT_USER_TOKEN_QUOTA;
  const aiTokenUsage = Number(user.aiTokenUsage || 0);
  const authProvider =
    user.lastAuthProvider || (user.githubUserId || user.githubLogin ? "GITHUB" : "EMAIL");

  return {
    id: user.id,
    email: user.email,
    name: user.name,
    avatarUrl: user.avatarUrl ?? null,
    jobTitle: user.jobTitle ?? null,
    systemRole: user.systemRole,
    isSuspended: user.isSuspended,
    failedLoginAttempts: user.failedLoginAttempts,
    lockedUntil: user.lockedUntil,
    isLocked,
    authProvider,
    githubLogin: user.githubLogin ?? null,
    projectCount: user._count?.projects ?? 0,
    jobCount: user._count?.jobs ?? 0,
    aiUsageCount: user.aiUsageCount,
    aiUsageDate: user.aiUsageDate,
    aiDailyQuotaLimit:
      user.aiDailyQuotaLimit != null && user.aiDailyQuotaLimit > 0
        ? user.aiDailyQuotaLimit
        : null,
    aiTokenUsage,
    aiTokenQuotaLimit,
    remainingTokens: Math.max(0, aiTokenQuotaLimit - aiTokenUsage),
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}

function buildSearchFilter(search) {
  const trimmed = typeof search === "string" ? search.trim() : "";
  if (!trimmed) return null;
  return {
    OR: [
      { email: { contains: trimmed, mode: "insensitive" } },
      { name: { contains: trimmed, mode: "insensitive" } },
    ],
  };
}

function buildStatusFilter(status, now) {
  switch (status) {
    case "SUSPENDED":
      return { isSuspended: true };
    case "LOCKED":
      return { isSuspended: false, lockedUntil: { gt: now } };
    case "ACTIVE":
      return {
        isSuspended: false,
        OR: [{ lockedUntil: null }, { lockedUntil: { lte: now } }],
      };
    case "ALL":
    default:
      return null;
  }
}

function buildRoleFilter(role) {
  if (!role || role === "ALL") return null;
  return { systemRole: role };
}

function buildUserOrderBy(sort) {
  switch (sort) {
    case "oldest":
      return [{ createdAt: "asc" }, { id: "asc" }];
    case "ai_tokens":
      return [{ aiTokenUsage: "desc" }, { aiTokenQuotaLimit: "desc" }, { createdAt: "desc" }];
    case "ai_usage":
      return [{ aiUsageCount: "desc" }, { aiTokenUsage: "desc" }, { createdAt: "desc" }];
    case "name":
      return [{ name: "asc" }, { email: "asc" }];
    case "newest":
    default:
      return [{ createdAt: "desc" }, { id: "asc" }];
  }
}

export function getDailyAiQuotaLimit() {
  if (Number.isFinite(runtimeDailyAiQuotaOverride) && runtimeDailyAiQuotaOverride > 0) {
    return runtimeDailyAiQuotaOverride;
  }
  const parsed = Number(process.env.AI_DAILY_QUOTA);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 50;
}

export async function updateDefaultDailyAiQuotaLimit({
  actorId,
  dailyLimit,
  ipAddress = null,
  userAgent = null,
}) {
  const beforeLimit = getDailyAiQuotaLimit();
  runtimeDailyAiQuotaOverride = dailyLimit;

  await recordAdminAuditLog(prisma, {
    actorId,
    action: ADMIN_AUDIT_ACTIONS.AI_DAILY_QUOTA_DEFAULT_UPDATE,
    targetModel: "SystemConfig",
    targetId: "AI_DAILY_QUOTA",
    beforeSnapshot: { dailyLimit: beforeLimit },
    afterSnapshot: { dailyLimit },
    ipAddress,
    userAgent,
  });

  return { dailyLimit };
}

export async function listAdminUsers({
  search = "",
  status = "ALL",
  role = "ALL",
  sort = "newest",
  page = 1,
  limit = 20,
  now = new Date(),
} = {}) {
  const clauses = [
    buildSearchFilter(search),
    buildStatusFilter(status, now),
    buildRoleFilter(role),
  ].filter(Boolean);

  const where =
    clauses.length === 0 ? {} : clauses.length === 1 ? clauses[0] : { AND: clauses };

  const [
    filteredTotal,
    rawUsers,
    totalAll,
    totalActive,
    totalSuspended,
    totalLocked,
    roleCountsRaw,
  ] = await Promise.all([
    prisma.user.count({ where }),
    prisma.user.findMany({
      where,
      orderBy: buildUserOrderBy(sort),
      skip: (page - 1) * limit,
      take: limit,
      select: ADMIN_USER_SELECT,
    }),
    prisma.user.count(),
    prisma.user.count({
      where: {
        isSuspended: false,
        OR: [{ lockedUntil: null }, { lockedUntil: { lte: now } }],
      },
    }),
    prisma.user.count({ where: { isSuspended: true } }),
    prisma.user.count({
      where: { isSuspended: false, lockedUntil: { gt: now } },
    }),
    prisma.user.groupBy({
      by: ["systemRole"],
      _count: { id: true },
    }),
  ]);

  const roleSummary = {
    SUPERADMIN: 0,
    ADMIN: 0,
    OPERATOR: 0,
    USER: 0,
  };
  for (const row of roleCountsRaw) {
    if (row.systemRole in roleSummary) {
      roleSummary[row.systemRole] = row._count.id;
    }
  }

  return {
    users: rawUsers.map((user) => formatAdminUserRow(user, now)),
    pagination: {
      page,
      limit,
      total: filteredTotal,
      totalPages: Math.ceil(filteredTotal / limit),
    },
    summary: {
      total: totalAll,
      active: totalActive,
      suspended: totalSuspended,
      locked: totalLocked,
    },
    roleSummary,
  };
}

export async function getAdminUserDetail({ targetUserId, now = new Date() }) {
  const user = await prisma.user.findUnique({
    where: { id: targetUserId },
    select: {
      ...ADMIN_USER_SELECT,
      bio: true,
      _count: {
        select: {
          projects: true,
          projectMemberships: true,
          jobs: true,
        },
      },
    },
  });

  if (!user) {
    throw new ServiceError("User not found.", 404, "USER_NOT_FOUND");
  }

  const [recentProjects, recentJobs, jobsByStatusRaw, recentAuditLogs] =
    await Promise.all([
      prisma.project.findMany({
        where: { ownerId: targetUserId },
        orderBy: { updatedAt: "desc" },
        take: 5,
        select: {
          id: true,
          name: true,
          lifecycleStatus: true,
          createdAt: true,
          updatedAt: true,
          _count: { select: { snapshots: true, jobs: true } },
        },
      }),
      prisma.job.findMany({
        where: { userId: targetUserId },
        orderBy: { createdAt: "desc" },
        take: 6,
        select: {
          id: true,
          type: true,
          status: true,
          computeTimeMs: true,
          createdAt: true,
          startedAt: true,
          finishedAt: true,
          project: { select: { id: true, name: true } },
        },
      }),
      prisma.job.groupBy({
        by: ["status"],
        where: { userId: targetUserId },
        _count: { id: true },
      }),
      prisma.adminAuditLog.findMany({
        where: { targetModel: "User", targetId: targetUserId },
        orderBy: { createdAt: "desc" },
        take: 8,
        select: {
          id: true,
          action: true,
          beforeSnapshot: true,
          afterSnapshot: true,
          diff: true,
          createdAt: true,
          User: { select: { id: true, name: true, email: true } },
        },
      }),
    ]);

  const usageDate = getTodayDateString();
  const globalDailyLimit = getDailyAiQuotaLimit();
  const formatted = formatAdminUserRow(user, now);
  const customDailyLimit =
    user.aiDailyQuotaLimit != null && user.aiDailyQuotaLimit > 0
      ? user.aiDailyQuotaLimit
      : null;

  return {
    user: {
      ...formatted,
      bio: user.bio ?? null,
      memberProjectCount: user._count?.projectMemberships ?? 0,
      effectiveUsedToday:
        user.aiUsageDate === usageDate ? Number(user.aiUsageCount || 0) : 0,
      effectiveDailyLimit: customDailyLimit ?? globalDailyLimit,
      globalDailyLimit,
    },
    jobsByStatus: jobsByStatusRaw.map((row) => ({
      status: row.status,
      count: row._count.id,
    })),
    recentProjects: recentProjects.map((p) => ({
      id: p.id,
      name: p.name,
      lifecycleStatus: p.lifecycleStatus,
      snapshotCount: p._count?.snapshots ?? 0,
      jobCount: p._count?.jobs ?? 0,
      updatedAt: p.updatedAt,
    })),
    recentJobs,
    recentAuditLogs: recentAuditLogs.map((log) => ({
      id: log.id,
      action: log.action,
      diff: log.diff,
      beforeSnapshot: log.beforeSnapshot,
      afterSnapshot: log.afterSnapshot,
      createdAt: log.createdAt,
      actor: log.User
        ? { id: log.User.id, name: log.User.name, email: log.User.email }
        : null,
    })),
  };
}

export async function suspendUser({
  actorId,
  targetUserId,
  suspended,
  ipAddress = null,
  userAgent = null,
}) {
  if (actorId && actorId === targetUserId) {
    throw new ServiceError(
      "You cannot suspend or unsuspend your own account.",
      400,
      "SELF_ACTION_FORBIDDEN",
    );
  }

  return prisma.$transaction(async (tx) => {
    const existing = await tx.user.findUnique({
      where: { id: targetUserId },
      select: ADMIN_USER_SELECT,
    });
    if (!existing) {
      throw new ServiceError("User not found.", 404, "USER_NOT_FOUND");
    }

    const updated = await tx.user.update({
      where: { id: targetUserId },
      data: {
        isSuspended: suspended,
        ...(suspended ? { refreshToken: null } : {}),
      },
      select: ADMIN_USER_SELECT,
    });

    await recordAdminAuditLog(tx, {
      actorId,
      action: suspended
        ? ADMIN_AUDIT_ACTIONS.USER_SUSPEND
        : ADMIN_AUDIT_ACTIONS.USER_UNSUSPEND,
      targetModel: "User",
      targetId: targetUserId,
      beforeSnapshot: { isSuspended: existing.isSuspended },
      afterSnapshot: { isSuspended: updated.isSuspended },
      ipAddress,
      userAgent,
    });

    return { user: formatAdminUserRow(updated) };
  });
}

export async function unlockUser({
  actorId,
  targetUserId,
  ipAddress = null,
  userAgent = null,
}) {
  return prisma.$transaction(async (tx) => {
    const existing = await tx.user.findUnique({
      where: { id: targetUserId },
      select: ADMIN_USER_SELECT,
    });
    if (!existing) {
      throw new ServiceError("User not found.", 404, "USER_NOT_FOUND");
    }

    const updated = await tx.user.update({
      where: { id: targetUserId },
      data: {
        failedLoginAttempts: 0,
        lockedUntil: null,
      },
      select: ADMIN_USER_SELECT,
    });

    await recordAdminAuditLog(tx, {
      actorId,
      action: ADMIN_AUDIT_ACTIONS.USER_UNLOCK,
      targetModel: "User",
      targetId: targetUserId,
      beforeSnapshot: {
        failedLoginAttempts: existing.failedLoginAttempts,
        lockedUntil: existing.lockedUntil,
      },
      afterSnapshot: {
        failedLoginAttempts: updated.failedLoginAttempts,
        lockedUntil: updated.lockedUntil,
      },
      ipAddress,
      userAgent,
    });

    return { user: formatAdminUserRow(updated) };
  });
}

export async function changeUserRole({
  actorId,
  targetUserId,
  systemRole,
  ipAddress = null,
  userAgent = null,
}) {
  if (actorId && actorId === targetUserId) {
    throw new ServiceError(
      "You cannot change your own system role.",
      400,
      "SELF_ROLE_CHANGE_FORBIDDEN",
    );
  }

  return prisma.$transaction(async (tx) => {
    const existing = await tx.user.findUnique({
      where: { id: targetUserId },
      select: ADMIN_USER_SELECT,
    });
    if (!existing) {
      throw new ServiceError("User not found.", 404, "USER_NOT_FOUND");
    }

    const updated = await tx.user.update({
      where: { id: targetUserId },
      data: { systemRole },
      select: ADMIN_USER_SELECT,
    });

    await recordAdminAuditLog(tx, {
      actorId,
      action: ADMIN_AUDIT_ACTIONS.USER_ROLE_CHANGE,
      targetModel: "User",
      targetId: targetUserId,
      beforeSnapshot: { systemRole: existing.systemRole },
      afterSnapshot: { systemRole: updated.systemRole },
      ipAddress,
      userAgent,
    });

    return { user: formatAdminUserRow(updated) };
  });
}

export async function listUserAiUsage({
  search = "",
  page = 1,
  limit = 20,
} = {}) {
  const dailyLimit = getDailyAiQuotaLimit();
  const usageDate = getTodayDateString();
  const where = buildSearchFilter(search) || {};

  const [total, rawUsers, tokenTotals] = await Promise.all([
    prisma.user.count({ where }),
    prisma.user.findMany({
      where,
      orderBy: [
        { aiTokenUsage: "desc" },
        { aiTokenQuotaLimit: "desc" },
        { aiUsageCount: "desc" },
        { createdAt: "desc" },
      ],
      skip: (page - 1) * limit,
      take: limit,
      select: ADMIN_AI_USAGE_SELECT,
    }),
    prisma.user.aggregate({
      _sum: { aiTokenQuotaLimit: true, aiTokenUsage: true },
    }),
  ]);

  const users = rawUsers.map((user) => {
    const aiTokenQuotaLimit = Number.isFinite(Number(user.aiTokenQuotaLimit))
      ? Number(user.aiTokenQuotaLimit)
      : DEFAULT_USER_TOKEN_QUOTA;
    const aiTokenUsage = Number(user.aiTokenUsage || 0);
    const customDailyLimit =
      user.aiDailyQuotaLimit != null && user.aiDailyQuotaLimit > 0
        ? user.aiDailyQuotaLimit
        : null;
    return {
      id: user.id,
      email: user.email,
      name: user.name,
      systemRole: user.systemRole,
      isSuspended: user.isSuspended,
      aiUsageCount: user.aiUsageCount,
      effectiveUsedToday:
        user.aiUsageDate === usageDate ? Number(user.aiUsageCount || 0) : 0,
      aiUsageDate: user.aiUsageDate,
      aiDailyQuotaLimit: customDailyLimit,
      effectiveDailyLimit: customDailyLimit ?? dailyLimit,
      aiTokenUsage,
      aiTokenQuotaLimit,
      remainingTokens: Math.max(0, aiTokenQuotaLimit - aiTokenUsage),
    };
  });

  const totalAllocatedTokens = tokenTotals._sum.aiTokenQuotaLimit || 0;
  const totalUsedTokens = tokenTotals._sum.aiTokenUsage || 0;

  return {
    dailyLimit,
    usageDate,
    tokenSummary: {
      totalAllocatedTokens,
      totalUsedTokens,
      totalRemainingTokens: Math.max(0, totalAllocatedTokens - totalUsedTokens),
    },
    users,
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    },
  };
}

export async function grantUserAiTokens({
  actorId,
  targetUserId,
  mode = "ADD",
  tokenAmount,
  dailyRequestLimit,
  note = "",
  ipAddress = null,
  userAgent = null,
}) {
  return prisma.$transaction(async (tx) => {
    const existing = await tx.user.findUnique({
      where: { id: targetUserId },
      select: ADMIN_USER_SELECT,
    });
    if (!existing) {
      throw new ServiceError("User not found.", 404, "USER_NOT_FOUND");
    }

    const currentTokenLimit = Number.isFinite(Number(existing.aiTokenQuotaLimit))
      ? Number(existing.aiTokenQuotaLimit)
      : DEFAULT_USER_TOKEN_QUOTA;

    const updateData = {};
    if (mode === "ADD") {
      const nextLimit = Math.min(MAX_USER_TOKEN_QUOTA, currentTokenLimit + Number(tokenAmount || 0));
      updateData.aiTokenQuotaLimit = nextLimit;
    } else {
      if (tokenAmount !== undefined) {
        updateData.aiTokenQuotaLimit = Math.min(MAX_USER_TOKEN_QUOTA, Math.max(0, Number(tokenAmount)));
      }
      if (dailyRequestLimit !== undefined) {
        updateData.aiDailyQuotaLimit = dailyRequestLimit;
      }
    }

    const updated = await tx.user.update({
      where: { id: targetUserId },
      data: updateData,
      select: ADMIN_USER_SELECT,
    });

    await recordAdminAuditLog(tx, {
      actorId,
      action:
        mode === "ADD"
          ? ADMIN_AUDIT_ACTIONS.USER_AI_TOKEN_GRANT
          : ADMIN_AUDIT_ACTIONS.USER_AI_QUOTA_UPDATE,
      targetModel: "User",
      targetId: targetUserId,
      beforeSnapshot: {
        aiTokenQuotaLimit: currentTokenLimit,
        aiDailyQuotaLimit: existing.aiDailyQuotaLimit ?? null,
      },
      afterSnapshot: {
        aiTokenQuotaLimit: updated.aiTokenQuotaLimit,
        aiDailyQuotaLimit: updated.aiDailyQuotaLimit ?? null,
        ...(mode === "ADD" ? { grantedTokens: Number(tokenAmount || 0) } : {}),
        ...(note ? { note } : {}),
      },
      ipAddress,
      userAgent,
    });

    const globalDailyLimit = getDailyAiQuotaLimit();
    const formatted = formatAdminUserRow(updated);
    const customDailyLimit =
      updated.aiDailyQuotaLimit != null && updated.aiDailyQuotaLimit > 0
        ? updated.aiDailyQuotaLimit
        : null;
    return {
      user: {
        ...formatted,
        effectiveDailyLimit: customDailyLimit ?? globalDailyLimit,
      },
    };
  });
}

export async function resetUserAiQuota({
  actorId,
  targetUserId,
  ipAddress = null,
  userAgent = null,
}) {
  return prisma.$transaction(async (tx) => {
    const existing = await tx.user.findUnique({
      where: { id: targetUserId },
      select: ADMIN_USER_SELECT,
    });
    if (!existing) {
      throw new ServiceError("User not found.", 404, "USER_NOT_FOUND");
    }

    const updated = await tx.user.update({
      where: { id: targetUserId },
      data: {
        aiUsageCount: 0,
        aiUsageDate: null,
      },
      select: ADMIN_USER_SELECT,
    });

    await recordAdminAuditLog(tx, {
      actorId,
      action: ADMIN_AUDIT_ACTIONS.USER_AI_QUOTA_RESET,
      targetModel: "User",
      targetId: targetUserId,
      beforeSnapshot: {
        aiUsageCount: existing.aiUsageCount,
        aiUsageDate: existing.aiUsageDate,
      },
      afterSnapshot: {
        aiUsageCount: updated.aiUsageCount,
        aiUsageDate: updated.aiUsageDate,
      },
      ipAddress,
      userAgent,
    });

    return { user: formatAdminUserRow(updated) };
  });
}
