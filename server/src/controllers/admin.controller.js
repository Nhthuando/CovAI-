import {
  listAdminUsers,
  getAdminUserDetail,
  suspendUser,
  unlockUser,
  changeUserRole,
  listUserAiUsage,
  updateDefaultDailyAiQuotaLimit,
  resetUserAiQuota,
  grantUserAiTokens,
} from "../services/admin.service.js";
import {
  adminUsersQuerySchema,
  adminAiUsageQuerySchema,
  suspendUserSchema,
  changeUserRoleSchema,
  grantUserAiTokensSchema,
  updateDefaultDailyQuotaSchema,
} from "../validators/admin.validation.js";
import { extractRequestMetadata } from "../utils/requestMetadata.js";
import { ServiceError } from "../utils/serviceError.js";

function parseWithSchema(schema, value, message = "Invalid request.") {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new ServiceError(
      message,
      400,
      "VALIDATION_ERROR",
      parsed.error.flatten(),
    );
  }
  return parsed.data;
}

function handleAdminError(res, error, fallbackMessage) {
  if (error instanceof ServiceError || error?.statusCode) {
    return res.status(error.statusCode || 400).json({
      success: false,
      code: error.code || "BAD_REQUEST",
      message: error.message,
      ...(error.details ? { details: error.details } : {}),
    });
  }
  console.error(`[AdminController] ${fallbackMessage}:`, error);
  return res.status(500).json({
    success: false,
    code: "INTERNAL_ERROR",
    message: fallbackMessage,
  });
}

export const getUsers = async (req, res) => {
  try {
    const query = parseWithSchema(
      adminUsersQuerySchema,
      req.query || {},
      "Invalid user query parameters.",
    );
    const data = await listAdminUsers(query);
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return handleAdminError(res, error, "Failed to retrieve users.");
  }
};

export const getUserDetailController = async (req, res) => {
  try {
    const data = await getAdminUserDetail({
      targetUserId: req.params.userId,
    });
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return handleAdminError(res, error, "Failed to retrieve user details.");
  }
};

export const suspendUserController = async (req, res) => {
  try {
    const { suspended } = parseWithSchema(
      suspendUserSchema,
      req.body || {},
      "suspended must be a boolean.",
    );
    const { ipAddress, userAgent } = extractRequestMetadata(req);
    const data = await suspendUser({
      actorId: req.user.id,
      targetUserId: req.params.userId,
      suspended,
      ipAddress,
      userAgent,
    });
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return handleAdminError(res, error, "Failed to update user suspension.");
  }
};

export const unlockUserController = async (req, res) => {
  try {
    const { ipAddress, userAgent } = extractRequestMetadata(req);
    const data = await unlockUser({
      actorId: req.user.id,
      targetUserId: req.params.userId,
      ipAddress,
      userAgent,
    });
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return handleAdminError(res, error, "Failed to unlock user account.");
  }
};

export const updateUserRoleController = async (req, res) => {
  try {
    const { systemRole } = parseWithSchema(
      changeUserRoleSchema,
      req.body || {},
      "Invalid systemRole.",
    );
    const { ipAddress, userAgent } = extractRequestMetadata(req);
    const data = await changeUserRole({
      actorId: req.user.id,
      targetUserId: req.params.userId,
      systemRole,
      ipAddress,
      userAgent,
    });
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return handleAdminError(res, error, "Failed to update user system role.");
  }
};

export const getAiUsage = async (req, res) => {
  try {
    const query = parseWithSchema(
      adminAiUsageQuerySchema,
      req.query || {},
      "Invalid AI usage query parameters.",
    );
    const data = await listUserAiUsage(query);
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return handleAdminError(res, error, "Failed to retrieve user AI usage.");
  }
};

export const updateDefaultDailyQuotaController = async (req, res) => {
  try {
    const { dailyLimit } = parseWithSchema(
      updateDefaultDailyQuotaSchema,
      req.body || {},
      "dailyLimit must be an integer between 1 and 100,000.",
    );
    const { ipAddress, userAgent } = extractRequestMetadata(req);
    const data = await updateDefaultDailyAiQuotaLimit({
      actorId: req.user.id,
      dailyLimit,
      ipAddress,
      userAgent,
    });
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return handleAdminError(res, error, "Failed to update default daily AI quota.");
  }
};

export const resetUserAiQuotaController = async (req, res) => {
  try {
    const { ipAddress, userAgent } = extractRequestMetadata(req);
    const data = await resetUserAiQuota({
      actorId: req.user.id,
      targetUserId: req.params.userId,
      ipAddress,
      userAgent,
    });
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return handleAdminError(res, error, "Failed to reset user AI quota.");
  }
};

export const grantUserAiTokensController = async (req, res) => {
  try {
    const payload = parseWithSchema(
      grantUserAiTokensSchema,
      req.body || {},
      "Invalid token allocation payload.",
    );
    const { ipAddress, userAgent } = extractRequestMetadata(req);
    const data = await grantUserAiTokens({
      actorId: req.user.id,
      targetUserId: req.params.userId,
      mode: payload.mode,
      tokenAmount: payload.tokenAmount,
      dailyRequestLimit: payload.dailyRequestLimit,
      note: payload.note,
      ipAddress,
      userAgent,
    });
    return res.status(200).json({ success: true, data });
  } catch (error) {
    return handleAdminError(res, error, "Failed to update user AI token allocation.");
  }
};
