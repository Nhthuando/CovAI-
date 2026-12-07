import { jest } from "@jest/globals";
import jwt from "jsonwebtoken";
import {
  ADMIN_SYSTEM_ROLES,
  ASSIGNABLE_SYSTEM_ROLES,
  SYSTEM_ROLE_VALUES,
  SYSTEM_ROLES,
  canChangeSystemRole,
  hasAdminAccess,
  isAdminEmail,
  isAdminSystemRole,
  isSuperAdminSystemRole,
  normalizeSystemRole,
} from "../../../shared/systemRoles.js";
import {
  AUTH_ERROR_CODES,
  AUTH_MESSAGES,
} from "../../../shared/authValidation.js";
import {
  parseAdminEmails,
  requireAdmin,
  requireSuperAdmin,
  resolveEffectiveAdminFlags,
} from "../middlewares/admin.middleware.js";
import { authMiddleware } from "../middlewares/auth.middleware.js";
import {
  extractClientIp,
  extractRequestMetadata,
} from "../utils/requestMetadata.js";
import {
  ADMIN_AUDIT_ACTIONS,
  computeAuditDiff,
  recordAdminAuditLog,
  sanitizeAuditSnapshot,
} from "../services/adminAuditLog.service.js";
import prisma, { setPrismaClient } from "../config/prisma.js";
import { createAuthTestDatabase } from "./helpers/authTestDatabase.js";
import { createSafeDatabaseFallbackProxy } from "./helpers/databaseSafetySetup.js";

function createMockRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

describe("M1: shared/systemRoles.js SSOT", () => {
  it("exports frozen canonical role constants and excludes OPERATOR from assignable/admin roles", () => {
    expect(Object.isFrozen(SYSTEM_ROLES)).toBe(true);
    expect(Object.isFrozen(SYSTEM_ROLE_VALUES)).toBe(true);
    expect(Object.isFrozen(ADMIN_SYSTEM_ROLES)).toBe(true);
    expect(Object.isFrozen(ASSIGNABLE_SYSTEM_ROLES)).toBe(true);

    expect(SYSTEM_ROLE_VALUES).toEqual(["SUPERADMIN", "ADMIN", "OPERATOR", "USER"]);
    expect(ADMIN_SYSTEM_ROLES).toEqual(["ADMIN", "SUPERADMIN"]);
    expect(ASSIGNABLE_SYSTEM_ROLES).toEqual(["USER", "ADMIN", "SUPERADMIN"]);
    expect(isAdminSystemRole(SYSTEM_ROLES.OPERATOR)).toBe(false);
    expect(isAdminSystemRole(SYSTEM_ROLES.USER)).toBe(false);
    expect(isAdminSystemRole(SYSTEM_ROLES.ADMIN)).toBe(true);
    expect(isAdminSystemRole(SYSTEM_ROLES.SUPERADMIN)).toBe(true);
  });

  it("normalizes roles, checks emails across Array/Set/string, and evaluates hasAdminAccess safely", () => {
    expect(normalizeSystemRole(" superadmin ")).toBe("SUPERADMIN");
    expect(normalizeSystemRole("operator")).toBe("OPERATOR");
    expect(normalizeSystemRole("invalid-role")).toBe("USER");
    expect(normalizeSystemRole(null)).toBe("USER");

    expect(isSuperAdminSystemRole("superadmin")).toBe(true);
    expect(isSuperAdminSystemRole("ADMIN")).toBe(false);
    expect(canChangeSystemRole("SUPERADMIN")).toBe(true);
    expect(canChangeSystemRole("ADMIN")).toBe(false);
    expect(canChangeSystemRole("OPERATOR")).toBe(false);

    expect(isAdminEmail("  ADMIN@Covai.dev ", "ops@covai.dev, admin@covai.dev")).toBe(true);
    expect(isAdminEmail("user@covai.dev", ["ops@covai.dev"])).toBe(false);
    expect(isAdminEmail("Ops@Covai.dev", new Set(["ops@covai.dev"]))).toBe(true);
    expect(isAdminEmail(null, ["ops@covai.dev"])).toBe(false);

    expect(hasAdminAccess(null, ["ops@covai.dev"])).toBe(false);
    expect(hasAdminAccess({ systemRole: "OPERATOR", email: "user@covai.dev" }, [])).toBe(false);
    expect(hasAdminAccess({ systemRole: "USER", email: "ops@covai.dev" }, ["ops@covai.dev"])).toBe(true);
    expect(hasAdminAccess({ systemRole: "ADMIN" }, [])).toBe(true);
    expect(hasAdminAccess({ isAdmin: true }, [])).toBe(true);
  });
});

describe("M1: admin.middleware.js & requestMetadata.js", () => {
  const originalAdminEmails = process.env.ADMIN_EMAILS;

  afterEach(() => {
    if (originalAdminEmails === undefined) delete process.env.ADMIN_EMAILS;
    else process.env.ADMIN_EMAILS = originalAdminEmails;
  });

  it("parses ADMIN_EMAILS dynamically and ignores untrusted user.isAdmin flags", () => {
    process.env.ADMIN_EMAILS = " Admin@Covai.dev, second@covai.dev , admin@covai.dev ";
    expect(parseAdminEmails()).toEqual(["admin@covai.dev", "second@covai.dev"]);

    const forged = resolveEffectiveAdminFlags({
      systemRole: "USER",
      email: "regular@covai.dev",
      isAdmin: true,
    });
    expect(forged).toEqual({
      systemRole: "USER",
      isAdmin: false,
      isSuperAdmin: false,
    });

    const operator = resolveEffectiveAdminFlags({
      systemRole: "OPERATOR",
      email: "operator@covai.dev",
    });
    expect(operator).toEqual({
      systemRole: "OPERATOR",
      isAdmin: false,
      isSuperAdmin: false,
    });

    const envAdmin = resolveEffectiveAdminFlags({
      systemRole: "USER",
      email: "ADMIN@covai.dev",
    });
    expect(envAdmin).toEqual({
      systemRole: "USER",
      isAdmin: true,
      isSuperAdmin: false,
    });
  });

  it("enforces requireAdmin (ADMIN/SUPERADMIN/ADMIN_EMAILS pass, OPERATOR/USER/suspended blocked)", () => {
    process.env.ADMIN_EMAILS = "legacy@covai.dev";

    const unauthRes = createMockRes();
    const unauthNext = jest.fn();
    requireAdmin({ user: null }, unauthRes, unauthNext);
    expect(unauthRes.statusCode).toBe(401);
    expect(unauthNext).not.toHaveBeenCalled();

    const suspendedRes = createMockRes();
    requireAdmin(
      { user: { id: "u1", systemRole: "SUPERADMIN", isSuspended: true } },
      suspendedRes,
      unauthNext,
    );
    expect(suspendedRes.statusCode).toBe(403);
    expect(suspendedRes.body.code).toBe(AUTH_ERROR_CODES.ACCOUNT_SUSPENDED);

    for (const role of ["USER", "OPERATOR"]) {
      const res = createMockRes();
      const next = jest.fn();
      requireAdmin({ user: { id: "u2", systemRole: role, email: "u2@covai.dev" } }, res, next);
      expect(res.statusCode).toBe(403);
      expect(res.body.code).toBe("ADMIN_REQUIRED");
      expect(next).not.toHaveBeenCalled();
    }

    for (const user of [
      { id: "u3", systemRole: "ADMIN", email: "a@covai.dev" },
      { id: "u4", systemRole: "SUPERADMIN", email: "sa@covai.dev" },
      { id: "u5", systemRole: "USER", email: "legacy@covai.dev" },
    ]) {
      const req = { user: { ...user } };
      const res = createMockRes();
      const next = jest.fn();
      requireAdmin(req, res, next);
      expect(next).toHaveBeenCalledTimes(1);
      expect(req.user.isAdmin).toBe(true);
    }
  });

  it("enforces requireSuperAdmin strictly (ADMIN & ADMIN_EMAILS-only get 403)", () => {
    process.env.ADMIN_EMAILS = "legacy@covai.dev";

    for (const user of [
      { id: "u1", systemRole: "ADMIN", email: "a@covai.dev" },
      { id: "u2", systemRole: "USER", email: "legacy@covai.dev" },
      { id: "u3", systemRole: "OPERATOR", email: "op@covai.dev" },
    ]) {
      const res = createMockRes();
      const next = jest.fn();
      requireSuperAdmin({ user: { ...user } }, res, next);
      expect(res.statusCode).toBe(403);
      expect(res.body.code).toBe("SUPERADMIN_REQUIRED");
      expect(next).not.toHaveBeenCalled();
    }

    const req = { user: { id: "sa", systemRole: "SUPERADMIN", email: "sa@covai.dev" } };
    const res = createMockRes();
    const next = jest.fn();
    requireSuperAdmin(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(req.user.isSuperAdmin).toBe(true);
  });

  it("extracts client IP and user-agent metadata cleanly", () => {
    expect(
      extractClientIp({ headers: { "x-forwarded-for": "203.0.113.9, 10.0.0.1" } }),
    ).toBe("203.0.113.9");
    expect(
      extractRequestMetadata({
        ip: "127.0.0.1",
        headers: { "user-agent": "CovAI-Test/1.0" },
      }),
    ).toEqual({
      ipAddress: "127.0.0.1",
      userAgent: "CovAI-Test/1.0",
    });
  });
});

describe("M1: auth.middleware.js DB suspension & partial-mock resilience", () => {
  const originalJwtSecret = process.env.JWT_SECRET;
  const originalFindUnique = prisma.user.findUnique;

  beforeAll(() => {
    process.env.JWT_SECRET = "m1-auth-middleware-secret";
  });

  afterEach(() => {
    prisma.user.findUnique = originalFindUnique;
  });

  afterAll(() => {
    if (originalJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalJwtSecret;
  });

  it("blocks suspended DB user with 403 ACCOUNT_SUSPENDED and attaches roles for active user", async () => {
    const token = jwt.sign(
      { userId: "u-1", userEmail: "u1@covai.dev", userName: "User 1" },
      process.env.JWT_SECRET,
    );

    prisma.user.findUnique = jest.fn().mockResolvedValueOnce({
      id: "u-1",
      email: "u1@covai.dev",
      name: "User 1",
      systemRole: "ADMIN",
      isSuspended: true,
    });

    const suspendedReq = {
      query: {},
      header: (name) => (name.toLowerCase() === "authorization" ? `Bearer ${token}` : null),
    };
    const suspendedRes = createMockRes();
    const suspendedNext = jest.fn();
    await authMiddleware(suspendedReq, suspendedRes, suspendedNext);
    expect(suspendedRes.statusCode).toBe(403);
    expect(suspendedRes.body).toEqual({
      success: false,
      code: AUTH_ERROR_CODES.ACCOUNT_SUSPENDED,
      message: AUTH_MESSAGES.ACCOUNT_SUSPENDED,
    });
    expect(suspendedNext).not.toHaveBeenCalled();

    prisma.user.findUnique = jest.fn().mockResolvedValueOnce({
      id: "u-1",
      email: "u1@covai.dev",
      name: "User 1",
      systemRole: "ADMIN",
      isSuspended: false,
    });

    const activeReq = {
      query: {},
      header: (name) => (name.toLowerCase() === "authorization" ? `Bearer ${token}` : null),
    };
    const activeRes = createMockRes();
    const activeNext = jest.fn();
    await authMiddleware(activeReq, activeRes, activeNext);
    expect(activeNext).toHaveBeenCalledTimes(1);
    expect(activeReq.user).toMatchObject({
      id: "u-1",
      email: "u1@covai.dev",
      name: "User 1",
      systemRole: "ADMIN",
      isAdmin: true,
      isSuperAdmin: false,
      isSuspended: false,
    });
  });

  it("returns 503 AUTH_UNAVAILABLE on DB error and falls back safely on partial prisma mock without user model", async () => {
    const token = jwt.sign(
      { userId: "u-2", userEmail: "u2@covai.dev", userName: "User 2", systemRole: "USER" },
      process.env.JWT_SECRET,
    );

    prisma.user.findUnique = jest.fn().mockRejectedValueOnce(new Error("DB connection lost"));
    const errReq = {
      query: {},
      header: (name) => (name.toLowerCase() === "authorization" ? `Bearer ${token}` : null),
    };
    const errRes = createMockRes();
    const errNext = jest.fn();
    await authMiddleware(errReq, errRes, errNext);
    expect(errRes.statusCode).toBe(503);
    expect(errRes.body.code).toBe("AUTH_UNAVAILABLE");
    expect(errNext).not.toHaveBeenCalled();

    // Simulate partial mock without `prisma.user`
    setPrismaClient({ project: {} });
    try {
      const partialReq = {
        query: {},
        header: (name) => (name.toLowerCase() === "authorization" ? `Bearer ${token}` : null),
      };
      const partialRes = createMockRes();
      const partialNext = jest.fn();
      await authMiddleware(partialReq, partialRes, partialNext);
      expect(partialNext).toHaveBeenCalledTimes(1);
      expect(partialReq.user).toMatchObject({
        id: "u-2",
        email: "u2@covai.dev",
        name: "User 2",
        systemRole: "USER",
        isSuspended: false,
      });

      // Also verify databaseSafetySetup fallback proxy compatibility
      setPrismaClient(createSafeDatabaseFallbackProxy());
      const proxyReq = {
        query: {},
        header: (name) => (name.toLowerCase() === "authorization" ? `Bearer ${token}` : null),
      };
      const proxyRes = createMockRes();
      const proxyNext = jest.fn();
      await authMiddleware(proxyReq, proxyRes, proxyNext);
      expect(proxyNext).toHaveBeenCalledTimes(1);
      expect(proxyReq.user).toMatchObject({
        id: "u-2",
        email: "u2@covai.dev",
        name: "User 2",
        systemRole: "USER",
        isSuspended: false,
      });
    } finally {
      setPrismaClient(createSafeDatabaseFallbackProxy());
    }
  });
});

describe("M1: adminAuditLog.service.js (unit + PGlite persistence)", () => {
  let testDb;

  beforeAll(async () => {
    testDb = await createAuthTestDatabase();
  }, 60000);

  afterAll(async () => {
    if (testDb) await testDb.close();
  });

  beforeEach(async () => {
    await testDb.resetAuthTables();
  });

  it("sanitizes secrets, computes shallow diffs, and handles null/undefined Json? safely", () => {
    expect(sanitizeAuditSnapshot(null)).toBeUndefined();
    expect(sanitizeAuditSnapshot(undefined)).toBeUndefined();

    const dirty = {
      id: "u1",
      isSuspended: false,
      passwordHash: "secret-hash",
      refreshToken: "rt-123",
      githubAccessTokenEnc: "enc-123",
      nested: { secret: "top-secret", label: "ok" },
    };
    expect(sanitizeAuditSnapshot(dirty)).toEqual({
      id: "u1",
      isSuspended: false,
      nested: { label: "ok" },
    });

    expect(computeAuditDiff(null, undefined)).toBeUndefined();
    expect(
      computeAuditDiff(
        { isSuspended: false, passwordHash: "a", role: "USER" },
        { isSuspended: true, passwordHash: "b", role: "USER" },
      ),
    ).toEqual({
      isSuspended: { before: false, after: true },
    });
  });

  it("persists AdminAuditLog with UUID id inside $transaction, rolls back on error, and cleans up via resetAuthTables", async () => {
    const admin = await testDb.db.user.create({
      data: {
        email: "audit-admin@covai.dev",
        name: "Audit Admin",
        systemRole: "ADMIN",
      },
      select: { id: true },
    });
    const target = await testDb.db.user.create({
      data: {
        email: "audit-target@covai.dev",
        name: "Audit Target",
        systemRole: "USER",
      },
      select: { id: true },
    });

    const created = await testDb.db.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: target.id },
        data: { isSuspended: true, refreshToken: null },
        select: { id: true },
      });
      return recordAdminAuditLog(tx, {
        actorId: admin.id,
        action: ADMIN_AUDIT_ACTIONS.USER_SUSPEND,
        targetModel: "User",
        targetId: target.id,
        beforeSnapshot: { isSuspended: false, passwordHash: "should-strip" },
        afterSnapshot: { isSuspended: true, refreshToken: "should-strip" },
        ipAddress: "127.0.0.1",
        userAgent: "Jest/M1",
      });
    });

    expect(created.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(created.beforeSnapshot).toEqual({ isSuspended: false });
    expect(created.afterSnapshot).toEqual({ isSuspended: true });
    expect(created.diff).toEqual({ isSuspended: { before: false, after: true } });

    // Optional null/undefined Json? fields do not throw Prisma 7 validation error
    const minimal = await recordAdminAuditLog(testDb.db, {
      actorId: admin.id,
      action: ADMIN_AUDIT_ACTIONS.AI_QUOTA_RESET,
      targetModel: "GeminiQuota",
      beforeSnapshot: null,
      afterSnapshot: undefined,
    });
    expect(minimal.beforeSnapshot).toBeNull();
    expect(minimal.afterSnapshot).toBeNull();
    expect(minimal.diff).toBeNull();

    // Transaction rollback also rolls back audit log
    await expect(
      testDb.db.$transaction(async (tx) => {
        await recordAdminAuditLog(tx, {
          actorId: admin.id,
          action: ADMIN_AUDIT_ACTIONS.USER_UNLOCK,
          targetModel: "User",
          targetId: target.id,
        });
        throw new Error("Simulated failure");
      }),
    ).rejects.toThrow("Simulated failure");

    const countBeforeReset = await testDb.db.adminAuditLog.count();
    expect(countBeforeReset).toBe(2);

    // resetAuthTables() deletes adminAuditLog before user without FK errors
    await expect(testDb.resetAuthTables()).resolves.not.toThrow();
    expect(await testDb.db.adminAuditLog.count()).toBe(0);
  });
});
