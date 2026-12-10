import { isAdminEmail } from "../middlewares/adminOnly.middleware.js";
import prisma from "../config/prisma.js";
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
      aiUsageDate: true,
      aiUsageCount: true,
      aiTokenUsage: true,
      systemRole: true,
      isSuspended: true,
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
    systemRole: user.systemRole || "USER",
    isAdmin: Boolean(
      !user.isSuspended &&
      (isAdminEmail(user.email) || ["ADMIN", "SUPERADMIN"].includes(user.systemRole)),
    ),
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
    aiQuota: {
      dailyLimit: null,
      usedToday: 0,
      remainingRequests: null,
      totalTokens: user.aiTokenUsage || 0,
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
