import { afterAll, beforeAll, expect, test } from "@jest/globals";
import { api, authHeader } from "../../helpers/api.mjs";
import { disconnectDb, getDb } from "../../helpers/db.mjs";
import {
  cleanupAdminFixtures,
  createFixtureTracker,
  createUserWithRole,
} from "../helpers/admin-fixtures.mjs";

const tracker = createFixtureTracker();
let adminActor;
let superAdminActor;

beforeAll(async () => {
  adminActor = await createUserWithRole("t1-r4-admin", "ADMIN", { tracker });
  superAdminActor = await createUserWithRole("t1-r4-super", "SUPERADMIN", {
    tracker,
  });
});

afterAll(async () => {
  await cleanupAdminFixtures(tracker);
  await disconnectDb();
});

test("T1-R4-01 GET /api/admin/users returns paginated users and status summary counts", async () => {
  const res = await api()
    .get("/admin/users?page=1&limit=10")
    .set(authHeader(adminActor.accessToken));

  expect(res.status).toBe(200);
  expect(res.body.success).toBe(true);

  const { users, pagination, summary } = res.body.data;
  expect(Array.isArray(users)).toBe(true);
  expect(users.length).toBeGreaterThanOrEqual(2);
  expect(users.length).toBeLessThanOrEqual(10);

  for (const field of [
    "id",
    "email",
    "name",
    "systemRole",
    "isSuspended",
    "failedLoginAttempts",
    "lockedUntil",
    "isLocked",
    "aiUsageCount",
    "aiUsageDate",
    "aiTokenUsage",
    "createdAt",
    "updatedAt",
  ]) {
    expect(users[0]).toHaveProperty(field);
  }
  expect(users[0]).not.toHaveProperty("passwordHash");
  expect(users[0]).not.toHaveProperty("refreshToken");

  expect(pagination).toEqual(
    expect.objectContaining({
      page: 1,
      limit: 10,
    }),
  );
  expect(typeof pagination.total).toBe("number");
  expect(typeof pagination.totalPages).toBe("number");

  expect(typeof summary.total).toBe("number");
  expect(typeof summary.active).toBe("number");
  expect(typeof summary.suspended).toBe("number");
  expect(typeof summary.locked).toBe("number");
  expect(summary.total).toBe(summary.active + summary.suspended + summary.locked);
});

test("T1-R4-02 GET /api/admin/users filters by email and name case-insensitively", async () => {
  const uniqueTarget = await createUserWithRole("t1-r4-filter", "USER", {
    name: "ZetaAdminFilter",
    tracker,
  });

  const byNameRes = await api()
    .get("/admin/users?search=zetaadminfilter")
    .set(authHeader(adminActor.accessToken));
  expect(byNameRes.status).toBe(200);
  expect(byNameRes.body.data.users.some((u) => u.id === uniqueTarget.userId)).toBe(
    true,
  );

  const byEmailRes = await api()
    .get(`/admin/users?search=${encodeURIComponent(uniqueTarget.email.toUpperCase())}`)
    .set(authHeader(adminActor.accessToken));
  expect(byEmailRes.status).toBe(200);
  expect(
    byEmailRes.body.data.users.some((u) => u.id === uniqueTarget.userId),
  ).toBe(true);
});

test("T1-R4-03 GET /api/admin/users filters by status=ACTIVE, SUSPENDED, and LOCKED", async () => {
  const activeUser = await createUserWithRole("t1-r4-st-act", "USER", {
    tracker,
  });
  const suspendedUser = await createUserWithRole("t1-r4-st-susp", "USER", {
    isSuspended: true,
    tracker,
  });
  const lockedUser = await createUserWithRole("t1-r4-st-lock", "USER", {
    failedLoginAttempts: 5,
    lockedUntil: new Date(Date.now() + 600_000),
    tracker,
  });

  const suspendedRes = await api()
    .get("/admin/users?status=SUSPENDED&limit=100")
    .set(authHeader(adminActor.accessToken));
  expect(suspendedRes.status).toBe(200);
  const suspendedIds = suspendedRes.body.data.users.map((u) => u.id);
  expect(suspendedIds).toContain(suspendedUser.userId);
  expect(suspendedIds).not.toContain(activeUser.userId);
  expect(suspendedIds).not.toContain(lockedUser.userId);

  const lockedRes = await api()
    .get("/admin/users?status=LOCKED&limit=100")
    .set(authHeader(adminActor.accessToken));
  expect(lockedRes.status).toBe(200);
  const lockedIds = lockedRes.body.data.users.map((u) => u.id);
  expect(lockedIds).toContain(lockedUser.userId);
  expect(lockedIds).not.toContain(activeUser.userId);
  expect(lockedIds).not.toContain(suspendedUser.userId);

  const activeRes = await api()
    .get(`/admin/users?status=ACTIVE&search=${encodeURIComponent(activeUser.email)}`)
    .set(authHeader(adminActor.accessToken));
  expect(activeRes.status).toBe(200);
  expect(activeRes.body.data.users.map((u) => u.id)).toContain(
    activeUser.userId,
  );

  const activeCheckSuspended = await api()
    .get(`/admin/users?status=ACTIVE&search=${encodeURIComponent(suspendedUser.email)}`)
    .set(authHeader(adminActor.accessToken));
  expect(activeCheckSuspended.body.data.users).toHaveLength(0);

  const activeCheckLocked = await api()
    .get(`/admin/users?status=ACTIVE&search=${encodeURIComponent(lockedUser.email)}`)
    .set(authHeader(adminActor.accessToken));
  expect(activeCheckLocked.body.data.users).toHaveLength(0);
});

test("T1-R4-04 PATCH /api/admin/users/:userId/suspend suspends user and clears refreshToken in DB", async () => {
  const target = await createUserWithRole("t1-r4-susp", "USER", { tracker });
  const db = await getDb();

  const beforeRow = await db.user.findUnique({
    where: { id: target.userId },
    select: { isSuspended: true, refreshToken: true },
  });
  expect(beforeRow.isSuspended).toBe(false);
  expect(beforeRow.refreshToken).toBeTruthy();

  const suspendRes = await api()
    .patch(`/admin/users/${target.userId}/suspend`)
    .set(authHeader(adminActor.accessToken))
    .send({ suspended: true });
  expect(suspendRes.status).toBe(200);
  expect(suspendRes.body.data.user.isSuspended).toBe(true);

  const suspendedRow = await db.user.findUnique({
    where: { id: target.userId },
    select: { isSuspended: true, refreshToken: true },
  });
  expect(suspendedRow.isSuspended).toBe(true);
  expect(suspendedRow.refreshToken).toBeNull();

  const unsuspendRes = await api()
    .patch(`/admin/users/${target.userId}/suspend`)
    .set(authHeader(adminActor.accessToken))
    .send({ suspended: false });
  expect(unsuspendRes.status).toBe(200);
  expect(unsuspendRes.body.data.user.isSuspended).toBe(false);
});

test("T1-R4-05 POST /api/admin/users/:userId/unlock resets failedLoginAttempts and lockedUntil", async () => {
  const target = await createUserWithRole("t1-r4-unlock", "USER", {
    failedLoginAttempts: 5,
    lockedUntil: new Date(Date.now() + 900_000),
    tracker,
  });

  const res = await api()
    .post(`/admin/users/${target.userId}/unlock`)
    .set(authHeader(adminActor.accessToken));

  expect(res.status).toBe(200);
  expect(res.body.data.user.failedLoginAttempts).toBe(0);
  expect(res.body.data.user.lockedUntil).toBeNull();
  expect(res.body.data.user.isLocked).toBe(false);

  const db = await getDb();
  const dbRow = await db.user.findUnique({
    where: { id: target.userId },
    select: { failedLoginAttempts: true, lockedUntil: true },
  });
  expect(dbRow.failedLoginAttempts).toBe(0);
  expect(dbRow.lockedUntil).toBeNull();
});

test("T1-R4-06 SUPERADMIN can change user systemRole across USER, ADMIN, and SUPERADMIN", async () => {
  const target = await createUserWithRole("t1-r4-role", "USER", { tracker });
  const db = await getDb();

  for (const nextRole of ["ADMIN", "SUPERADMIN", "USER"]) {
    const res = await api()
      .patch(`/admin/users/${target.userId}/role`)
      .set(authHeader(superAdminActor.accessToken))
      .send({ systemRole: nextRole });

    expect(res.status).toBe(200);
    expect(res.body.data.user.systemRole).toBe(nextRole);

    const dbRow = await db.user.findUnique({
      where: { id: target.userId },
      select: { systemRole: true },
    });
    expect(dbRow.systemRole).toBe(nextRole);
  }
});
