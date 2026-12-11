import prisma from "../config/prisma.js";
import { resolveEffectiveAdminFlags } from "../middlewares/admin.middleware.js";
import {
  AUTH_PROVIDERS,
  hasGithubRepoWriteScope,
  normalizeAuthProvider,
  parseGithubScopes,
  resolveVersionControlMode,
} from "../../../shared/versionControlMode.js";

export const getUserById = async (userId, { authProvider = null } = {}) => {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      name: true,
      email: true,
      avatarUrl: true,
      jobTitle: true,
      bio: true,
      githubUserId: true,
      githubLogin: true,
      githubOAuthScopes: true,
      lastAuthProvider: true,
      passwordHash: true,
      systemRole: true,
      isSuspended: true,
      aiUsageDate: true,
      aiUsageCount: true,
      aiDailyQuotaLimit: true,
      aiTokenUsage: true,
      aiTokenQuotaLimit: true,
      createdAt: true,
      updatedAt: true,
    },
  });

  if (!user) {
    throw new Error("User not found");
  }

  const effectiveAuthProvider =
    normalizeAuthProvider(authProvider) ||
    normalizeAuthProvider(user.lastAuthProvider) ||
    (!user.passwordHash && user.githubUserId
      ? AUTH_PROVIDERS.GITHUB
      : AUTH_PROVIDERS.EMAIL);
  const githubScopes = parseGithubScopes(user.githubOAuthScopes);
  const { systemRole, isAdmin, isSuperAdmin } =
    resolveEffectiveAdminFlags(user);
  const tokenLimit = Number.isFinite(Number(user.aiTokenQuotaLimit))
    ? Number(user.aiTokenQuotaLimit)
    : 100_000;
  const totalTokens = Number(user.aiTokenUsage || 0);

  return {
    id: user.id,
    name: user.name,
    email: user.email,
    avatarUrl: user.avatarUrl,
    jobTitle: user.jobTitle,
    bio: user.bio,
    githubUserId: user.githubUserId || null,
    githubLogin: user.githubLogin || null,
    githubScopes,
    hasGithubRepoWriteScope: hasGithubRepoWriteScope(githubScopes),
    hasLocalPassword: Boolean(user.passwordHash),
    authProvider: effectiveAuthProvider,
    vcMode: resolveVersionControlMode(effectiveAuthProvider),
    systemRole,
    isSuspended: Boolean(user.isSuspended),
    isAdmin: Boolean(!user.isSuspended && isAdmin),
    isSuperAdmin: Boolean(!user.isSuspended && isSuperAdmin),
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
    aiQuota: {
      dailyLimit:
        user.aiDailyQuotaLimit != null && user.aiDailyQuotaLimit > 0
          ? user.aiDailyQuotaLimit
          : null,
      usedToday: Number(user.aiUsageCount || 0),
      remainingRequests:
        user.aiDailyQuotaLimit != null && user.aiDailyQuotaLimit > 0
          ? Math.max(0, Number(user.aiDailyQuotaLimit) - Number(user.aiUsageCount || 0))
          : null,
      totalTokens,
      tokenLimit,
      remainingTokens: Math.max(0, tokenLimit - totalTokens),
    },
  };
};

export const updateUserService = async (userId, updates = {}) => {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true },
  });

  if (!user) {
    throw new Error("User not found");
  }

  const allowedUpdates = {};
  if (updates.name !== undefined) {
    allowedUpdates.name = updates.name;
  }
  if (updates.avatarUrl !== undefined) {
    // Persist an explicit removal as SQL NULL so profile hydration cannot
    // distinguish it from a stale empty-string value.
    allowedUpdates.avatarUrl = updates.avatarUrl?.trim() || null;
  }
  if (updates.jobTitle !== undefined) {
    allowedUpdates.jobTitle = updates.jobTitle;
  }
  if (updates.bio !== undefined) {
    allowedUpdates.bio = updates.bio;
  }

  const updatedUser = await prisma.user.update({
    where: { id: userId },
    data: allowedUpdates,
    select: {
      id: true,
      name: true,
      email: true,
      avatarUrl: true,
      jobTitle: true,
      bio: true,
      createdAt: true,
      updatedAt: true,
    },
  });

  return {
    id: updatedUser.id,
    name: updatedUser.name,
    email: updatedUser.email,
    avatarUrl: updatedUser.avatarUrl,
    jobTitle: updatedUser.jobTitle,
    bio: updatedUser.bio,
    createdAt: updatedUser.createdAt,
    updatedAt: updatedUser.updatedAt,
  };
};
