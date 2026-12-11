import jwt from "jsonwebtoken";
import prisma from "../config/prisma.js";
import {
  isAdminEmail,
  isAdminSystemRole,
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
  const isAdmin =
    isAdminSystemRole(systemRole) || isAdminEmail(user?.email, adminEmails);

  return {
    systemRole: isAdmin ? "ADMIN" : systemRole,
    isAdmin,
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

  if (!flags.isAdmin) {
    return res.status(403).json({
      success: false,
      code: "ADMIN_REQUIRED",
      message: "You are not authorized to access this feature.",
    });
  }

  return next();
};

/**
 * Blocks ADMIN accounts from accessing standard USER workspace routes.
 * Admins may only operate inside the Admin Console (/api/admin, /api/analytics, /api/settings/ai-quotas).
 */
export const blockAdminOnUserRoutes = async (req, res, next) => {
  try {
    if (req.user) {
      const flags = resolveEffectiveAdminFlags(req.user);
      if (flags.isAdmin) {
        return res.status(403).json({
          success: false,
          code: "ADMIN_USER_ROUTE_FORBIDDEN",
          message:
            "Admin accounts can only access the Admin Console and cannot access user workspace resources.",
        });
      }
      return next();
    }

    const tokenQuery = req.query?.token ? `Bearer ${req.query.token}` : null;
    const bearerToken =
      req.header("authorization") || req.header("Authorization") || tokenQuery;
    if (!bearerToken) return next();

    const match = bearerToken.match(/^Bearer\s+(.+)$/i);
    if (!match?.[1] || !process.env.JWT_SECRET) return next();

    let decoded;
    try {
      decoded = jwt.verify(match[1], process.env.JWT_SECRET);
    } catch {
      return next();
    }

    const userId = decoded?.userId || decoded?.id;
    let dbUser = null;
    if (userId && typeof prisma?.user?.findUnique === "function") {
      try {
        dbUser = await prisma.user.findUnique({
          where: { id: userId },
          select: { email: true, systemRole: true },
        });
      } catch {
        dbUser = null;
      }
    }

    const flags = resolveEffectiveAdminFlags({
      systemRole: dbUser?.systemRole ?? decoded?.systemRole,
      email: dbUser?.email ?? decoded?.userEmail ?? decoded?.email,
    });

    if (flags.isAdmin) {
      return res.status(403).json({
        success: false,
        code: "ADMIN_USER_ROUTE_FORBIDDEN",
        message:
          "Admin accounts can only access the Admin Console and cannot access user workspace resources.",
      });
    }

    return next();
  } catch (err) {
    console.error("[blockAdminOnUserRoutes] Guard error:", err);
    return next();
  }
};
