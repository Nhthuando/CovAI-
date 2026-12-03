import {
  getAiQuotasSnapshot,
  normalizeChannelId,
  resetAiQuotas,
  updateQuotaLimit,
} from "../services/geminiTokenTracker.service.js";

export const getAiQuotas = async (req, res) => {
  try {
    const snapshot = getAiQuotasSnapshot();
    return res.status(200).json({
      success: true,
      data: snapshot,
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
    const { channelId } = req.body || {};
    let resolvedChannel = null;
    if (channelId !== undefined && channelId !== null && String(channelId).trim() !== "") {
      if (String(channelId).trim().toUpperCase() === "ALL") {
        resolvedChannel = "ALL";
      } else {
        resolvedChannel = normalizeChannelId(channelId, { strict: true });
        if (!resolvedChannel) {
          return res.status(400).json({
            success: false,
            message: `Unknown AI quota channel: ${channelId}`,
          });
        }
      }
    }
    const snapshot = resetAiQuotas(resolvedChannel);
    return res.status(200).json({
      success: true,
      message: resolvedChannel && resolvedChannel !== "ALL"
        ? `Token usage counters reset for channel ${resolvedChannel}.`
        : "Token usage counters reset for all Gemini channels.",
      data: snapshot,
    });
  } catch (error) {
    console.error("[aiQuotaSettings] Error resetting AI quotas:", error);
    const statusCode = /Unknown AI quota channel/i.test(error?.message || "") ? 400 : 500;
    return res.status(statusCode).json({
      success: false,
      message: error.message || "Failed to reset AI quota counters.",
    });
  }
};

export const updateAiQuotaLimitEndpoint = async (req, res) => {
  try {
    const { channelId, quotaLimit } = req.body || {};
    if (!channelId) {
      return res.status(400).json({
        success: false,
        message: "channelId is required.",
      });
    }
    const resolvedChannel = normalizeChannelId(channelId, { strict: true });
    if (!resolvedChannel) {
      return res.status(400).json({
        success: false,
        message: `Unknown AI quota channel: ${channelId}`,
      });
    }
    const limitNum = Number(quotaLimit);
    if (!Number.isFinite(limitNum) || !Number.isInteger(limitNum) || limitNum < 10_000 || limitNum > 100_000_000) {
      return res.status(400).json({
        success: false,
        message: "quotaLimit must be an integer between 10,000 and 100,000,000 tokens.",
      });
    }

    const snapshot = updateQuotaLimit(resolvedChannel, limitNum);
    return res.status(200).json({
      success: true,
      message: `Quota limit updated for channel ${resolvedChannel}.`,
      data: snapshot,
    });
  } catch (error) {
    console.error("[aiQuotaSettings] Error updating quota limit:", error);
    return res.status(400).json({
      success: false,
      message: error.message || "Failed to update quota limit.",
    });
  }
};

