import { randomUUID } from "node:crypto";
import { afterAll, expect, test } from "@jest/globals";
import { api, loginUser } from "../../helpers/api.mjs";
import { disconnectDb, getDb, seedResetToken } from "../../helpers/db.mjs";
import { createTestUser } from "../../helpers/fixtures.mjs";
import { uniqueIp } from "../../helpers/net.mjs";

const newPassword = "NewP@ssw0rd2026!";

afterAll(disconnectDb);

function resetPassword(token, password = newPassword) {
  return api().post(`/auth/resetPassword/${token}`).send({ newPassword: password });
}

test("TC_RP_04 the reset API rejects an unrecognized token", async () => {
  const response = await api().post("/auth/resetPassword/not-a-reset-token").send({ newPassword });
  expect(response.status).toBe(400);
  expect(response.body.message).toBe("Invalid or expired token");
});

test("TC_RP_06 reset accepts eight-character passwords without character-class rules", async () => {
  for (const password of ["ab1@wxyz", "AB1@WXYZ", "Abc@wxyz", "Ab1wxyzz"]) {
    const { email } = await createTestUser("rp06");
    const response = await resetPassword(await seedResetToken(email), password);
    expect(response.status).toBe(200);
    expect(response.body.message).toBe("Password reset successful!");
  }
});

test("TC_RP_07 reset accepts an eight-space password", async () => {
  const { email } = await createTestUser("rp07");
  const response = await resetPassword(await seedResetToken(email), " ".repeat(8));
  expect(response.status).toBe(200);
  expect(response.body.message).toBe("Password reset successful!");
});

test("TC_RP_10 password reset revokes an existing refresh token", async () => {
  const user = await createTestUser("rp10");
  const session = await loginUser(user);
  expect(session.status).toBe(200);
  expect((await resetPassword(await seedResetToken(user.email))).status).toBe(200);

  const response = await api().post("/refresh").set("Cookie", session.refreshCookie);
  expect(response.status).toBe(403);
  expect(response.body).toMatchObject({
    code: "REFRESH_TOKEN_INVALID",
    message: "Invalid refresh token",
  });
});

test("TC_RP_11 a GitHub-only account can sign in locally after password reset", async () => {
  const { email, userId } = await createTestUser("rp11");
  const db = await getDb();
  await db.user.update({
    where: { id: userId, email },
    data: { passwordHash: null, githubUserId: randomUUID(), lastAuthProvider: "github" },
  });
  expect((await resetPassword(await seedResetToken(email))).status).toBe(200);

  const response = await loginUser({ email, password: newPassword });
  expect(response.status).toBe(200);
});

test("TC_RP_12 the eleventh reset request from the same IP is rate-limited", async () => {
  const client = api(uniqueIp());
  const path = "/auth/resetPassword/not-a-reset-token";
  for (let attempt = 0; attempt < 10; attempt++) {
    await client.post(path).send({ newPassword });
  }

  const response = await client.post(path).send({ newPassword });
  expect(response.status).toBe(429);
  expect(response.body).toMatchObject({
    code: "RATE_LIMIT_EXCEEDED",
    message: "Too many attempts, please try again in 15 minutes.",
  });
});

test("TC_RP_14 the API returns the new password validation errors", async () => {
  const fixtures = [
    [{}, "Password is required"],
    [{ newPassword: 12345678 }, "Password is required"],
    [{ newPassword: "Ab1@xyz" }, "Password must be at least 8 characters"],
  ];

  for (const [body, message] of fixtures) {
    const response = await api().post("/auth/resetPassword/fixture-token").send(body);
    expect(response.status).toBe(400);
    expect(response.body.error.newPassword).toEqual([message]);
  }
});

test("TC_RP_17 a consumed reset token cannot be reused", async () => {
  const { email } = await createTestUser("rp17");
  const token = await seedResetToken(email);
  expect((await resetPassword(token)).status).toBe(200);

  const response = await resetPassword(token, "NextP@ssw0rd2026!");
  expect(response.status).toBe(400);
  expect(response.body.message).toBe("Invalid or expired token");
});

test("TC_RP_19 a successful reset clears the login lockout", async () => {
  const { email, userId } = await createTestUser("rp19");
  const db = await getDb();
  const where = { id: userId, email };
  await db.user.update({
    where,
    data: { failedLoginAttempts: 5, lockedUntil: new Date(Date.now() + 15 * 60_000) },
  });
  expect((await resetPassword(await seedResetToken(email))).status).toBe(200);

  const user = await db.user.findUniqueOrThrow({ where, select: { lockedUntil: true } });
  expect(user.lockedUntil).toBeNull();
});
