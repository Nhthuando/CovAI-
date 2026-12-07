import {
  ASSIGNABLE_SYSTEM_ROLES,
  SYSTEM_ROLES,
  canChangeSystemRole,
  normalizeSystemRole,
} from "../../../../shared/systemRoles.js";

export const QUOTA_LIMIT_MIN = 10_000;
export const QUOTA_LIMIT_MAX = 100_000_000;
export const DEFAULT_ADMIN_PAGE_SIZE = 20;
export const USER_STATUS_FILTERS = Object.freeze([
  "ALL",
  "ACTIVE",
  "SUSPENDED",
  "LOCKED",
]);

export function formatNumber(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return "0";
  return num.toLocaleString("en-US");
}

export function formatComputeTimeMs(ms) {
  const numeric = Number(ms);
  if (!Number.isFinite(numeric) || numeric <= 0) return "0 ms";
  if (numeric < 1_000) return `${Math.round(numeric)} ms`;

  if (numeric < 60_000) {
    const seconds = (numeric / 1_000).toFixed(1).replace(/\.0$/, "");
    return `${seconds}s`;
  }

  const totalSeconds = Math.round(numeric / 1_000);
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}h ${minutes}m ${seconds}s`;
  }
  return `${minutes}m ${seconds}s`;
}

export function formatJobDuration(job) {
  if (!job) return "—";
  const hasComputeTime =
    job.computeTimeMs !== null &&
    job.computeTimeMs !== undefined &&
    typeof job.computeTimeMs !== "boolean" &&
    String(job.computeTimeMs).trim() !== "";
  if (hasComputeTime) {
    const computeMs = Number(job.computeTimeMs);
    if (Number.isFinite(computeMs) && computeMs >= 0) {
      return formatComputeTimeMs(computeMs);
    }
  }
  if (job.startedAt && job.finishedAt) {
    const startMs = new Date(job.startedAt).getTime();
    const endMs = new Date(job.finishedAt).getTime();
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
      return formatComputeTimeMs(endMs - startMs);
    }
  }
  return "—";
}

export function formatTimestamp(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("en-US", {
    month: "short",
    day: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function normalizeJobsByStatus(jobsByStatus) {
  if (!Array.isArray(jobsByStatus)) return [];
  return jobsByStatus.map((entry) => {
    const status = String(entry?.status || "UNKNOWN").toUpperCase();
    const count = Math.max(0, Number(entry?.count) || 0);

    if (status === "SUCCESS" || status === "COMPLETED") {
      return { status, count, badgeVariant: "success", color: "success" };
    }
    if (status === "FAILED" || status === "ERROR" || status === "CANCELLED") {
      return { status, count, badgeVariant: "danger", color: "danger" };
    }
    if (status === "RUNNING" || status === "PROCESSING") {
      return { status, count, badgeVariant: "info", color: "info" };
    }
    if (status === "PENDING" || status === "QUEUED") {
      return { status, count, badgeVariant: "warning", color: "warning" };
    }
    return { status, count, badgeVariant: "secondary", color: "neutral" };
  });
}

export function getUserAccountStatus(user, nowMs = Date.now()) {
  if (user?.isSuspended) {
    return {
      key: "SUSPENDED",
      label: "Suspended",
      badgeVariant: "danger",
    };
  }

  const lockedUntilMs = user?.lockedUntil ? new Date(user.lockedUntil).getTime() : NaN;
  const isLocked = Boolean(
    user?.isLocked || (Number.isFinite(lockedUntilMs) && lockedUntilMs > nowMs),
  );
  if (isLocked) {
    return {
      key: "LOCKED",
      label: "Locked",
      badgeVariant: "warning",
    };
  }

  return {
    key: "ACTIVE",
    label: "Active",
    badgeVariant: "success",
  };
}

export function canUnlockUser(user) {
  if (!user) return false;
  return Boolean(user.isLocked || Number(user.failedLoginAttempts) > 0);
}

export function canEditUserRole({
  actorRole,
  actorIsSuperAdmin = false,
  actorUserId,
  targetUserId,
} = {}) {
  if (!targetUserId || targetUserId === actorUserId) {
    return false;
  }
  const effectiveRole = actorIsSuperAdmin
    ? SYSTEM_ROLES.SUPERADMIN
    : normalizeSystemRole(actorRole);
  return canChangeSystemRole(effectiveRole);
}

export function getRoleOptionsForUser(currentRole) {
  const normalized = normalizeSystemRole(currentRole);
  const options = ASSIGNABLE_SYSTEM_ROLES.map((role) => ({
    value: role,
    label: role,
    disabled: false,
  }));

  if (normalized === SYSTEM_ROLES.OPERATOR) {
    return [
      { value: SYSTEM_ROLES.OPERATOR, label: SYSTEM_ROLES.OPERATOR, disabled: true },
      ...options,
    ];
  }

  return options;
}

export function getSystemRoleBadgeVariant(role) {
  const normalized = normalizeSystemRole(role);
  if (normalized === SYSTEM_ROLES.SUPERADMIN) return "default";
  if (normalized === SYSTEM_ROLES.ADMIN) return "info";
  if (normalized === SYSTEM_ROLES.OPERATOR) return "warning";
  return "secondary";
}

export function clampPagination(pagination) {
  const page = Math.max(1, Number(pagination?.page) || 1);
  const limit = Math.max(1, Number(pagination?.limit) || DEFAULT_ADMIN_PAGE_SIZE);
  const total = Math.max(0, Number(pagination?.total) || 0);
  const rawTotalPages = Number(pagination?.totalPages);
  const totalPages = Number.isFinite(rawTotalPages) && rawTotalPages >= 0
    ? rawTotalPages
    : Math.ceil(total / limit);
  const displayTotalPages = Math.max(1, totalPages);
  const clampedPage = Math.min(page, displayTotalPages);

  return {
    page: clampedPage,
    limit,
    total,
    totalPages,
    displayTotalPages,
    canPrev: clampedPage > 1,
    canNext: clampedPage < totalPages,
  };
}

export function validateQuotaLimitInput(rawValue) {
  const trimmed = String(rawValue ?? "").trim();
  if (!trimmed) {
    return { valid: false, error: "Enter a token limit." };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
    return { valid: false, error: "Token limit must be a whole number." };
  }
  if (parsed < QUOTA_LIMIT_MIN || parsed > QUOTA_LIMIT_MAX) {
    return {
      valid: false,
      error: `Limit must be between ${QUOTA_LIMIT_MIN.toLocaleString("en-US")} and ${QUOTA_LIMIT_MAX.toLocaleString("en-US")} tokens.`,
    };
  }
  return { valid: true, value: parsed };
}

export function reconcileQuotaDrafts(
  prevDrafts = {},
  prevServerLimits = {},
  channels = [],
) {
  const nextDrafts = {};
  const nextServerLimits = {};

  for (const ch of channels || []) {
    if (!ch?.channelId) continue;
    const id = ch.channelId;
    const hasNumericLimit =
      ch.quotaLimit !== null &&
      ch.quotaLimit !== undefined &&
      typeof ch.quotaLimit !== "boolean" &&
      String(ch.quotaLimit).trim() !== "";
    const serverLimit = hasNumericLimit ? Number(ch.quotaLimit) : Number.NaN;
    const serverLimitStr = Number.isFinite(serverLimit) ? String(serverLimit) : "";
    const prevServerLimit = prevServerLimits[id];
    nextServerLimits[id] = Number.isFinite(serverLimit)
      ? serverLimit
      : Number.isFinite(prevServerLimit)
        ? prevServerLimit
        : Number.NaN;

    const hasExistingDraft = Object.prototype.hasOwnProperty.call(prevDrafts, id);

    if (!hasExistingDraft) {
      nextDrafts[id] = serverLimitStr;
    } else if (Number.isFinite(serverLimit) && !Object.is(prevServerLimit, serverLimit)) {
      nextDrafts[id] = serverLimitStr;
    } else {
      nextDrafts[id] = prevDrafts[id];
    }
  }

  return {
    drafts: nextDrafts,
    serverLimits: nextServerLimits,
  };
}

export function getChannelStatusMeta(status) {
  switch (status) {
    case "ACTIVE":
      return { label: "Active", variant: "success", circleColor: "primary" };
    case "WARNING":
      return { label: "Warning", variant: "warning", circleColor: "warning" };
    case "RATE_LIMITED":
      return { label: "Rate Limited", variant: "danger", circleColor: "danger" };
    case "MISSING_KEY":
      return { label: "Missing Key", variant: "danger", circleColor: "danger" };
    default:
      return { label: status || "Unknown", variant: "secondary", circleColor: "neutral" };
  }
}

export function getChannelKeyModeMeta(keyMode) {
  switch (keyMode) {
    case "DEDICATED":
      return { label: "Dedicated", variant: "success" };
    case "FALLBACK":
      return { label: "Fallback", variant: "warning" };
    case "UNCONFIGURED":
      return { label: "Unconfigured", variant: "danger" };
    default:
      return { label: keyMode || "Unknown", variant: "secondary" };
  }
}
