import { afterAll, beforeAll, expect, test } from "@jest/globals";
import jwt from "jsonwebtoken";
import { io } from "socket.io-client";
import { api, authHeader, loginUser } from "../../helpers/api.mjs";
import { disconnectDb, getDb } from "../../helpers/db.mjs";
import { uniqueIp } from "../../helpers/net.mjs";
import {
  cleanupAdminFixtures,
  createFixtureTracker,
  createUserWithRole,
} from "../helpers/admin-fixtures.mjs";
import { countAuditLogsForTarget } from "../helpers/audit-assertions.mjs";

const tracker = createFixtureTracker();
let adminActor;

beforeAll(async () => {
  adminActor = await createUserWithRole("t2-r2-admin", "ADMIN", { tracker });
});

afterAll(async () => {
  await cleanupAdminFixtures(tracker);
  await disconnectDb();
});

test("T2-R2-01 Suspended user gets 403 ACCOUNT_SUSPENDED on valid JWT and 401 on malformed or expired JWT", async () => {
  const target = await createUserWithRole("t2-r2-jwt", "USER", {
    isSuspended: true,
    tracker,
  });

  const validJwtRes = await api()
    .get("/users/me")
    .set(authHeader(target.accessToken));
  expect(validJwtRes.status).toBe(403);
  expect(validJwtRes.body.code).toBe("ACCOUNT_SUSPENDED");

  const malformedRes = await api()
    .get("/users/me")
    .set(authHeader("not-a-valid-jwt"));
  expect(malformedRes.status).toBe(401);

  if (process.env.JWT_SECRET) {
    const expiredToken = jwt.sign(
      { userId: target.userId, userEmail: target.email, systemRole: "USER" },
      process.env.JWT_SECRET,
      { expiresIn: -10 },
    );
    const expiredRes = await api()
      .get("/users/me")
      .set(authHeader(expiredToken));
    expect(expiredRes.status).toBe(401);
  }
});

test("T2-R2-02 Suspended user cannot bypass block using query-param token (?token=)", async () => {
  const target = await createUserWithRole("t2-r2-query", "USER", {
    isSuspended: true,
    tracker,
  });

  const res = await api().get(
    `/users/me?token=${encodeURIComponent(target.accessToken)}`,
  );
  expect(res.status).toBe(403);
  expect(res.body.code).toBe("ACCOUNT_SUSPENDED");
});

test("T2-R2-03 Suspending wipes refreshToken so multiple prior refresh cookies stay dead even after unsuspending", async () => {
  const target = await createUserWithRole("t2-r2-multi-sess", "USER", {
    tracker,
  });
  const sessionA = target.refreshCookie;
  const loginB = await loginUser({
    email: target.email,
    password: target.password,
  });
  expect(loginB.status).toBe(200);
  const sessionB = loginB.refreshCookie;
  expect(sessionA).toBeTruthy();
  expect(sessionB).toBeTruthy();

  const suspendRes = await api()
    .patch(`/admin/users/${target.userId}/suspend`)
    .set(authHeader(adminActor.accessToken))
    .send({ suspended: true });
  expect(suspendRes.status).toBe(200);

  const refreshA = await api(uniqueIp())
    .post("/refresh")
    .set("Cookie", sessionA);
  expect(refreshA.status).toBe(403);
  expect(refreshA.body.code).toBe("ACCOUNT_SUSPENDED");

  const refreshB = await api(uniqueIp())
    .post("/refresh")
    .set("Cookie", sessionB);
  expect(refreshB.status).toBe(403);
  expect(refreshB.body.code).toBe("ACCOUNT_SUSPENDED");

  const unsuspendRes = await api()
    .patch(`/admin/users/${target.userId}/suspend`)
    .set(authHeader(adminActor.accessToken))
    .send({ suspended: false });
  expect(unsuspendRes.status).toBe(200);

  const replayA = await api(uniqueIp())
    .post("/refresh")
    .set("Cookie", sessionA);
  expect(replayA.status).toBe(403);

  const replayB = await api(uniqueIp())
    .post("/refresh")
    .set("Cookie", sessionB);
  expect(replayB.status).toBe(403);
});

test("T2-R2-04 Failed validation or 403/404 on admin endpoints creates ZERO AdminAuditLog entries", async () => {
  const db = await getDb();
  const target = await createUserWithRole("t2-r2-noaudit", "USER", { tracker });
  const nonexistentId = "nonexistent-user-id-0000";

  const beforeSelf = await countAuditLogsForTarget(db, {
    actorId: adminActor.userId,
    targetId: adminActor.userId,
  });
  const beforeTargetRole = await countAuditLogsForTarget(db, {
    actorId: adminActor.userId,
    targetId: target.userId,
    action: "USER_ROLE_CHANGE",
  });
  const beforeMissing = await countAuditLogsForTarget(db, {
    actorId: adminActor.userId,
    targetId: nonexistentId,
  });
  const beforeQuotaFail = await countAuditLogsForTarget(db, {
    actorId: adminActor.userId,
    targetId: "UNIT_TEST",
    action: "AI_QUOTA_LIMIT_UPDATE",
  });

  const selfSuspendRes = await api()
    .patch(`/admin/users/${adminActor.userId}/suspend`)
    .set(authHeader(adminActor.accessToken))
    .send({ suspended: true });
  expect(selfSuspendRes.status).toBe(400);

  const roleFailRes = await api()
    .patch(`/admin/users/${target.userId}/role`)
    .set(authHeader(adminActor.accessToken))
    .send({ systemRole: "ADMIN" });
  expect(roleFailRes.status).toBe(403);

  const quotaFailRes = await api()
    .patch("/settings/ai-quotas/limit")
    .set(authHeader(adminActor.accessToken))
    .send({ channelId: "UNIT_TEST", quotaLimit: 100 });
  expect(quotaFailRes.status).toBe(400);

  const missingUnlockRes = await api()
    .post(`/admin/users/${nonexistentId}/unlock`)
    .set(authHeader(adminActor.accessToken));
  expect(missingUnlockRes.status).toBe(404);

  expect(
    await countAuditLogsForTarget(db, {
      actorId: adminActor.userId,
      targetId: adminActor.userId,
    }),
  ).toBe(beforeSelf);
  expect(
    await countAuditLogsForTarget(db, {
      actorId: adminActor.userId,
      targetId: target.userId,
      action: "USER_ROLE_CHANGE",
    }),
  ).toBe(beforeTargetRole);
  expect(
    await countAuditLogsForTarget(db, {
      actorId: adminActor.userId,
      targetId: nonexistentId,
    }),
  ).toBe(beforeMissing);
  expect(
    await countAuditLogsForTarget(db, {
      actorId: adminActor.userId,
      targetId: "UNIT_TEST",
      action: "AI_QUOTA_LIMIT_UPDATE",
    }),
  ).toBe(beforeQuotaFail);
});

test("T2-R2-05 Wrong password and subsequent correct password on suspended user never bypasses suspension", async () => {
  const target = await createUserWithRole("t2-r2-pw", "USER", {
    isSuspended: true,
    tracker,
  });

  const wrongRes = await loginUser({
    email: target.email,
    password: "WrongPassword999!",
  });
  expect([401, 403]).toContain(wrongRes.status);
  expect(wrongRes.accessToken).toBeUndefined();

  const rightRes = await loginUser({
    email: target.email,
    password: target.password,
  });
  expect(rightRes.status).toBe(403);
  expect(rightRes.body.code).toBe("ACCOUNT_SUSPENDED");
  expect(rightRes.accessToken).toBeUndefined();
});

test("T2-R2-06 Suspended user is rejected across Socket.IO subscribe_notifications, auth:refresh, and new handshakes", async () => {
  const target = await createUserWithRole("t2-r2-socket", "USER", {
    tracker,
  });
  const socketOrigin = new URL(process.env.API_URL).origin;

  const activeSocket = io(socketOrigin, {
    auth: { token: target.accessToken },
    transports: ["websocket", "polling"],
    reconnection: false,
  });

  let freshSuspendedSocket = null;

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Active Socket.IO connect timeout")),
        10_000,
      );
      activeSocket.once("connect", () => {
        clearTimeout(timer);
        resolve();
      });
      activeSocket.once("connect_error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    const suspendRes = await api()
      .patch(`/admin/users/${target.userId}/suspend`)
      .set(authHeader(adminActor.accessToken))
      .send({ suspended: true });
    expect(suspendRes.status).toBe(200);

    const expiredBySubscribe = new Promise((resolve, reject) => {
      const timer = setTimeout(
        () =>
          reject(
            new Error(
              "Timed out waiting for auth:expired after subscribe_notifications",
            ),
          ),
        10_000,
      );
      activeSocket.once("auth:expired", (payload) => {
        clearTimeout(timer);
        resolve(payload);
      });
    });

    activeSocket.emit("subscribe_notifications", target.userId);
    const subExpiredPayload = await expiredBySubscribe;
    expect(subExpiredPayload).toEqual(
      expect.objectContaining({
        code: "ACCOUNT_SUSPENDED",
      }),
    );

    const refreshAck = await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Timed out waiting for auth:refresh ack")),
        10_000,
      );
      activeSocket.emit(
        "auth:refresh",
        { token: target.accessToken },
        (ack) => {
          clearTimeout(timer);
          resolve(ack);
        },
      );
    });
    expect(refreshAck.ok).toBe(false);
    expect(refreshAck.code).toBe("ACCOUNT_SUSPENDED");

    freshSuspendedSocket = io(socketOrigin, {
      auth: { token: target.accessToken },
      transports: ["websocket", "polling"],
      reconnection: false,
    });

    const handshakeErr = await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () =>
          reject(
            new Error(
              "Timed out waiting for suspended Socket.IO connect_error",
            ),
          ),
        10_000,
      );
      freshSuspendedSocket.once("connect", () => {
        clearTimeout(timer);
        reject(
          new Error(
            "Suspended user Socket.IO handshake unexpectedly succeeded",
          ),
        );
      });
      freshSuspendedSocket.once("connect_error", (err) => {
        clearTimeout(timer);
        resolve(err);
      });
    });
    expect(String(handshakeErr?.message || "")).toMatch(
      /suspended|Authentication blocked/i,
    );
  } finally {
    activeSocket.disconnect();
    freshSuspendedSocket?.disconnect();
  }
});
