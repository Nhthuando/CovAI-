import { afterAll, beforeAll, expect, test } from "@jest/globals";
import jwt from "jsonwebtoken";
import { api, authHeader, loginUser, setCookie } from "../../helpers/api.mjs";
import { disconnectDb } from "../../helpers/db.mjs";
import { uniqueIp } from "../../helpers/net.mjs";
import {
  cleanupAdminFixtures,
  createFixtureTracker,
  createUserWithRole,
} from "../helpers/admin-fixtures.mjs";

const tracker = createFixtureTracker();
let adminUser;
let superAdminUser;

beforeAll(async () => {
  adminUser = await createUserWithRole("t1-r1-admin", "ADMIN", { tracker });
  superAdminUser = await createUserWithRole("t1-r1-superadmin", "SUPERADMIN", {
    tracker,
  });
});

afterAll(async () => {
  await cleanupAdminFixtures(tracker);
  await disconnectDb();
});

test("T1-R1-01 shared/systemRoles.js exports SSOT constants and pure helpers", async () => {
  const {
    SYSTEM_ROLES,
    SYSTEM_ROLE_VALUES,
    ADMIN_SYSTEM_ROLES,
    ASSIGNABLE_SYSTEM_ROLES,
    normalizeSystemRole,
    isAdminSystemRole,
    isSuperAdminSystemRole,
    isAdminEmail,
    hasAdminAccess,
    canChangeSystemRole,
  } = await import("../../../shared/systemRoles.js");

  expect(SYSTEM_ROLES).toEqual({
    SUPERADMIN: "SUPERADMIN",
    ADMIN: "ADMIN",
    OPERATOR: "OPERATOR",
    USER: "USER",
  });
  expect(SYSTEM_ROLE_VALUES).toEqual(["SUPERADMIN", "ADMIN", "OPERATOR", "USER"]);
  expect(ADMIN_SYSTEM_ROLES).toEqual(["ADMIN", "SUPERADMIN"]);
  expect(ASSIGNABLE_SYSTEM_ROLES).toEqual(["USER", "ADMIN", "SUPERADMIN"]);

  expect(normalizeSystemRole("admin")).toBe("ADMIN");
  expect(normalizeSystemRole("BOGUS")).toBe("USER");
  expect(normalizeSystemRole(null)).toBe("USER");

  expect(isAdminSystemRole("ADMIN")).toBe(true);
  expect(isAdminSystemRole("SUPERADMIN")).toBe(true);
  expect(isAdminSystemRole("OPERATOR")).toBe(false);
  expect(isAdminSystemRole("USER")).toBe(false);

  expect(isSuperAdminSystemRole("SUPERADMIN")).toBe(true);
  expect(isSuperAdminSystemRole("ADMIN")).toBe(false);

  expect(isAdminEmail("Admin@Example.com", "admin@example.com, other@example.com")).toBe(true);
  expect(isAdminEmail("user@example.com", ["admin@example.com"])).toBe(false);

  expect(hasAdminAccess({ systemRole: "ADMIN" }, [])).toBe(true);
  expect(hasAdminAccess({ systemRole: "OPERATOR" }, [])).toBe(false);
  expect(
    hasAdminAccess({ systemRole: "USER", email: "EnvAdmin@Example.com" }, [
      "envadmin@example.com",
    ]),
  ).toBe(true);

  expect(canChangeSystemRole("SUPERADMIN")).toBe(true);
  expect(canChangeSystemRole("ADMIN")).toBe(false);
  expect(canChangeSystemRole("OPERATOR")).toBe(false);
  expect(canChangeSystemRole("USER")).toBe(false);
});

test("T1-R1-02 Login and /api/users/me hydrate systemRole, isAdmin, and isSuperAdmin for ADMIN", async () => {
  const loginRes = await loginUser({
    email: adminUser.email,
    password: adminUser.password,
  });
  expect(loginRes.status).toBe(200);
  expect(loginRes.accessToken).toBeTruthy();

  const decoded = jwt.decode(loginRes.accessToken);
  expect(decoded.systemRole).toBe("ADMIN");
  expect(decoded.isAdmin).toBe(true);
  expect(decoded.isSuperAdmin).toBe(false);

  expect(loginRes.body.systemRole).toBe("ADMIN");
  expect(loginRes.body.isAdmin).toBe(true);
  expect(loginRes.body.isSuperAdmin).toBe(false);

  const meRes = await api()
    .get("/users/me")
    .set(authHeader(loginRes.accessToken));
  expect(meRes.status).toBe(200);
  const me = meRes.body.data ?? meRes.body;
  expect(me.systemRole).toBe("ADMIN");
  expect(me.isAdmin).toBe(true);
  expect(me.isSuperAdmin).toBe(false);
  expect(me.isSuspended).toBe(false);
});

test("T1-R1-03 Login and /api/users/me hydrate SUPERADMIN capabilities", async () => {
  const loginRes = await loginUser({
    email: superAdminUser.email,
    password: superAdminUser.password,
  });
  expect(loginRes.status).toBe(200);

  const decoded = jwt.decode(loginRes.accessToken);
  expect(decoded.systemRole).toBe("SUPERADMIN");
  expect(decoded.isAdmin).toBe(true);
  expect(decoded.isSuperAdmin).toBe(true);

  const meRes = await api()
    .get("/users/me")
    .set(authHeader(loginRes.accessToken));
  expect(meRes.status).toBe(200);
  const me = meRes.body.data ?? meRes.body;
  expect(me.systemRole).toBe("SUPERADMIN");
  expect(me.isAdmin).toBe(true);
  expect(me.isSuperAdmin).toBe(true);
});

test("T1-R1-04 ADMIN_EMAILS backward compatibility grants admin access to USER-role email", async () => {
  const { isAdminEmail, hasAdminAccess, canChangeSystemRole } = await import(
    "../../../shared/systemRoles.js"
  );

  const envList = process.env.ADMIN_EMAILS || "legacy-admin@covai.test";
  const candidateEmail = envList
    .split(",")
    .map((s) => s.trim())
    .find(Boolean) || "legacy-admin@covai.test";

  expect(isAdminEmail(candidateEmail.toUpperCase(), envList)).toBe(true);
  expect(
    hasAdminAccess({ systemRole: "USER", email: candidateEmail }, envList),
  ).toBe(true);
  expect(canChangeSystemRole("USER")).toBe(false);

  if (process.env.E2E_ENV_ADMIN_EMAIL && process.env.E2E_ENV_ADMIN_PASSWORD) {
    const loginRes = await loginUser({
      email: process.env.E2E_ENV_ADMIN_EMAIL,
      password: process.env.E2E_ENV_ADMIN_PASSWORD,
    });
    expect(loginRes.status).toBe(200);

    const meRes = await api()
      .get("/users/me")
      .set(authHeader(loginRes.accessToken));
    expect(meRes.status).toBe(200);
    expect(meRes.body.data.isAdmin).toBe(true);
    expect(meRes.body.data.isSuperAdmin).toBe(false);

    const dashRes = await api()
      .get("/analytics/dashboard")
      .set(authHeader(loginRes.accessToken));
    expect(dashRes.status).toBe(200);
  }
});

test("T1-R1-05 POST /api/refresh preserves systemRole, isAdmin, and isSuperAdmin in renewed access token", async () => {
  const loginRes = await loginUser({
    email: adminUser.email,
    password: adminUser.password,
  });
  expect(loginRes.status).toBe(200);
  expect(loginRes.refreshCookie).toBeTruthy();

  const refreshRes = await api(uniqueIp())
    .post("/refresh")
    .set("Cookie", loginRes.refreshCookie);
  expect(refreshRes.status).toBe(200);
  expect(refreshRes.body.accessToken).toBeTruthy();

  const renewedClaims = jwt.decode(refreshRes.body.accessToken);
  expect(renewedClaims.systemRole).toBe("ADMIN");
  expect(renewedClaims.isAdmin).toBe(true);
  expect(renewedClaims.isSuperAdmin).toBe(false);

  const rotatedCookie = setCookie(refreshRes, "refreshToken");
  expect(rotatedCookie).toBeTruthy();
});
