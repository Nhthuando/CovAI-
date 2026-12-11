import prisma from "../config/prisma.js";
import {
  ADMIN_AUDIT_ACTIONS,
  recordAdminAuditLog,
} from "./adminAuditLog.service.js";
import {
  getAiQuotasSnapshot,
  resetAiQuotas,
  updateQuotaLimit,
} from "./geminiTokenTracker.service.js";

function extractChannelAuditState(snapshot, channelId) {
  const channel = (snapshot?.channels || []).find(
    (entry) => entry.channelId === channelId,
  );
  if (!channel) {
    return {
      channelId,
      quotaLimit: null,
      channelTotalTokens: 0,
      effectiveUsedTokens: 0,
      remainingTokens: null,
      requestCount: 0,
      status: "UNKNOWN",
    };
  }
  return {
    channelId: channel.channelId,
    quotaLimit: channel.quotaLimit,
    channelTotalTokens: channel.channelUsedTokens?.totalTokens ?? 0,
    effectiveUsedTokens: channel.effectiveUsedTokens ?? 0,
    remainingTokens: channel.remainingTokens,
    requestCount: channel.channelUsedTokens?.requestCount ?? 0,
    status: channel.status,
  };
}

function extractAllChannelsAuditState(snapshot) {
  const channels = {};
  for (const channel of snapshot?.channels || []) {
    channels[channel.channelId] = {
      quotaLimit: channel.quotaLimit,
      channelTotalTokens: channel.channelUsedTokens?.totalTokens ?? 0,
      effectiveUsedTokens: channel.effectiveUsedTokens ?? 0,
      requestCount: channel.channelUsedTokens?.requestCount ?? 0,
      status: channel.status,
    };
  }
  return {
    scope: "ALL",
    totalEffectiveUsedTokens: snapshot?.summary?.totalEffectiveUsedTokens ?? 0,
    totalRequests: snapshot?.summary?.totalRequests ?? 0,
    channels,
  };
}

export function getAiQuotaStatus(options = {}) {
  return getAiQuotasSnapshot(options);
}

export async function updateChannelQuotaLimit({
  actorId,
  channelId,
  quotaLimit,
  ipAddress = null,
  userAgent = null,
}) {
  const beforeSnapshot = extractChannelAuditState(
    getAiQuotasSnapshot(),
    channelId,
  );
  const snapshot = updateQuotaLimit(channelId, quotaLimit);
  const afterSnapshot = extractChannelAuditState(snapshot, channelId);

  await recordAdminAuditLog(prisma, {
    actorId,
    action: ADMIN_AUDIT_ACTIONS.AI_QUOTA_LIMIT_UPDATE,
    targetModel: "GeminiQuota",
    targetId: channelId,
    beforeSnapshot,
    afterSnapshot,
    ipAddress,
    userAgent,
  });

  return snapshot;
}

export async function resetChannelAiQuotas({
  actorId,
  channelId = null,
  ipAddress = null,
  userAgent = null,
}) {
  const normalizedChannel = channelId || null;
  const beforeSnapshot = normalizedChannel
    ? extractChannelAuditState(getAiQuotasSnapshot(), normalizedChannel)
    : extractAllChannelsAuditState(getAiQuotasSnapshot());

  const snapshot = resetAiQuotas(normalizedChannel);

  const afterSnapshot = normalizedChannel
    ? extractChannelAuditState(snapshot, normalizedChannel)
    : extractAllChannelsAuditState(snapshot);

  await recordAdminAuditLog(prisma, {
    actorId,
    action: ADMIN_AUDIT_ACTIONS.AI_QUOTA_RESET,
    targetModel: "GeminiQuota",
    targetId: normalizedChannel || "ALL",
    beforeSnapshot,
    afterSnapshot,
    ipAddress,
    userAgent,
  });

  return snapshot;
}
