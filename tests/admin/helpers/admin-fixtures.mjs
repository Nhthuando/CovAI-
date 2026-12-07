import { randomUUID } from "node:crypto";
import { api, authHeader, loginUser } from "../../helpers/api.mjs";
import { getDb } from "../../helpers/db.mjs";
import { createTestUser } from "../../helpers/fixtures.mjs";

export const GEMINI_CHANNEL_IDS = [
  "UNIT_TEST",
  "INTEGRATION_TEST",
  "E2E_TEST",
  "CHATBOX",
];

export function createFixtureTracker() {
  return {
    userIds: [],
    projectIds: [],
    jobIds: [],
  };
}

export function getTodayInQuotaTimezone(now = new Date()) {
  const timeZone = process.env.AI_QUOTA_TIMEZONE || "Asia/Ho_Chi_Minh";
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/**
 * Registers an isolated qa-auto-* user via API (authentic passwordHash), updates
 * systemRole & non-blocking attributes via Prisma, re-logins to capture a fresh
 * accessToken + refreshCookie reflecting the role, then applies any post-login
 * suspension/lockout overrides.
 */
export async function createUserWithRole(tag, role = "USER", overrides = {}) {
  const {
    name = `QA ${role} ${tag}`,
    password = "P@ssword123",
    isSuspended,
    failedLoginAttempts,
    lockedUntil,
    aiUsageCount,
    aiUsageDate,
    aiTokenUsage,
    tracker,
    skipRelogin = false,
  } = overrides;

  const created = await createTestUser(tag, { name, password });
  if (tracker?.userIds) {
    tracker.userIds.push(created.userId);
  }

  const db = await getDb();
  const preLoginData = {
    systemRole: role,
    ...(aiUsageCount !== undefined ? { aiUsageCount } : {}),
    ...(aiUsageDate !== undefined ? { aiUsageDate } : {}),
    ...(aiTokenUsage !== undefined ? { aiTokenUsage } : {}),
  };

  await db.user.update({
    where: { id: created.userId },
    data: preLoginData,
  });

  let accessToken = created.accessToken;
  let refreshCookie = null;
  let ip = null;

  if (!skipRelogin) {
    const loginRes = await loginUser({ email: created.email, password });
    if (loginRes.status !== 200) {
      throw new Error(
        `createUserWithRole re-login failed for ${created.email} (HTTP ${loginRes.status}): ${JSON.stringify(loginRes.body)}`,
      );
    }
    accessToken = loginRes.accessToken;
    refreshCookie = loginRes.refreshCookie;
    ip = loginRes.ip;
  }

  const postLoginData = {};
  if (isSuspended !== undefined) postLoginData.isSuspended = isSuspended;
  if (failedLoginAttempts !== undefined) postLoginData.failedLoginAttempts = failedLoginAttempts;
  if (lockedUntil !== undefined) postLoginData.lockedUntil = lockedUntil;

  if (Object.keys(postLoginData).length > 0) {
    await db.user.update({
      where: { id: created.userId },
      data: postLoginData,
    });
  }

  return {
    userId: created.userId,
    name,
    email: created.email,
    password,
    systemRole: role,
    accessToken,
    refreshCookie,
    ip,
  };
}

export async function seedProjectAndJob(
  userId,
  tag,
  {
    status = "SUCCESS",
    computeTimeMs = 1234,
    type = "ANALYSIS",
    startedAt = new Date(Date.now() - 5000),
    finishedAt = status === "SUCCESS" || status === "FAILED" ? new Date() : null,
    tracker,
  } = {},
) {
  const db = await getDb();
  const suffix = randomUUID().slice(0, 8);
  const project = await db.project.create({
    data: {
      ownerId: userId,
      name: `qa-auto-${tag}-${suffix}`,
    },
  });

  if (tracker?.projectIds) {
    tracker.projectIds.push(project.id);
  }

  const job = await db.job.create({
    data: {
      projectId: project.id,
      userId,
      type,
      status,
      progress: status === "SUCCESS" ? 100 : 0,
      computeTimeMs,
      startedAt,
      finishedAt,
    },
  });

  if (tracker?.jobIds) {
    tracker.jobIds.push(job.id);
  }

  return { project, job };
}

export async function cleanupAdminFixtures({
  userIds = [],
  projectIds = [],
  jobIds = [],
} = {}) {
  const uniqueUserIds = [...new Set(userIds.filter(Boolean))];
  const uniqueProjectIds = [...new Set(projectIds.filter(Boolean))];
  const uniqueJobIds = [...new Set(jobIds.filter(Boolean))];

  if (
    uniqueUserIds.length === 0 &&
    uniqueProjectIds.length === 0 &&
    uniqueJobIds.length === 0
  ) {
    return;
  }

  const db = await getDb();

  if (uniqueUserIds.length > 0) {
    await db.adminAuditLog.deleteMany({
      where: {
        OR: [
          { actorId: { in: uniqueUserIds } },
          { targetId: { in: uniqueUserIds } },
        ],
      },
    });
  }

  const jobOr = [];
  if (uniqueJobIds.length > 0) jobOr.push({ id: { in: uniqueJobIds } });
  if (uniqueProjectIds.length > 0) jobOr.push({ projectId: { in: uniqueProjectIds } });
  if (uniqueUserIds.length > 0) jobOr.push({ userId: { in: uniqueUserIds } });

  if (jobOr.length > 0) {
    await db.job.deleteMany({
      where: { OR: jobOr },
    });
  }

  const projectOr = [];
  if (uniqueProjectIds.length > 0) projectOr.push({ id: { in: uniqueProjectIds } });
  if (uniqueUserIds.length > 0) projectOr.push({ ownerId: { in: uniqueUserIds } });

  if (projectOr.length > 0) {
    await db.project.deleteMany({
      where: { OR: projectOr },
    });
  }

  if (uniqueUserIds.length > 0) {
    await db.user.deleteMany({
      where: { id: { in: uniqueUserIds } },
    });
  }
}

export async function captureChannelLimits(adminToken) {
  const res = await api()
    .get("/settings/ai-quotas")
    .set(authHeader(adminToken));
  if (res.status !== 200) {
    throw new Error(`Failed to capture channel limits (HTTP ${res.status}).`);
  }
  const channels = res.body?.data?.channels || [];
  return Object.fromEntries(
    channels.map((ch) => [ch.channelId, ch.quotaLimit]),
  );
}

export async function restoreChannelLimits(adminToken, snapshot) {
  if (!snapshot || !adminToken) return;
  const limits = Array.isArray(snapshot.channels)
    ? Object.fromEntries(snapshot.channels.map((c) => [c.channelId, c.quotaLimit]))
    : snapshot.limits || snapshot;

  for (const [channelId, quotaLimit] of Object.entries(limits)) {
    if (!GEMINI_CHANNEL_IDS.includes(channelId)) continue;
    const numericLimit = Number(quotaLimit);
    if (!Number.isFinite(numericLimit)) continue;
    try {
      await api()
        .patch("/settings/ai-quotas/limit")
        .set(authHeader(adminToken))
        .send({ channelId, quotaLimit: numericLimit });
    } catch (err) {
      console.error(`[admin-fixtures] Failed to restore channel ${channelId}:`, err.message);
    }
  }
}
