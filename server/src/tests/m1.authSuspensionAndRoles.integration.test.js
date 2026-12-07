import express from "express";
import cookieParser from "cookie-parser";
import request from "supertest";
import jwt from "jsonwebtoken";
import { jest } from "@jest/globals";
import { createServer } from "node:http";
import { Server } from "socket.io";
import { io as createClient } from "socket.io-client";
import { createAuthTestDatabase } from "./helpers/authTestDatabase.js";
import authRoute from "../routes/auth.route.js";
import refreshRoute from "../routes/refresh.route.js";
import userRoute from "../routes/user.route.js";
import {
  AUTH_ERROR_CODES,
  AUTH_MESSAGES,
} from "../../../shared/authValidation.js";
import {
  refreshSocketAuthTokenWithSuspensionCheck,
  subscribeToUserRoomWithSuspensionCheck,
} from "../utils/socketSubscription.js";
import { attachProjectEditorGateway } from "../realtime/projectEditor.gateway.js";

function createTestApp() {
  const app = express();
  app.use(cookieParser());
  app.use(express.json());
  app.use("/api/auth", authRoute);
  app.use("/api/refresh", refreshRoute);
  app.use("/api/users", userRoute);
  return app;
}

describe("M1 Integration: Suspension Enforcement & Role Hydration", () => {
  let testDb;
  let app;
  const originalFetch = global.fetch;
  const originalAdminEmails = process.env.ADMIN_EMAILS;

  beforeAll(async () => {
    process.env.JWT_SECRET = "m1-integration-jwt-secret";
    process.env.JWT_REFRESH_SECRET = "m1-integration-refresh-secret";
    process.env.JWT_ACCESS_EXPIRES_IN = "15m";
    process.env.ENCRYPTION_KEY = "c".repeat(64);
    process.env.GITHUB_CLIENT_ID = "gh-m1-client-id";
    process.env.GITHUB_CLIENT_SECRET = "gh-m1-client-secret";
    process.env.CLIENT_URL = "http://localhost:5173";
    process.env.LOGIN_IP_RATE_LIMIT_MAX = "1000";
    testDb = await createAuthTestDatabase();
    app = createTestApp();
  }, 60000);

  afterAll(async () => {
    global.fetch = originalFetch;
    if (originalAdminEmails === undefined) delete process.env.ADMIN_EMAILS;
    else process.env.ADMIN_EMAILS = originalAdminEmails;
    if (testDb) await testDb.close();
  });

  beforeEach(async () => {
    global.fetch = originalFetch;
    delete process.env.ADMIN_EMAILS;
    await testDb.resetAuthTables();
  });

  it("propagates systemRole, isAdmin, isSuperAdmin across register, login, refresh, JWT, and /api/users/me", async () => {
    const regRes = await request(app).post("/api/auth/register").send({
      name: "Role User",
      email: "role.user@covai.dev",
      password: "Password123!",
    });
    expect(regRes.status).toBe(201);
    expect(regRes.body).toMatchObject({
      systemRole: "USER",
      isAdmin: false,
      isSuperAdmin: false,
    });

    await testDb.db.user.update({
      where: { email: "role.user@covai.dev" },
      data: { systemRole: "ADMIN" },
      select: { id: true },
    });

    const loginRes = await request(app).post("/api/auth/login").send({
      email: "role.user@covai.dev",
      password: "Password123!",
    });
    expect(loginRes.status).toBe(200);
    expect(loginRes.body).toMatchObject({
      systemRole: "ADMIN",
      isAdmin: true,
      isSuperAdmin: false,
    });

    const decodedLogin = jwt.verify(loginRes.body.accessToken, process.env.JWT_SECRET);
    expect(decodedLogin).toMatchObject({
      systemRole: "ADMIN",
      isAdmin: true,
      isSuperAdmin: false,
    });

    const meRes = await request(app)
      .get("/api/users/me")
      .set("Authorization", `Bearer ${loginRes.body.accessToken}`);
    expect(meRes.status).toBe(200);
    expect(meRes.body).toMatchObject({
      email: "role.user@covai.dev",
      systemRole: "ADMIN",
      isSuspended: false,
      isAdmin: true,
      isSuperAdmin: false,
    });

    const cookie = (loginRes.headers["set-cookie"] || []).find((c) =>
      c.startsWith("refreshToken="),
    );
    await testDb.db.user.update({
      where: { email: "role.user@covai.dev" },
      data: { systemRole: "SUPERADMIN" },
      select: { id: true },
    });

    const refreshRes = await request(app)
      .post("/api/refresh")
      .set("Cookie", cookie);
    expect(refreshRes.status).toBe(200);
    expect(refreshRes.body).toMatchObject({
      systemRole: "SUPERADMIN",
      isAdmin: true,
      isSuperAdmin: true,
    });
    const decodedRefresh = jwt.verify(refreshRes.body.accessToken, process.env.JWT_SECRET);
    expect(decodedRefresh).toMatchObject({
      systemRole: "SUPERADMIN",
      isAdmin: true,
      isSuperAdmin: true,
    });
  });

  it("blocks suspended user on login, /api/refresh (clearing cookie even if refreshToken=null), and /api/users/me", async () => {
    const reg = await request(app).post("/api/auth/register").send({
      name: "Suspended Target",
      email: "suspended@covai.dev",
      password: "Password123!",
    });
    const activeToken = reg.body.accessToken;
    const refreshCookie = (reg.headers["set-cookie"] || []).find((c) =>
      c.startsWith("refreshToken="),
    );

    // Suspend user AND clear refreshToken (matching Admin suspend behavior)
    await testDb.db.user.update({
      where: { email: "suspended@covai.dev" },
      data: { isSuspended: true, refreshToken: null },
      select: { id: true },
    });

    // 1. Login returns 403 ACCOUNT_SUSPENDED without mutating failedLoginAttempts
    const loginBlocked = await request(app).post("/api/auth/login").send({
      email: "suspended@covai.dev",
      password: "WrongPassword!",
    });
    expect(loginBlocked.status).toBe(403);
    expect(loginBlocked.body).toEqual({
      success: false,
      code: AUTH_ERROR_CODES.ACCOUNT_SUSPENDED,
      message: AUTH_MESSAGES.ACCOUNT_SUSPENDED,
    });
    const row = await testDb.db.user.findUnique({
      where: { email: "suspended@covai.dev" },
      select: { failedLoginAttempts: true },
    });
    expect(row.failedLoginAttempts).toBe(0);

    // 2. /api/refresh returns 403 ACCOUNT_SUSPENDED and clears cookie BEFORE stored-token check
    const refreshBlocked = await request(app)
      .post("/api/refresh")
      .set("Cookie", refreshCookie);
    expect(refreshBlocked.status).toBe(403);
    expect(refreshBlocked.body).toEqual({
      success: false,
      code: AUTH_ERROR_CODES.ACCOUNT_SUSPENDED,
      message: AUTH_MESSAGES.ACCOUNT_SUSPENDED,
    });
    const clearedCookie = (refreshBlocked.headers["set-cookie"] || []).find((c) =>
      c.startsWith("refreshToken="),
    );
    expect(clearedCookie).toMatch(/refreshToken=;/);

    // 3. authMiddleware-protected route blocks existing unexpired JWT immediately
    const meBlocked = await request(app)
      .get("/api/users/me")
      .set("Authorization", `Bearer ${activeToken}`);
    expect(meBlocked.status).toBe(403);
    expect(meBlocked.body).toEqual({
      success: false,
      code: AUTH_ERROR_CODES.ACCOUNT_SUSPENDED,
      message: AUTH_MESSAGES.ACCOUNT_SUSPENDED,
    });
  });

  it("blocks suspended users in GitHub OAuth linked login, existing email login, and confirm-link", async () => {
    async function getOAuthStateCookie() {
      const res = await request(app).get("/api/auth/github/url?mode=login");
      const url = new URL(res.body.url);
      const state = url.searchParams.get("state");
      const cookie = (res.headers["set-cookie"] || []).find((c) =>
        c.startsWith("covai_oauth_state="),
      );
      return { state, cookie };
    }

    function mockGh({ id, login, email }) {
      global.fetch = jest
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ access_token: "gho_m1_token" }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ id, login, name: "GH User", email: null }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => [{ email, primary: true, verified: true }],
        });
    }

    // Branch 1: Already linked githubUserId & suspended
    await testDb.db.user.create({
      data: {
        email: "gh-linked@covai.dev",
        name: "GH Linked",
        githubUserId: "991001",
        githubLogin: "old-login",
        isSuspended: true,
      },
      select: { id: true },
    });
    const s1 = await getOAuthStateCookie();
    mockGh({ id: 991001, login: "new-login", email: "gh-linked@covai.dev" });
    const res1 = await request(app)
      .get(`/api/auth/github/callback?code=c1&state=${encodeURIComponent(s1.state)}`)
      .set("Cookie", s1.cookie);
    expect(res1.status).toBe(403);
    expect(res1.body.code).toBe(AUTH_ERROR_CODES.ACCOUNT_SUSPENDED);
    const untouched = await testDb.db.user.findUnique({
      where: { githubUserId: "991001" },
      select: { githubLogin: true },
    });
    expect(untouched.githubLogin).toBe("old-login");

    // Branch 2: Existing local user suspended before OAuth callback
    await request(app).post("/api/auth/register").send({
      name: "Local Susp",
      email: "local-susp@covai.dev",
      password: "Password123!",
    });
    await testDb.db.user.update({
      where: { email: "local-susp@covai.dev" },
      data: { isSuspended: true },
      select: { id: true },
    });
    const s2 = await getOAuthStateCookie();
    mockGh({ id: 991002, login: "gh-susp", email: "local-susp@covai.dev" });
    const res2 = await request(app)
      .get(`/api/auth/github/callback?code=c2&state=${encodeURIComponent(s2.state)}`)
      .set("Cookie", s2.cookie);
    expect(res2.status).toBe(403);
    expect(res2.body.code).toBe(AUTH_ERROR_CODES.ACCOUNT_SUSPENDED);
    expect(await testDb.db.githubPendingLink.count()).toBe(0);

    // Branch 3: Local user active at LINK_REQUIRED, then suspended before confirm-link
    await request(app).post("/api/auth/register").send({
      name: "Local Confirm Susp",
      email: "confirm-susp@covai.dev",
      password: "Password123!",
    });
    const s3 = await getOAuthStateCookie();
    mockGh({ id: 991003, login: "gh-confirm", email: "confirm-susp@covai.dev" });
    const res3 = await request(app)
      .get(`/api/auth/github/callback?code=c3&state=${encodeURIComponent(s3.state)}`)
      .set("Cookie", s3.cookie);
    expect(res3.status).toBe(200);
    expect(res3.body.status).toBe("LINK_REQUIRED");

    await testDb.db.user.update({
      where: { email: "confirm-susp@covai.dev" },
      data: { isSuspended: true },
      select: { id: true },
    });

    const confirmRes = await request(app)
      .post("/api/auth/github/confirm-link")
      .send({ linkToken: res3.body.linkToken, password: "Password123!" });
    expect(confirmRes.status).toBe(403);
    expect(confirmRes.body.code).toBe(AUTH_ERROR_CODES.ACCOUNT_SUSPENDED);
  });

  it("blocks suspended users in socketSubscription helpers and /editor gateway", async () => {
    const activeUser = await testDb.db.user.create({
      data: { email: "sock-active@covai.dev", name: "Active Sock" },
      select: { id: true },
    });
    const suspendedUser = await testDb.db.user.create({
      data: { email: "sock-susp@covai.dev", name: "Susp Sock", isSuspended: true },
      select: { id: true },
    });

    const activeToken = jwt.sign({ userId: activeUser.id }, process.env.JWT_SECRET, {
      expiresIn: "15m",
    });
    const suspToken = jwt.sign({ userId: suspendedUser.id }, process.env.JWT_SECRET, {
      expiresIn: "15m",
    });

    const emitted = [];
    const joined = [];
    const left = [];
    const suspSocket = {
      handshake: { auth: { token: suspToken } },
      data: { authenticatedUserId: suspendedUser.id, token: suspToken },
      emit: (evt, payload) => emitted.push({ evt, payload }),
      join: (room) => joined.push(room),
      leave: (room) => left.push(room),
    };

    const subOk = await subscribeToUserRoomWithSuspensionCheck(
      suspSocket,
      suspendedUser.id,
      { db: testDb.db },
    );
    expect(subOk).toBe(false);
    expect(joined).toEqual([]);
    expect(left).toContain(`user:${suspendedUser.id}`);
    expect(emitted[0]).toMatchObject({
      evt: "auth:expired",
      payload: { code: AUTH_ERROR_CODES.ACCOUNT_SUSPENDED },
    });

    const refreshRes = await refreshSocketAuthTokenWithSuspensionCheck(
      suspSocket,
      suspToken,
      { db: testDb.db },
    );
    expect(refreshRes).toMatchObject({
      ok: false,
      code: AUTH_ERROR_CODES.ACCOUNT_SUSPENDED,
    });

    // /editor gateway rejects suspended user on handshake and on mid-session suspension via editor:auth
    const httpServer = createServer();
    const io = new Server(httpServer);
    attachProjectEditorGateway(io);
    await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const port = httpServer.address().port;

    const blockedClient = createClient(`http://127.0.0.1:${port}/editor`, {
      auth: { token: suspToken },
      transports: ["websocket"],
    });
    const activeClient = createClient(`http://127.0.0.1:${port}/editor`, {
      auth: { token: activeToken },
      transports: ["websocket"],
    });

    try {
      const handshakeErr = await new Promise((resolve) => {
        blockedClient.once("connect_error", resolve);
      });
      expect(handshakeErr.message).toMatch(/Authentication blocked/i);

      await new Promise((resolve, reject) => {
        activeClient.once("connect", resolve);
        activeClient.once("connect_error", reject);
      });

      await testDb.db.user.update({
        where: { id: activeUser.id },
        data: { isSuspended: true },
        select: { id: true },
      });

      const editorAuthAck = await activeClient
        .timeout(5000)
        .emitWithAck("editor:auth", { token: activeToken });
      expect(editorAuthAck).toMatchObject({
        ok: false,
        code: AUTH_ERROR_CODES.ACCOUNT_SUSPENDED,
      });
    } finally {
      blockedClient.disconnect();
      activeClient.disconnect();
      io.close();
      await new Promise((resolve) => httpServer.close(resolve));
    }
  });
});
