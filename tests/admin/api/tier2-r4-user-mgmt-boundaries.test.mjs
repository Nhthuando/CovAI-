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
let targetUser;

beforeAll(async () => {
  adminActor = await createUserWithRole("t2-r4-admin", "ADMIN", { tracker });
  superAdminActor = await createUserWithRole("t2-r4-super", "SUPERADMIN", {
    tracker,
  });
  targetUser = await createUserWithRole("t2-r4-target", "USER", { tracker });
});

afterAll(async () => {
  await cleanupAdminFixtures(tracker);
  await disconnectDb();
});

test("T2-R4-01 Self-suspension returns 400 and leaves admin active", async () => {
  const res = await api()
    .patch(`/admin/users/${adminActor.userId}/suspend`)
    .set(authHeader(adminActor.accessToken))
    .send({ suspended: true });

  expect(res.status).toBe(400);
  expect(res.body.success).toBe(false);

  const db = await getDb();
  const row = await db.user.findUnique({
    where: { id: adminActor.userId },
    select: { isSuspended: true },
  });
  expect(row.isSuspended).toBe(false);
});

test("T2-R4-02 Self-role-change by SUPERADMIN returns 400 and preserves SUPERADMIN role", async () => {
  const res = await api()
    .patch(`/admin/users/${superAdminActor.userId}/role`)
    .set(authHeader(superAdminActor.accessToken))
    .send({ systemRole: "USER" });

  expect(res.status).toBe(400);
  expect(res.body.success).toBe(false);

  const db = await getDb();
  const row = await db.user.findUnique({
    where: { id: superAdminActor.userId },
    select: { systemRole: true },
  });
  expect(row.systemRole).toBe("SUPERADMIN");
});

test("T2-R4-03 Invalid systemRole values (OPERATOR, ROOT, empty, null, 123) are rejected with 400", async () => {
  for (const badRole of ["OPERATOR", "ROOT", "", null, 123]) {
    const res = await api()
      .patch(`/admin/users/${targetUser.userId}/role`)
      .set(authHeader(superAdminActor.accessToken))
      .send({ systemRole: badRole });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  }

  const db = await getDb();
  const row = await db.user.findUnique({
    where: { id: targetUser.userId },
    select: { systemRole: true },
  });
  expect(row.systemRole).toBe("USER");
});

test("T2-R4-04 Invalid suspend payloads return 400 and nonexistent userId returns 404", async () => {
  for (const badBody of [{ suspended: "yes" }, {}, { suspended: 1 }]) {
    const res = await api()
      .patch(`/admin/users/${targetUser.userId}/suspend`)
      .set(authHeader(adminActor.accessToken))
      .send(badBody);
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  }

  const missingId = "missing-user-id-999999";
  const [susp404, unlock404, role404] = await Promise.all([
    api()
      .patch(`/admin/users/${missingId}/suspend`)
      .set(authHeader(adminActor.accessToken))
      .send({ suspended: true }),
    api()
      .post(`/admin/users/${missingId}/unlock`)
      .set(authHeader(adminActor.accessToken)),
    api()
      .patch(`/admin/users/${missingId}/role`)
      .set(authHeader(superAdminActor.accessToken))
      .send({ systemRole: "ADMIN" }),
  ]);

  expect(susp404.status).toBe(404);
  expect(unlock404.status).toBe(404);
  expect(role404.status).toBe(404);
});

test("T2-R4-05 Whitespace, special characters, and non-matching search return 200 safely", async () => {
  const blankRes = await api()
    .get("/admin/users?search=%20%20")
    .set(authHeader(adminActor.accessToken));
  expect(blankRes.status).toBe(200);
  expect(Array.isArray(blankRes.body.data.users)).toBe(true);

  const specialRes = await api()
    .get(`/admin/users?search=${encodeURIComponent("%_'\"\\")}`)
    .set(authHeader(adminActor.accessToken));
  expect(specialRes.status).toBe(200);
  expect(Array.isArray(specialRes.body.data.users)).toBe(true);

  const noMatchRes = await api()
    .get("/admin/users?search=nonexistent-qa-auto-xyz-9999999")
    .set(authHeader(adminActor.accessToken));
  expect(noMatchRes.status).toBe(200);
  expect(noMatchRes.body.data.users).toEqual([]);
  expect(noMatchRes.body.data.pagination.total).toBe(0);
});

test("T2-R4-06 Edge states: expired lock is ACTIVE (isLocked false), and suspended+locked is SUSPENDED only", async () => {
  const expiredLockUser = await createUserWithRole("t2-r4-explock", "USER", {
    failedLoginAttempts: 5,
    lockedUntil: new Date(Date.now() - 60_000),
    tracker,
  });
  const dualStateUser = await createUserWithRole("t2-r4-dual", "USER", {
    isSuspended: true,
    failedLoginAttempts: 5,
    lockedUntil: new Date(Date.now() + 600_000),
    tracker,
  });

  const expActiveRes = await api()
    .get(
      `/admin/users?status=ACTIVE&search=${encodeURIComponent(expiredLockUser.email)}`,
    )
    .set(authHeader(adminActor.accessToken));
  expect(expActiveRes.status).toBe(200);
  const expRow = expActiveRes.body.data.users.find(
    (u) => u.id === expiredLockUser.userId,
  );
  expect(expRow).toBeDefined();
  expect(expRow.isLocked).toBe(false);

  const expLockedRes = await api()
    .get(
      `/admin/users?status=LOCKED&search=${encodeURIComponent(expiredLockUser.email)}`,
    )
    .set(authHeader(adminActor.accessToken));
  expect(expLockedRes.body.data.users).toHaveLength(0);

  const dualSuspendedRes = await api()
    .get(
      `/admin/users?status=SUSPENDED&search=${encodeURIComponent(dualStateUser.email)}`,
    )
    .set(authHeader(adminActor.accessToken));
  expect(dualSuspendedRes.status).toBe(200);
  expect(
    dualSuspendedRes.body.data.users.some((u) => u.id === dualStateUser.userId),
  ).toBe(true);

  const dualLockedRes = await api()
    .get(
      `/admin/users?status=LOCKED&search=${encodeURIComponent(dualStateUser.email)}`,
    )
    .set(authHeader(adminActor.accessToken));
  expect(dualLockedRes.body.data.users).toHaveLength(0);

  const dualActiveRes = await api()
    .get(
      `/admin/users?status=ACTIVE&search=${encodeURIComponent(dualStateUser.email)}`,
    )
    .set(authHeader(adminActor.accessToken));
  expect(dualActiveRes.body.data.users).toHaveLength(0);
});
