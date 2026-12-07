/**
 * Single Source of Truth for platform-wide SystemRole constants and
 * authorization helpers shared across Server & Client.
 */

export const SYSTEM_ROLES = Object.freeze({
  SUPERADMIN: "SUPERADMIN",
  ADMIN: "ADMIN",
  OPERATOR: "OPERATOR",
  USER: "USER",
});

export const SYSTEM_ROLE_VALUES = Object.freeze([
  SYSTEM_ROLES.SUPERADMIN,
  SYSTEM_ROLES.ADMIN,
  SYSTEM_ROLES.OPERATOR,
  SYSTEM_ROLES.USER,
]);

export const ADMIN_SYSTEM_ROLES = Object.freeze([
  SYSTEM_ROLES.ADMIN,
  SYSTEM_ROLES.SUPERADMIN,
]);

export const ASSIGNABLE_SYSTEM_ROLES = Object.freeze([
  SYSTEM_ROLES.USER,
  SYSTEM_ROLES.ADMIN,
  SYSTEM_ROLES.SUPERADMIN,
]);

export function normalizeSystemRole(role) {
  if (typeof role !== "string") return SYSTEM_ROLES.USER;
  const normalized = role.trim().toUpperCase();
  return SYSTEM_ROLE_VALUES.includes(normalized)
    ? normalized
    : SYSTEM_ROLES.USER;
}

export function isAdminSystemRole(role) {
  return ADMIN_SYSTEM_ROLES.includes(normalizeSystemRole(role));
}

export function isSuperAdminSystemRole(role) {
  return normalizeSystemRole(role) === SYSTEM_ROLES.SUPERADMIN;
}

export function isAdminEmail(email, adminEmails) {
  if (typeof email !== "string") return false;
  const normalizedEmail = email.trim().toLowerCase();
  if (!normalizedEmail || !adminEmails) return false;

  if (adminEmails instanceof Set) {
    for (const entry of adminEmails) {
      if (typeof entry === "string" && entry.trim().toLowerCase() === normalizedEmail) {
        return true;
      }
    }
    return false;
  }

  if (Array.isArray(adminEmails)) {
    return adminEmails.some(
      (entry) =>
        typeof entry === "string" && entry.trim().toLowerCase() === normalizedEmail,
    );
  }

  if (typeof adminEmails === "string") {
    return adminEmails
      .split(",")
      .some((entry) => entry.trim().toLowerCase() === normalizedEmail);
  }

  return false;
}

export function hasAdminAccess(subject = {}, adminEmails = []) {
  const { systemRole, email, isAdmin } = subject || {};
  return Boolean(
    isAdmin ||
      isAdminSystemRole(systemRole) ||
      isAdminEmail(email, adminEmails),
  );
}

export function canChangeSystemRole(actorRole) {
  return isSuperAdminSystemRole(actorRole);
}
