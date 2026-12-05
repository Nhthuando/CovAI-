import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { afterAll, expect, test } from "@jest/globals";
import { api, authHeader, loginUser, registerUser, setCookie } from "../../helpers/api.mjs";
import { uniqueEmail, uniqueIp } from "../../helpers/net.mjs";

async function createAccount(tag) {
  const credentials = { email: uniqueEmail(tag), password: "password123" };
  const result = await registerUser({ name: "Login Fixture", ...credentials });
  expect(result.status).toBe(201);
  return { ...credentials, userId: result.body.userId };
}

async function signIn(tag) {
  const session = await loginUser(await createAccount(tag));
  expect(session.status).toBe(200);
  return session;
}

let prisma;
async function database() {
  const serverEnv = new URL("../../../server/.env", import.meta.url);
  if (!process.env.DATABASE_URL && existsSync(serverEnv)) {
    const { DATABASE_URL } = parseEnv(readFileSync(serverEnv, "utf8"));
    if (DATABASE_URL) process.env.DATABASE_URL = DATABASE_URL;
  }
  if (!process.env.DATABASE_URL) {
    throw new Error("Set DATABASE_URL to the API's dev database for this case.");
  }
  prisma ??= (await import("../../../server/src/config/prisma.js")).default;
  return prisma;
}

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
});

test("TC_LOG_06 unregistered email gets the generic credential error", async () => {
  const response = await loginUser({
    email: uniqueEmail("log06"),
    password: "SomeP@ssw0rd!",
  });
  expect(response.status).toBe(401);
  expect(response.body.message).toBe("Incorrect email or password");
});

test("TC_LOG_08 uppercase email is accepted", async () => {
  const { email, password } = await createAccount("log08");
  const response = await loginUser({ email: email.toUpperCase(), password });
  expect(response.status).toBe(200);
});

test("TC_LOG_09 fifth wrong password locks the account", async () => {
  const { email, password } = await createAccount("log09");
  const client = api(uniqueIp());
  const statuses = [];
  for (const candidate of [...Array(5).fill("WrongPass1"), password]) {
    const response = await client.post("/auth/login").send({ email, password: candidate });
    statuses.push(response.status);
  }
  expect(statuses).toEqual([401, 401, 401, 401, 423, 423]);
});

test("TC_LOG_11 leading and trailing email spaces are accepted", async () => {
  const { email, password } = await createAccount("log11");
  const response = await loginUser({ email: ` ${email} `, password });
  expect(response.status).toBe(200);
});

test("TC_LOG_15 password sign-in is rejected for a GitHub-only account", async () => {
  const db = await database();
  const { email, userId } = await createAccount("log15");
  await db.user.update({
    where: { id: userId, email },
    data: { passwordHash: null, githubUserId: randomUUID(), lastAuthProvider: "github" },
  });
  const response = await loginUser({ email, password: "TestPassword123" });
  expect(response.status).toBe(400);
  expect(response.body).toMatchObject({
    code: "OAUTH_ONLY_ACCOUNT",
    message: "This account is linked with GitHub. Please sign in with GitHub or use 'Forgot password?' to set a local password.",
  });
});

test("TC_LOG_16 successful login resets the failed-attempt counter", async () => {
  const db = await database();
  const credentials = await createAccount("log16");
  const { email, userId } = credentials;
  const readAttempts = async () => {
    const user = await db.user.findUniqueOrThrow({
      where: { id: userId, email },
      select: { failedLoginAttempts: true },
    });
    return user.failedLoginAttempts;
  };

  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await loginUser({ email, password: "WrongPass1" });
    expect(response.status).toBe(401);
  }
  expect(await readAttempts()).toBe(3);
  await loginUser(credentials);
  expect(await readAttempts()).toBe(0);
});

test("TC_LOG_17 refresh returns an access token with a 900-second lifetime", async () => {
  const { refreshCookie } = await signIn("log17");
  const response = await api().post("/refresh").set("Cookie", refreshCookie);
  const [, payload] = response.body.accessToken.split(".");
  const { exp, iat } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  expect(exp - iat).toBe(900);
});

test("TC_LOG_19 GitHub authorization URL requests the specified scopes", async () => {
  const response = await api().get("/auth/github/url").query({ mode: "login" });
  const scope = new URL(response.body.url).searchParams.get("scope");
  expect(scope).toBe("repo read:user user:email");
});

test("TC_LOG_26 logout revokes the previously issued refresh token", async () => {
  const { accessToken, refreshCookie } = await signIn("log26");
  await api().post("/auth/logout").set(authHeader(accessToken));
  const response = await api().post("/refresh").set("Cookie", refreshCookie);
  expect(response.status).toBe(403);
  expect(response.body.message).toBe("Invalid refresh token");
});

test("TC_LOG_27 password login sets a nonempty HttpOnly refresh cookie", async () => {
  const { email, password } = await createAccount("log27");
  const response = await api().post("/auth/login").send({ email, password });
  const cookie = setCookie(response, "refreshToken");
  expect(cookie).toMatch(/^refreshToken=[^;]+;/);
  expect(cookie).toMatch(/;\s*HttpOnly(?:;|$)/i);
});

test("TC_LOG_28 login validation reports the matching field error", async () => {
  const baseline = { email: uniqueEmail("log28"), password: "password123" };
  const fixtures = [
    ["email", undefined, "Email is required"],
    ["email", 42, "Email is required"],
    ["email", "", "Email is required"],
    ["email", "   ", "Email is required"],
    ["email", "Phucgmail.com", "Please enter a valid email address"],
    ["email", "phuc@gmail", "Please enter a valid email address"],
    ["password", undefined, "Password is required"],
    ["password", 42, "Password is required"],
    ["password", "", "Password is required"],
  ];
  for (const [field, value, message] of fixtures) {
    const payload = { ...baseline, [field]: value };
    if (value === undefined) delete payload[field];
    const response = await api().post("/auth/login").send(payload);
    expect(response.status).toBe(400);
    expect(response.body.code).toBe("VALIDATION_ERROR");
    expect(response.body.error[field]).toContain(message);
  }
});

test("TC_LOG_30 GitHub callback rejects missing and mismatched state", async () => {
  for (const query of [{}, { state: "login.invalid-state" }]) {
    const issued = await api().get("/auth/github/url").query({ mode: "login" });
    const cookie = setCookie(issued, "covai_oauth_state").split(";", 1)[0];
    const response = await api()
      .get("/auth/github/callback")
      .set("Cookie", cookie)
      .query({ code: "qa-unused-code", ...query });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      code: "INVALID_OAUTH_STATE",
      message: "Invalid or expired OAuth session state. Please try signing in with GitHub again.",
    });
  }
});

test("TC_LOG_31 refresh rejects requests without a refresh cookie", async () => {
  const response = await api().post("/refresh");
  expect(response.status).toBe(401);
  expect(response.body).toMatchObject({
    code: "REFRESH_TOKEN_MISSING",
    message: "Refresh token missing",
  });
});

test("TC_LOG_32 logout expires the refresh cookie for the root path", async () => {
  const { accessToken, refreshCookie } = await signIn("log32");
  const response = await api()
    .post("/auth/logout")
    .set(authHeader(accessToken))
    .set("Cookie", refreshCookie);
  const cookie = setCookie(response, "refreshToken");
  expect(cookie).toMatch(/;\s*Path=\/(?:;|$)/i);
  const expiration = cookie.match(/;\s*Expires=([^;]+)/i)?.[1];
  const maxAge = cookie.match(/;\s*Max-Age=(-?\d+)(?:;|$)/i)?.[1];
  const isExpired = maxAge === undefined
    ? Date.parse(expiration) <= Date.now()
    : Number(maxAge) <= 0;
  expect(isExpired).toBe(true);
});

test("TC_LOG_33 logout rejects missing or invalid credentials", async () => {
  const fixtures = [
    [undefined, "Token not found!"],
    ["Basic invalid-token", "Invalid token!"],
    ["Bearer invalid-token", "Invalid token!"],
  ];
  for (const [authorization, message] of fixtures) {
    const request = api().post("/auth/logout");
    if (authorization) request.set("Authorization", authorization);
    const response = await request;
    expect(response.status).toBe(401);
    expect(response.body.message).toBe(message);
  }
});
