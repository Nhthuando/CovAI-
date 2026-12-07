import crypto from "node:crypto";
import prisma from "../config/prisma.js";

export const ADMIN_AUDIT_ACTIONS = Object.freeze({
  USER_SUSPEND: "USER_SUSPEND",
  USER_UNSUSPEND: "USER_UNSUSPEND",
  USER_UNLOCK: "USER_UNLOCK",
  USER_ROLE_CHANGE: "USER_ROLE_CHANGE",
  USER_AI_QUOTA_RESET: "USER_AI_QUOTA_RESET",
  USER_AI_TOKEN_GRANT: "USER_AI_TOKEN_GRANT",
  USER_AI_QUOTA_UPDATE: "USER_AI_QUOTA_UPDATE",
  AI_DAILY_QUOTA_DEFAULT_UPDATE: "AI_DAILY_QUOTA_DEFAULT_UPDATE",
  AI_QUOTA_LIMIT_UPDATE: "AI_QUOTA_LIMIT_UPDATE",
  AI_QUOTA_RESET: "AI_QUOTA_RESET",
});

const SENSITIVE_AUDIT_KEYS = new Set([
  "passwordhash",
  "refreshtoken",
  "githubaccesstokenenc",
  "passwordresettoken",
  "passwordresetexpires",
  "tokenhash",
  "webhooksecretenc",
  "secret",
]);

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    !(value instanceof Date)
  );
}

function stableStringify(value) {
  if (value === null || value === undefined) return String(value);
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
    .join(",")}}`;
}

/**
 * Recursively clones snapshots, converts Date/BigInt, strips sensitive fields,
 * and returns `undefined` for null/undefined inputs so Prisma 7 `Json?` columns
 * cleanly store SQL NULL without NullableJsonNullValueInput errors.
 */
export function sanitizeAuditSnapshot(snapshot) {
  if (snapshot === null || snapshot === undefined) return undefined;
  if (snapshot instanceof Date) return snapshot.toISOString();
  if (typeof snapshot === "bigint") return snapshot.toString();
  if (typeof snapshot === "number") {
    return Number.isFinite(snapshot) ? snapshot : null;
  }
  if (typeof snapshot !== "object") return snapshot;

  if (Array.isArray(snapshot)) {
    return snapshot.map((item) => {
      const sanitized = sanitizeAuditSnapshot(item);
      return sanitized === undefined ? null : sanitized;
    });
  }

  const cleaned = {};
  for (const [key, value] of Object.entries(snapshot)) {
    if (SENSITIVE_AUDIT_KEYS.has(key.toLowerCase())) continue;
    if (value === undefined) continue;
    if (value === null) {
      cleaned[key] = null;
      continue;
    }
    const sanitizedValue = sanitizeAuditSnapshot(value);
    if (sanitizedValue !== undefined) {
      cleaned[key] = sanitizedValue;
    }
  }
  return cleaned;
}

/**
 * Computes shallow key-level diff `{ [key]: { before, after } }` between sanitized snapshots.
 * Returns `undefined` if both inputs are null/undefined.
 */
export function computeAuditDiff(beforeSnapshot, afterSnapshot) {
  const before = sanitizeAuditSnapshot(beforeSnapshot);
  const after = sanitizeAuditSnapshot(afterSnapshot);

  if (before === undefined && after === undefined) return undefined;

  if (
    (before === undefined || isPlainObject(before)) &&
    (after === undefined || isPlainObject(after))
  ) {
    const keys = new Set([
      ...Object.keys(before || {}),
      ...Object.keys(after || {}),
    ]);
    const diff = {};
    for (const key of keys) {
      const beforeVal = before?.[key];
      const afterVal = after?.[key];
      if (stableStringify(beforeVal) !== stableStringify(afterVal)) {
        diff[key] = {
          before: beforeVal ?? null,
          after: afterVal ?? null,
        };
      }
    }
    return diff;
  }

  if (stableStringify(before) === stableStringify(after)) {
    return {};
  }

  return {
    before: before ?? null,
    after: after ?? null,
  };
}

/**
 * Persists an AdminAuditLog entry using either a Prisma transaction client (`tx`) or `prisma`.
 * Explicitly supplies `id: crypto.randomUUID()` because `AdminAuditLog.id` has no `@default`.
 */
export async function recordAdminAuditLog(dbOrTx, entry = {}) {
  const db = dbOrTx || prisma;
  const action =
    typeof entry?.action === "string" ? entry.action.trim() : "";
  const targetModel =
    typeof entry?.targetModel === "string" ? entry.targetModel.trim() : "";

  if (!action || !targetModel) {
    throw new Error("recordAdminAuditLog requires non-empty action and targetModel.");
  }

  const sanitizedBefore = sanitizeAuditSnapshot(entry.beforeSnapshot);
  const sanitizedAfter = sanitizeAuditSnapshot(entry.afterSnapshot);
  const resolvedDiff =
    entry.diff !== undefined
      ? sanitizeAuditSnapshot(entry.diff)
      : computeAuditDiff(sanitizedBefore, sanitizedAfter);

  const data = {
    id: crypto.randomUUID(),
    actorId: entry.actorId ?? null,
    action,
    targetModel,
    targetId: entry.targetId != null ? String(entry.targetId) : null,
    ipAddress: entry.ipAddress ?? null,
    userAgent: entry.userAgent ?? null,
    ...(sanitizedBefore !== undefined ? { beforeSnapshot: sanitizedBefore } : {}),
    ...(sanitizedAfter !== undefined ? { afterSnapshot: sanitizedAfter } : {}),
    ...(resolvedDiff !== undefined ? { diff: resolvedDiff } : {}),
  };

  return db.adminAuditLog.create({
    data,
    select: {
      id: true,
      actorId: true,
      action: true,
      targetModel: true,
      targetId: true,
      beforeSnapshot: true,
      afterSnapshot: true,
      diff: true,
      ipAddress: true,
      userAgent: true,
      createdAt: true,
    },
  });
}
