import test from "node:test";
import assert from "node:assert/strict";
import {
  ASSIGNABLE_SYSTEM_ROLES,
  SYSTEM_ROLES,
} from "../../../shared/systemRoles.js";
import {
  QUOTA_LIMIT_MAX,
  QUOTA_LIMIT_MIN,
  canEditUserRole,
  canUnlockUser,
  clampPagination,
  formatComputeTimeMs,
  formatJobDuration,
  formatNumber,
  formatTimestamp,
  getChannelKeyModeMeta,
  getChannelStatusMeta,
  getRoleOptionsForUser,
  getSystemRoleBadgeVariant,
  getUserAccountStatus,
  normalizeJobsByStatus,
  reconcileQuotaDrafts,
  validateQuotaLimitInput,
} from "../components/admin/adminWorkspace.utils.js";

test("formatNumber formats finite numbers with commas and falls back to 0", () => {
  assert.equal(formatNumber(0), "0");
  assert.equal(formatNumber(20000), "20,000");
  assert.equal(formatNumber(1234567), "1,234,567");
  assert.equal(formatNumber(null), "0");
  assert.equal(formatNumber(undefined), "0");
  assert.equal(formatNumber(Number.NaN), "0");
});

test("formatComputeTimeMs and formatJobDuration format ms, seconds, minutes, and hours cleanly", () => {
  assert.equal(formatComputeTimeMs(0), "0 ms");
  assert.equal(formatComputeTimeMs(-10), "0 ms");
  assert.equal(formatComputeTimeMs(450), "450 ms");
  assert.equal(formatComputeTimeMs(4000), "4s");
  assert.equal(formatComputeTimeMs(4321), "4.3s");
  assert.equal(formatComputeTimeMs(130_000), "2m 10s");
  assert.equal(formatComputeTimeMs(3_723_000), "1h 2m 3s");

  assert.equal(formatJobDuration({ computeTimeMs: 4321 }), "4.3s");
  assert.equal(
    formatJobDuration({
      computeTimeMs: null,
      startedAt: "2026-12-05T10:00:00.000Z",
      finishedAt: "2026-12-05T10:00:05.000Z",
    }),
    "5s",
  );
  assert.equal(formatJobDuration({ computeTimeMs: null }), "—");
  assert.equal(formatJobDuration(null), "—");
  assert.equal(
    formatJobDuration({
      computeTimeMs: "",
      startedAt: "2026-12-05T10:00:00.000Z",
      finishedAt: "2026-12-05T10:00:08.000Z",
    }),
    "8s",
  );
  assert.equal(
    formatJobDuration({
      computeTimeMs: "   ",
      startedAt: "2026-12-05T10:00:00.000Z",
      finishedAt: "2026-12-05T10:00:12.000Z",
    }),
    "12s",
  );
  assert.equal(formatJobDuration({ computeTimeMs: "" }), "—");
});

test("formatTimestamp handles valid and invalid timestamps", () => {
  assert.equal(formatTimestamp(null), "—");
  assert.equal(formatTimestamp("not-a-date"), "—");
  const formatted = formatTimestamp("2026-12-05T12:30:00.000Z");
  assert.notEqual(formatted, "—");
  assert.match(formatted, /2026/);
});

test("normalizeJobsByStatus maps statuses to semantic variants and handles empty/invalid input", () => {
  assert.deepEqual(normalizeJobsByStatus(null), []);
  const normalized = normalizeJobsByStatus([
    { status: "success", count: 5 },
    { status: "FAILED", count: 2 },
    { status: "RUNNING", count: 1 },
    { status: "PENDING", count: 3 },
    { status: "CUSTOM", count: -4 },
  ]);
  assert.deepEqual(normalized, [
    { status: "SUCCESS", count: 5, badgeVariant: "success", color: "success" },
    { status: "FAILED", count: 2, badgeVariant: "danger", color: "danger" },
    { status: "RUNNING", count: 1, badgeVariant: "info", color: "info" },
    { status: "PENDING", count: 3, badgeVariant: "warning", color: "warning" },
    { status: "CUSTOM", count: 0, badgeVariant: "secondary", color: "neutral" },
  ]);
});

test("getUserAccountStatus and canUnlockUser classify Suspended, Locked, and Active users", () => {
  const nowMs = Date.parse("2026-12-05T12:00:00.000Z");

  assert.deepEqual(
    getUserAccountStatus(
      { isSuspended: true, isLocked: true, lockedUntil: "2026-12-05T13:00:00.000Z" },
      nowMs,
    ),
    { key: "SUSPENDED", label: "Suspended", badgeVariant: "danger" },
  );

  assert.deepEqual(
    getUserAccountStatus(
      { isSuspended: false, isLocked: false, lockedUntil: "2026-12-05T12:15:00.000Z" },
      nowMs,
    ),
    { key: "LOCKED", label: "Locked", badgeVariant: "warning" },
  );

  assert.deepEqual(
    getUserAccountStatus(
      { isSuspended: false, isLocked: true, lockedUntil: null },
      nowMs,
    ),
    { key: "LOCKED", label: "Locked", badgeVariant: "warning" },
  );

  assert.deepEqual(
    getUserAccountStatus(
      { isSuspended: false, isLocked: false, lockedUntil: "2026-12-05T11:59:00.000Z" },
      nowMs,
    ),
    { key: "ACTIVE", label: "Active", badgeVariant: "success" },
  );

  assert.equal(canUnlockUser({ isLocked: true, failedLoginAttempts: 0 }), true);
  assert.equal(canUnlockUser({ isLocked: false, failedLoginAttempts: 3 }), true);
  assert.equal(canUnlockUser({ isLocked: false, failedLoginAttempts: 0 }), false);
  assert.equal(canUnlockUser(null), false);
});

test("canEditUserRole enforces SUPERADMIN-only and self-protection; getRoleOptionsForUser handles OPERATOR", () => {
  assert.equal(
    canEditUserRole({
      actorRole: SYSTEM_ROLES.SUPERADMIN,
      actorIsSuperAdmin: true,
      actorUserId: "sa-1",
      targetUserId: "user-2",
    }),
    true,
  );
  // Self-protection: SUPERADMIN cannot edit their own role
  assert.equal(
    canEditUserRole({
      actorRole: SYSTEM_ROLES.SUPERADMIN,
      actorIsSuperAdmin: true,
      actorUserId: "sa-1",
      targetUserId: "sa-1",
    }),
    false,
  );
  // ADMIN, OPERATOR, USER cannot edit any role
  assert.equal(
    canEditUserRole({
      actorRole: SYSTEM_ROLES.ADMIN,
      actorIsSuperAdmin: false,
      actorUserId: "admin-1",
      targetUserId: "user-2",
    }),
    false,
  );
  assert.equal(
    canEditUserRole({
      actorRole: SYSTEM_ROLES.OPERATOR,
      actorIsSuperAdmin: false,
      actorUserId: "op-1",
      targetUserId: "user-2",
    }),
    false,
  );
  assert.equal(
    canEditUserRole({
      actorRole: SYSTEM_ROLES.USER,
      actorIsSuperAdmin: false,
      actorUserId: "u-1",
      targetUserId: "user-2",
    }),
    false,
  );

  const regularOptions = getRoleOptionsForUser(SYSTEM_ROLES.USER);
  assert.deepEqual(
    regularOptions.map((o) => o.value),
    [...ASSIGNABLE_SYSTEM_ROLES],
  );
  assert.equal(regularOptions.every((o) => o.disabled === false), true);

  const operatorOptions = getRoleOptionsForUser(SYSTEM_ROLES.OPERATOR);
  assert.equal(operatorOptions[0].value, SYSTEM_ROLES.OPERATOR);
  assert.equal(operatorOptions[0].disabled, true);
  assert.deepEqual(
    operatorOptions.slice(1).map((o) => o.value),
    [...ASSIGNABLE_SYSTEM_ROLES],
  );

  assert.equal(getSystemRoleBadgeVariant(SYSTEM_ROLES.SUPERADMIN), "default");
  assert.equal(getSystemRoleBadgeVariant(SYSTEM_ROLES.ADMIN), "info");
  assert.equal(getSystemRoleBadgeVariant(SYSTEM_ROLES.OPERATOR), "warning");
  assert.equal(getSystemRoleBadgeVariant(SYSTEM_ROLES.USER), "secondary");
});

test("clampPagination normalizes empty and multi-page results safely", () => {
  assert.deepEqual(clampPagination({ page: 1, limit: 20, total: 0, totalPages: 0 }), {
    page: 1,
    limit: 20,
    total: 0,
    totalPages: 0,
    displayTotalPages: 1,
    canPrev: false,
    canNext: false,
  });

  assert.deepEqual(clampPagination({ page: 2, limit: 20, total: 55, totalPages: 3 }), {
    page: 2,
    limit: 20,
    total: 55,
    totalPages: 3,
    displayTotalPages: 3,
    canPrev: true,
    canNext: true,
  });

  assert.deepEqual(clampPagination({ page: 5, limit: 20, total: 40, totalPages: 2 }), {
    page: 2,
    limit: 20,
    total: 40,
    totalPages: 2,
    displayTotalPages: 2,
    canPrev: true,
    canNext: false,
  });

  assert.deepEqual(clampPagination({ page: 2, limit: 20, total: 0, totalPages: 0 }), {
    page: 1,
    limit: 20,
    total: 0,
    totalPages: 0,
    displayTotalPages: 1,
    canPrev: false,
    canNext: false,
  });

  assert.deepEqual(clampPagination({ page: 3, limit: 20, total: 10, totalPages: 1 }), {
    page: 1,
    limit: 20,
    total: 10,
    totalPages: 1,
    displayTotalPages: 1,
    canPrev: false,
    canNext: false,
  });
});

test("validateQuotaLimitInput validates [10_000, 100_000_000] whole numbers", () => {
  assert.deepEqual(validateQuotaLimitInput(QUOTA_LIMIT_MIN), {
    valid: true,
    value: QUOTA_LIMIT_MIN,
  });
  assert.deepEqual(validateQuotaLimitInput(String(QUOTA_LIMIT_MAX)), {
    valid: true,
    value: QUOTA_LIMIT_MAX,
  });
  assert.deepEqual(validateQuotaLimitInput(" 550000 "), {
    valid: true,
    value: 550_000,
  });

  assert.equal(validateQuotaLimitInput("").valid, false);
  assert.equal(validateQuotaLimitInput("9999").valid, false);
  assert.equal(validateQuotaLimitInput("100000001").valid, false);
  assert.equal(validateQuotaLimitInput("10000.5").valid, false);
  assert.equal(validateQuotaLimitInput("abc").valid, false);
});

test("reconcileQuotaDrafts initializes, preserves unsaved edits on token ticks, and syncs live limit updates", () => {
  const initial = reconcileQuotaDrafts({}, {}, [
    { channelId: "UNIT_TEST", quotaLimit: 1_000_000 },
    { channelId: "E2E_TEST", quotaLimit: 1_000_000 },
  ]);
  assert.deepEqual(initial.drafts, {
    UNIT_TEST: "1000000",
    E2E_TEST: "1000000",
  });

  // User starts editing UNIT_TEST locally; E2E_TEST receives a live Socket.IO limit update
  const userEditedDrafts = { ...initial.drafts, UNIT_TEST: "750000" };
  const afterSocket = reconcileQuotaDrafts(
    userEditedDrafts,
    initial.serverLimits,
    [
      { channelId: "UNIT_TEST", quotaLimit: 1_000_000 },
      { channelId: "E2E_TEST", quotaLimit: 550_000 },
    ],
  );
  assert.equal(afterSocket.drafts.UNIT_TEST, "750000");
  assert.equal(afterSocket.drafts.E2E_TEST, "550000");
  assert.equal(afterSocket.serverLimits.E2E_TEST, 550_000);

  // Non-finite quotaLimit (NaN / undefined / empty) must not wipe an existing local draft
  const afterNan = reconcileQuotaDrafts(
    { E2E_TEST: "12345" },
    { E2E_TEST: Number.NaN },
    [{ channelId: "E2E_TEST", quotaLimit: Number.NaN }],
  );
  assert.equal(afterNan.drafts.E2E_TEST, "12345");
  assert.equal(Number.isNaN(afterNan.serverLimits.E2E_TEST), true);

  const afterUndefined = reconcileQuotaDrafts(
    { E2E_TEST: "12345" },
    { E2E_TEST: 1_000_000 },
    [{ channelId: "E2E_TEST", quotaLimit: undefined }],
  );
  assert.equal(afterUndefined.drafts.E2E_TEST, "12345");
  assert.equal(afterUndefined.serverLimits.E2E_TEST, 1_000_000);
});

test("getChannelStatusMeta and getChannelKeyModeMeta map all statuses and key modes", () => {
  assert.equal(getChannelStatusMeta("ACTIVE").variant, "success");
  assert.equal(getChannelStatusMeta("WARNING").variant, "warning");
  assert.equal(getChannelStatusMeta("RATE_LIMITED").variant, "danger");
  assert.equal(getChannelStatusMeta("MISSING_KEY").variant, "danger");
  assert.equal(getChannelStatusMeta("OTHER").variant, "secondary");

  assert.equal(getChannelKeyModeMeta("DEDICATED").variant, "success");
  assert.equal(getChannelKeyModeMeta("FALLBACK").variant, "warning");
  assert.equal(getChannelKeyModeMeta("UNCONFIGURED").variant, "danger");
  assert.equal(getChannelKeyModeMeta("OTHER").variant, "secondary");
});
