import {
  canChangeSystemRole,
  isAdminEmail,
  isAdminSystemRole,
  isSuperAdminSystemRole,
  normalizeSystemRole,
} from "../../../shared/systemRoles.js";
import {
  AUTH_ERROR_CODES,
  AUTH_MESSAGES,
} from "../../../shared/authValidation.js";

/**
 * Parses comma-separated (or Array/Set) ADMIN_EMAILS into a deduplicated lowercase list.
 * Reads process.env.ADMIN_EMAILS dynamically per call so runtime/test overrides take effect.
 */
export function parseAdminEmails(raw = process.env.ADMIN_EMAILS) {
  if (!raw) return [];
  const entries =
    raw instanceof Set || Array.isArray(raw)
      ? [...raw]
      : typeof raw === "string"
        ? raw.split(",")
        : [];
  const normalized = entries
    .filter((item) => typeof item === "string")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  return [...new Set(normalized)];
}

/**
 * Derives authoritative admin flags from SystemRole + ADMIN_EMAILS fallback.
 * Never trusts an unverified client/incoming `user.isAdmin` boolean.
 */
export function resolveEffectiveAdminFlags(
  user,
  adminEmails = parseAdminEmails(),
) {
  const systemRole = normalizeSystemRole(user?.systemRole);
  const isSuperAdmin = isSuperAdminSystemRole(systemRole);
  const isAdmin =
    isAdminSystemRole(systemRole) || isAdminEmail(user?.email, adminEmails);

  return {
    systemRole,
    isAdmin,
    isSuperAdmin,
  };
}

export const requireAdmin = (req, res, next) => {
  if (!req.user?.id) {
    return res.status(401).json({
      success: false,
      message: "Authentication required.",
    });
  }

  if (req.user.isSuspended === true) {
    return res.status(403).json({
      success: false,
      code: AUTH_ERROR_CODES.ACCOUNT_SUSPENDED,
      message: AUTH_MESSAGES.ACCOUNT_SUSPENDED,
    });
  }

  const flags = resolveEffectiveAdminFlags(req.user);
  req.user.systemRole = flags.systemRole;
  req.user.isAdmin = flags.isAdmin;
  req.user.isSuperAdmin = flags.isSuperAdmin;

  if (!flags.isAdmin) {
    return res.status(403).json({
      success: false,
      code: "ADMIN_REQUIRED",
      message: "You are not authorized to access this feature.",
    });
  }

  return next();
};

export const requireSuperAdmin = (req, res, next) => {
  if (!req.user?.id) {
    return res.status(401).json({
      success: false,
      message: "Authentication required.",
    });
  }

  if (req.user.isSuspended === true) {
    return res.status(403).json({
      success: false,
      code: AUTH_ERROR_CODES.ACCOUNT_SUSPENDED,
      message: AUTH_MESSAGES.ACCOUNT_SUSPENDED,
    });
  }

  const flags = resolveEffectiveAdminFlags(req.user);
  req.user.systemRole = flags.systemRole;
  req.user.isAdmin = flags.isAdmin;
  req.user.isSuperAdmin = flags.isSuperAdmin;

  if (!canChangeSystemRole(flags.systemRole)) {
    return res.status(403).json({
      success: false,
      code: "SUPERADMIN_REQUIRED",
      message: "Superadmin access required.",
    });
  }

  return next();
};
