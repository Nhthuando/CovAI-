import {
  getAiQuotaStatus,
  resetChannelAiQuotas,
  updateChannelQuotaLimit,
} from "../services/aiQuotaSettings.service.js";
import {
  quotaLimitSchema,
  quotaResetSchema,
} from "../validators/admin.validation.js";
import { extractRequestMetadata } from "../utils/requestMetadata.js";
import { resolveEffectiveAdminFlags } from "../middlewares/admin.middleware.js";

export const getAiQuotas = async (req, res) => {
  try {
    const canManageQuotas = Boolean(
      req.user &&
      !req.user.isSuspended &&
      resolveEffectiveAdminFlags(req.user).isAdmin,
    );
    const snapshot = getAiQuotaStatus({ includeKeyDetails: canManageQuotas });
    return res.status(200).json({
      success: true,
      data: {
        ...snapshot,
        permissions: { canManageQuotas },
      },
    });
  } catch (error) {
    console.error("[aiQuotaSettings] Error fetching AI quotas:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to retrieve AI quota status.",
    });
  }
};

export const resetAiQuotasEndpoint = async (req, res) => {
  try {
    const parsed = quotaResetSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        code: "VALIDATION_ERROR",
        message: "Invalid channelId for quota reset.",
        details: parsed.error.flatten(),
      });
    }

    const channelId = parsed.data.channelId ?? null;
    const { ipAddress, userAgent } = extractRequestMetadata(req);
    const snapshot = await resetChannelAiQuotas({
      actorId: req.user.id,
      channelId,
      ipAddress,
      userAgent,
    });

    return res.status(200).json({
      success: true,
      message: channelId
        ? `Token usage counters reset for channel ${channelId}.`
        : "Token usage counters reset for all Gemini channels.",
      data: {
        ...snapshot,
        permissions: { canManageQuotas: true },
      },
    });
  } catch (error) {
    console.error("[aiQuotaSettings] Error resetting AI quotas:", error);
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to reset AI quota counters.",
    });
  }
};

export const updateAiQuotaLimitEndpoint = async (req, res) => {
  try {
    const parsed = quotaLimitSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({
        success: false,
        code: "VALIDATION_ERROR",
        message:
          "channelId must be a valid Gemini channel and quotaLimit must be a number between 10,000 and 100,000,000 tokens.",
        details: parsed.error.flatten(),
      });
    }

    const { channelId, quotaLimit } = parsed.data;
    const { ipAddress, userAgent } = extractRequestMetadata(req);
    const snapshot = await updateChannelQuotaLimit({
      actorId: req.user.id,
      channelId,
      quotaLimit,
      ipAddress,
      userAgent,
    });

    return res.status(200).json({
      success: true,
      message: `Quota limit updated for channel ${channelId}.`,
      data: {
        ...snapshot,
        permissions: { canManageQuotas: true },
      },
    });
  } catch (error) {
    console.error("[aiQuotaSettings] Error updating quota limit:", error);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Failed to update quota limit.",
    });
  }
};

