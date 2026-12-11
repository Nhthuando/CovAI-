import prisma from "../config/prisma.js";

const ADMIN_SYSTEM_ROLES = new Set(["ADMIN", "SUPERADMIN"]);

export const isAdminEmail = (email) => {
  const normalized = typeof email === "string" ? email.trim().toLowerCase() : "";
  if (!normalized) return false;
  const adminEmails = (process.env.ADMIN_EMAILS || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  return adminEmails.includes(normalized);
};

export const isUserAdmin = async (userId, email = null) => {
  if (!userId && !email) return false;
  if (userId) {
    try {
      const dbUser = await prisma.user.findUnique({
        where: { id: userId },
        select: { email: true, systemRole: true, isSuspended: true },
      });
      if (dbUser?.isSuspended) return false;
      if (dbUser && ADMIN_SYSTEM_ROLES.has(dbUser.systemRole)) return true;
      if (dbUser?.email && isAdminEmail(dbUser.email)) return true;
    } catch (err) {
      console.warn("[adminOnly] Failed DB admin lookup:", err?.message || err);
    }
  }
  return isAdminEmail(email);
};

/**
 * Admin-only middleware.
 * Authorizes users listed in ADMIN_EMAILS or holding DB systemRole ADMIN/SUPERADMIN (unless suspended).
 */
export const adminOnly = async (req, res, next) => {
  const authorized = await isUserAdmin(req.user?.id, req.user?.email);
  if (!authorized) {
    return res.status(403).json({
      success: false,
      message: "You are not authorized to access this feature.",
    });
  }
  return next();
};
