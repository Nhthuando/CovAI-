import test from "node:test";
import assert from "node:assert/strict";
import {
  SYSTEM_ROLES,
  normalizeSystemRole,
  isAdminSystemRole,
  isSuperAdminSystemRole,
  hasAdminAccess,
  canChangeSystemRole,
} from "../../../shared/systemRoles.js";
import {
  AUTH_ERROR_CODES,
  AUTH_MESSAGES,
} from "../../../shared/authValidation.js";

function toBase64Url(obj) {
  return btoa(JSON.stringify(obj))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function makeJwt(payload) {
  const header = toBase64Url({ alg: "HS256", typ: "JWT" });
  const body = toBase64Url(payload);
  return `${header}.${body}.sig`;
}

function createStorageMock() {
  const store = new Map();
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => {
      store.set(String(k), String(v));
    },
    removeItem: (k) => {
      store.delete(String(k));
    },
    clear: () => {
      store.clear();
    },
  };
}

function setupBrowserGlobals() {
  const assignedUrls = [];
  const dispatched = [];
  const listeners = new Map();
  const localStorage = createStorageMock();
  const sessionStorage = createStorageMock();
  globalThis.localStorage = localStorage;
  globalThis.sessionStorage = sessionStorage;
  globalThis.CustomEvent = class CustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  };
  globalThis.Event = class Event {
    constructor(type) {
      this.type = type;
    }
  };
  globalThis.window = {
    location: {
      pathname: "/projects",
      hostname: "localhost",
      origin: "http://localhost:5173",
      protocol: "http:",
      port: "5173",
      assign: (url) => {
        assignedUrls.push(url);
      },
    },
    dispatchEvent: (evt) => {
      dispatched.push(evt);
      for (const fn of [...(listeners.get(evt.type) || [])]) {
        fn(evt);
      }
    },
    setInterval: () => 0,
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => {
      listeners.get(type)?.delete(fn);
    },
  };
  globalThis.document = {
    hidden: false,
    addEventListener: () => {},
  };
  return { assignedUrls, dispatched, listeners, localStorage, sessionStorage };
}

test("shared/systemRoles helpers enforce ADMIN/SUPERADMIN access, ADMIN_EMAILS compatibility, and OPERATOR exclusion", () => {
  assert.equal(normalizeSystemRole("admin"), SYSTEM_ROLES.ADMIN);
  assert.equal(normalizeSystemRole("SUPERADMIN"), SYSTEM_ROLES.SUPERADMIN);
  assert.equal(normalizeSystemRole("operator"), SYSTEM_ROLES.OPERATOR);
  assert.equal(normalizeSystemRole("unknown"), SYSTEM_ROLES.USER);

  assert.equal(isAdminSystemRole(SYSTEM_ROLES.ADMIN), true);
  assert.equal(isAdminSystemRole(SYSTEM_ROLES.SUPERADMIN), true);
  assert.equal(isAdminSystemRole(SYSTEM_ROLES.OPERATOR), false);
  assert.equal(isAdminSystemRole(SYSTEM_ROLES.USER), false);

  assert.equal(isSuperAdminSystemRole(SYSTEM_ROLES.SUPERADMIN), true);
  assert.equal(isSuperAdminSystemRole(SYSTEM_ROLES.ADMIN), false);

  assert.equal(
    hasAdminAccess({ systemRole: SYSTEM_ROLES.USER, isAdmin: true }),
    true,
  );
  assert.equal(
    hasAdminAccess({ systemRole: SYSTEM_ROLES.OPERATOR, isAdmin: false }),
    false,
  );
  assert.equal(
    hasAdminAccess(
      { systemRole: SYSTEM_ROLES.USER, email: "EnvAdmin@CovAI.dev" },
      ["envadmin@covai.dev"],
    ),
    true,
  );

  assert.equal(canChangeSystemRole(SYSTEM_ROLES.SUPERADMIN), true);
  assert.equal(canChangeSystemRole(SYSTEM_ROLES.ADMIN), false);
  assert.equal(canChangeSystemRole(SYSTEM_ROLES.OPERATOR), false);
  assert.equal(canChangeSystemRole(SYSTEM_ROLES.USER), false);
});

test("admin.service APIs call expected endpoints, headers, query params, bodies, and unwrap data", async () => {
  const { localStorage } = setupBrowserGlobals();
  const token = makeJwt({ userId: "admin-1", systemRole: "SUPERADMIN", isAdmin: true, isSuperAdmin: true });
  localStorage.setItem("token", token);

  const requests = [];
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url, init = {}) => {
      requests.push({ url: String(url), method: init.method || "GET", headers: init.headers, body: init.body });
      return new Response(JSON.stringify({ success: true, data: { ok: true, url: String(url) } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const {
      getAnalyticsDashboardApi,
      getAdminUsersApi,
      suspendUserApi,
      unlockUserApi,
      updateUserRoleApi,
      getAdminUserAiUsageApi,
      resetUserAiUsageApi,
    } = await import("./admin.service.js");

    const analytics = await getAnalyticsDashboardApi();
    assert.equal(analytics.ok, true);
    assert.match(requests[0].url, /\/analytics\/dashboard$/);
    assert.equal(requests[0].method, "GET");
    assert.equal(requests[0].headers.Authorization, `Bearer ${token}`);

    await getAdminUsersApi({ search: "alice@example.com", status: "SUSPENDED", page: 2, limit: 10 });
    assert.match(requests[1].url, /\/admin\/users\?/);
    const usersQuery = new URL(requests[1].url, "http://localhost").searchParams;
    assert.equal(usersQuery.get("search"), "alice@example.com");
    assert.equal(usersQuery.get("status"), "SUSPENDED");
    assert.equal(usersQuery.get("page"), "2");
    assert.equal(usersQuery.get("limit"), "10");

    await suspendUserApi("user/1", true);
    assert.match(requests[2].url, /\/admin\/users\/user%2F1\/suspend$/);
    assert.equal(requests[2].method, "PATCH");
    assert.deepEqual(JSON.parse(requests[2].body), { suspended: true });

    await unlockUserApi("user-2");
    assert.match(requests[3].url, /\/admin\/users\/user-2\/unlock$/);
    assert.equal(requests[3].method, "POST");

    await updateUserRoleApi("user-3", "ADMIN");
    assert.match(requests[4].url, /\/admin\/users\/user-3\/role$/);
    assert.equal(requests[4].method, "PATCH");
    assert.deepEqual(JSON.parse(requests[4].body), { systemRole: "ADMIN" });

    await getAdminUserAiUsageApi({ search: "bob", page: 3, limit: 15 });
    assert.match(requests[5].url, /\/admin\/ai-usage\?/);
    const aiQuery = new URL(requests[5].url, "http://localhost").searchParams;
    assert.equal(aiQuery.get("search"), "bob");
    assert.equal(aiQuery.get("page"), "3");
    assert.equal(aiQuery.get("limit"), "15");

    await resetUserAiUsageApi("user-4");
    assert.match(requests[6].url, /\/admin\/users\/user-4\/reset-ai-quota$/);
    assert.equal(requests[6].method, "POST");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("admin.service and aiQuotaSettings.service enrich errors with status, code, details and resetAiQuotasApi sends {} for reset-all", async () => {
  const { localStorage, assignedUrls } = setupBrowserGlobals();
  localStorage.setItem("token", makeJwt({ userId: "user-1", systemRole: "USER" }));

  const requests = [];
  const origFetch = globalThis.fetch;
  try {
    const { getAdminUsersApi, updateUserRoleApi } = await import("./admin.service.js");
    const {
      getAiQuotasApi,
      resetAiQuotasApi,
      updateAiQuotaLimitApi,
    } = await import("./aiQuotaSettings.service.js");

    globalThis.fetch = async (url, init = {}) => {
      requests.push({ url: String(url), method: init.method || "GET", body: init.body });
      if (String(url).includes("/admin/users/") && String(url).endsWith("/role")) {
        return new Response(
          JSON.stringify({
            success: false,
            code: "SUPERADMIN_REQUIRED",
            message: "Superadmin privileges required.",
            details: { required: "SUPERADMIN" },
          }),
          { status: 403, headers: { "Content-Type": "application/json" } },
        );
      }
      if (String(url).endsWith("/settings/ai-quotas/limit")) {
        return new Response(
          JSON.stringify({
            success: false,
            code: "ADMIN_REQUIRED",
            message: "Administrator access required.",
          }),
          { status: 403, headers: { "Content-Type": "application/json" } },
        );
      }
      if (String(url).endsWith("/settings/ai-quotas/reset")) {
        return new Response(
          JSON.stringify({ success: true, data: { summary: {}, channels: [] } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (String(url).endsWith("/settings/ai-quotas")) {
        return new Response(
          JSON.stringify({ success: true, data: { summary: { totalQuotaPool: 100 }, channels: [] } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ success: false, code: "ADMIN_REQUIRED", message: "Forbidden" }),
        { status: 403, headers: { "Content-Type": "application/json" } },
      );
    };

    await assert.rejects(
      () => getAdminUsersApi(),
      (err) => err.status === 403 && err.code === "ADMIN_REQUIRED",
    );
    await assert.rejects(
      () => updateUserRoleApi("u2", "ADMIN"),
      (err) =>
        err.status === 403 &&
        err.code === "SUPERADMIN_REQUIRED" &&
        err.details?.required === "SUPERADMIN",
    );
    await assert.rejects(
      () => updateAiQuotaLimitApi("UNIT_TEST", 20000),
      (err) => err.status === 403 && err.code === "ADMIN_REQUIRED",
    );

    const quotaSnapshot = await getAiQuotasApi();
    assert.equal(quotaSnapshot.summary.totalQuotaPool, 100);

    await resetAiQuotasApi();
    const resetAllReq = requests.find((r) => r.url.endsWith("/settings/ai-quotas/reset"));
    assert.deepEqual(JSON.parse(resetAllReq.body), {});

    await resetAiQuotasApi("E2E_TEST");
    const resetOneReq = requests.at(-1);
    assert.deepEqual(JSON.parse(resetOneReq.body), { channelId: "E2E_TEST" });

    // Non-suspension 403s must NEVER log the user out or redirect to /login
    assert.equal(assignedUrls.length, 0);
    assert.ok(localStorage.getItem("token"));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("authSession handles 403 ACCOUNT_SUSPENDED across fetch, /api/refresh, axios, and socket while ignoring non-suspension 403 and /api/auth/*", async () => {
  const { assignedUrls, localStorage } = setupBrowserGlobals();
  const token = makeJwt({ userId: "u1", systemRole: "USER", isAdmin: false });
  localStorage.setItem("token", token);
  localStorage.setItem("user", JSON.stringify({ id: "u1", token }));

  const {
    authAwareFetch,
    consumeAuthNotice,
    installAxiosAuthRefresh,
    attachSocketAuthRecovery,
    resolveNormalizedUserRoles,
    setStoredAccessToken,
  } = await import("../lib/authSession.js");

  // 1. Non-suspension 403 must NOT clear auth or redirect
  const adminDeniedRes = await authAwareFetch(
    async () =>
      new Response(JSON.stringify({ code: "ADMIN_REQUIRED", message: "Forbidden" }), {
        status: 403,
        headers: { "Content-Type": "application/json" },
      }),
    "/api/admin/users",
  );
  assert.equal(adminDeniedRes.status, 403);
  assert.equal(localStorage.getItem("token"), token);
  assert.equal(assignedUrls.length, 0);

  // 2. /api/auth/login returning 403 ACCOUNT_SUSPENDED must NOT clear/redirect
  const loginSuspendedRes = await authAwareFetch(
    async () =>
      new Response(
        JSON.stringify({
          code: AUTH_ERROR_CODES.ACCOUNT_SUSPENDED,
          message: AUTH_MESSAGES.ACCOUNT_SUSPENDED,
        }),
        { status: 403, headers: { "Content-Type": "application/json" } },
      ),
    "/api/auth/login",
    { method: "POST" },
  );
  assert.equal(loginSuspendedRes.status, 403);
  assert.equal(assignedUrls.length, 0);
  assert.equal(consumeAuthNotice(), null);

  // 3. Concurrent 403 ACCOUNT_SUSPENDED responses on protected endpoints clear auth and redirect ONCE
  const suspendedCalls = await Promise.all([
    authAwareFetch(
      async () =>
        new Response(
          JSON.stringify({
            code: AUTH_ERROR_CODES.ACCOUNT_SUSPENDED,
            message: AUTH_MESSAGES.ACCOUNT_SUSPENDED,
          }),
          { status: 403, headers: { "Content-Type": "application/json" } },
        ),
      "/api/projects",
    ),
    authAwareFetch(
      async () =>
        new Response(
          JSON.stringify({
            code: AUTH_ERROR_CODES.ACCOUNT_SUSPENDED,
            message: AUTH_MESSAGES.ACCOUNT_SUSPENDED,
          }),
          { status: 403, headers: { "Content-Type": "application/json" } },
        ),
      "/api/users/me",
    ),
  ]);
  assert.equal(suspendedCalls[0].status, 403);
  assert.equal(localStorage.getItem("token"), null);
  assert.deepEqual(assignedUrls, ["/login"]);
  assert.equal(consumeAuthNotice(), AUTH_MESSAGES.ACCOUNT_SUSPENDED);

  // 4. Axios 403 ACCOUNT_SUSPENDED interceptor
  const globals2 = setupBrowserGlobals();
  globals2.localStorage.setItem("token", token);
  let responseErrorHandler = null;
  const fakeAxios = {
    interceptors: {
      request: { use: () => {} },
      response: {
        use: (_ok, onErr) => {
          responseErrorHandler = onErr;
        },
      },
    },
  };
  installAxiosAuthRefresh(fakeAxios);
  await assert.rejects(() =>
    responseErrorHandler({
      config: { url: "/api/notifications" },
      response: {
        status: 403,
        data: {
          code: AUTH_ERROR_CODES.ACCOUNT_SUSPENDED,
          message: AUTH_MESSAGES.ACCOUNT_SUSPENDED,
        },
      },
    }),
  );
  assert.equal(globals2.localStorage.getItem("token"), null);
  assert.deepEqual(globals2.assignedUrls, ["/login"]);
  assert.equal(consumeAuthNotice(), AUTH_MESSAGES.ACCOUNT_SUSPENDED);

  // 5. Socket auth:expired with ACCOUNT_SUSPENDED clears auth and redirects with notice
  const globals3 = setupBrowserGlobals();
  globals3.localStorage.setItem("token", token);
  const socketHandlers = new Map();
  attachSocketAuthRecovery({
    connected: true,
    on: (evt, fn) => socketHandlers.set(evt, fn),
    emit: () => {},
    connect: () => {},
  });
  socketHandlers.get("auth:expired")?.({
    code: AUTH_ERROR_CODES.ACCOUNT_SUSPENDED,
    message: AUTH_MESSAGES.ACCOUNT_SUSPENDED,
  });
  assert.equal(globals3.localStorage.getItem("token"), null);
  assert.deepEqual(globals3.assignedUrls, ["/login"]);
  assert.equal(consumeAuthNotice(), AUTH_MESSAGES.ACCOUNT_SUSPENDED);

  // 6. /api/refresh returning 403 ACCOUNT_SUSPENDED on 401 retry
  const globals4 = setupBrowserGlobals();
  globals4.localStorage.setItem("token", token);
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      if (String(url).endsWith("/refresh")) {
        return new Response(
          JSON.stringify({
            code: AUTH_ERROR_CODES.ACCOUNT_SUSPENDED,
            message: AUTH_MESSAGES.ACCOUNT_SUSPENDED,
          }),
          { status: 403, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };
    const r = await authAwareFetch(
      async () => new Response(JSON.stringify({ message: "expired" }), { status: 401 }),
      "/api/projects",
    );
    assert.equal(r.status, 401);
    assert.equal(globals4.localStorage.getItem("token"), null);
    assert.deepEqual(globals4.assignedUrls, ["/login"]);
    assert.equal(consumeAuthNotice(), AUTH_MESSAGES.ACCOUNT_SUSPENDED);
  } finally {
    globalThis.fetch = origFetch;
  }

  // 7. resolveNormalizedUserRoles & setStoredAccessToken sync roles accurately
  const envAdminRoles = resolveNormalizedUserRoles(
    { systemRole: "USER", email: "env@covai.dev", isAdmin: true },
    null,
  );
  assert.deepEqual(envAdminRoles, {
    systemRole: SYSTEM_ROLES.USER,
    isAdmin: true,
    isSuperAdmin: false,
    isSuspended: false,
  });

  const operatorRoles = resolveNormalizedUserRoles(
    { systemRole: "OPERATOR" },
    null,
  );
  assert.deepEqual(operatorRoles, {
    systemRole: SYSTEM_ROLES.OPERATOR,
    isAdmin: false,
    isSuperAdmin: false,
    isSuspended: false,
  });

  const globals5 = setupBrowserGlobals();
  globals5.localStorage.setItem(
    "user",
    JSON.stringify({ id: "sa-1", email: "sa@covai.dev", token: "old" }),
  );
  const superAdminJwt = makeJwt({
    userId: "sa-1",
    userEmail: "sa@covai.dev",
    authProvider: "email",
    systemRole: "SUPERADMIN",
    isAdmin: true,
    isSuperAdmin: true,
  });
  setStoredAccessToken(superAdminJwt);
  const savedUser = JSON.parse(globals5.localStorage.getItem("user"));
  assert.equal(savedUser.systemRole, SYSTEM_ROLES.SUPERADMIN);
  assert.equal(savedUser.isAdmin, true);
  assert.equal(savedUser.isSuperAdmin, true);
  assert.equal(globals5.dispatched[0].detail.systemRole, SYSTEM_ROLES.SUPERADMIN);
  assert.equal(globals5.dispatched[0].detail.isSuperAdmin, true);
});

test("resolveNormalizedUserRoles does not leak stale JWT admin flags when raw specifies systemRole", async () => {
  setupBrowserGlobals();
  const { resolveNormalizedUserRoles } = await import("../lib/authSession.js");

  assert.deepEqual(
    resolveNormalizedUserRoles(
      { systemRole: "OPERATOR" },
      { systemRole: "ADMIN", isAdmin: true, isSuperAdmin: false },
    ),
    {
      systemRole: SYSTEM_ROLES.OPERATOR,
      isAdmin: false,
      isSuperAdmin: false,
      isSuspended: false,
    },
  );

  assert.deepEqual(
    resolveNormalizedUserRoles(
      { systemRole: "USER" },
      { systemRole: "SUPERADMIN", isAdmin: true, isSuperAdmin: true },
    ),
    {
      systemRole: SYSTEM_ROLES.USER,
      isAdmin: false,
      isSuperAdmin: false,
      isSuspended: false,
    },
  );

  assert.deepEqual(
    resolveNormalizedUserRoles(
      { id: "u-fallback" },
      { systemRole: "ADMIN", isAdmin: true, isSuperAdmin: false },
    ),
    {
      systemRole: SYSTEM_ROLES.ADMIN,
      isAdmin: true,
      isSuperAdmin: false,
      isSuspended: false,
    },
  );
});

test("socketAuth preserves ACCOUNT_SUSPENDED notice when /api/refresh returns 403 ACCOUNT_SUSPENDED on expired token", async () => {
  const { assignedUrls, localStorage } = setupBrowserGlobals();
  const nowSec = Math.floor(Date.now() / 1000);
  const expiredToken = makeJwt({
    userId: "u-susp",
    iat: nowSec - 900,
    exp: nowSec - 10,
  });
  localStorage.setItem("token", expiredToken);
  localStorage.setItem("user", JSON.stringify({ id: "u-susp", token: expiredToken }));

  const {
    socketAuth,
    attachSocketAuthRecovery,
    consumeAuthNotice,
  } = await import("../lib/authSession.js");

  const origFetch = globalThis.fetch;
  let refreshCount = 0;
  try {
    globalThis.fetch = async (url) => {
      if (String(url).endsWith("/refresh")) {
        refreshCount += 1;
        // First call returns 403 ACCOUNT_SUSPENDED and clears cookie; any later call returns 401
        if (refreshCount === 1) {
          return new Response(
            JSON.stringify({
              code: AUTH_ERROR_CODES.ACCOUNT_SUSPENDED,
              message: AUTH_MESSAGES.ACCOUNT_SUSPENDED,
            }),
            { status: 403, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ code: "REFRESH_TOKEN_MISSING" }),
          { status: 401, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const socketHandlers = new Map();
    attachSocketAuthRecovery({
      connected: false,
      on: (evt, fn) => socketHandlers.set(evt, fn),
      emit: () => {},
      connect: () => {},
    });

    let handshakePayload = null;
    await socketAuth((payload) => {
      handshakePayload = payload;
    });
    assert.deepEqual(handshakePayload, { token: null });
    assert.equal(localStorage.getItem("token"), null);
    assert.deepEqual(assignedUrls, ["/login"]);

    // Even if connect_error fires afterward, the 1500ms redirect guard prevents overwriting notice
    socketHandlers.get("connect_error")?.(new Error("Authentication required"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(consumeAuthNotice(), AUTH_MESSAGES.ACCOUNT_SUSPENDED);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("authAwareFetch recognizes Request objects for /api/auth/login on 403 ACCOUNT_SUSPENDED", async () => {
  const { assignedUrls, localStorage } = setupBrowserGlobals();
  const token = makeJwt({ userId: "u-req", systemRole: "USER" });
  localStorage.setItem("token", token);

  const { authAwareFetch, consumeAuthNotice } = await import("../lib/authSession.js");

  const loginRequest = new Request("http://localhost:5000/api/auth/login", {
    method: "POST",
  });
  const res = await authAwareFetch(
    async () =>
      new Response(
        JSON.stringify({
          code: AUTH_ERROR_CODES.ACCOUNT_SUSPENDED,
          message: AUTH_MESSAGES.ACCOUNT_SUSPENDED,
        }),
        { status: 403, headers: { "Content-Type": "application/json" } },
      ),
    loginRequest,
  );

  assert.equal(res.status, 403);
  assert.equal(assignedUrls.length, 0);
  assert.equal(localStorage.getItem("token"), token);
  assert.equal(consumeAuthNotice(), null);
});

test("useAuth event filter handles covai:auth-change & storage keys, and syncCurrentUserProfile works with user.token fallback", async () => {
  const { dispatched, localStorage } = setupBrowserGlobals();
  const {
    shouldHandleAuthStorageEvent,
    readUserFromStorage,
    syncCurrentUserProfile,
  } = await import("../hooks/useAuth.js");

  assert.equal(shouldHandleAuthStorageEvent(new Event("covai:auth-change")), true);
  assert.equal(
    shouldHandleAuthStorageEvent(new CustomEvent("covai:token-refreshed")),
    true,
  );
  assert.equal(shouldHandleAuthStorageEvent({ type: "storage", key: "token" }), true);
  assert.equal(shouldHandleAuthStorageEvent({ type: "storage", key: "user" }), true);
  assert.equal(shouldHandleAuthStorageEvent({ type: "storage", key: null }), true);
  assert.equal(shouldHandleAuthStorageEvent({ type: "storage", key: "theme" }), false);

  const userToken = makeJwt({
    userId: "u-promo",
    userEmail: "promo@covai.dev",
    systemRole: "USER",
    isAdmin: false,
  });
  // Store token exclusively inside localStorage.user.token (no localStorage.token)
  localStorage.setItem(
    "user",
    JSON.stringify({
      id: "u-promo",
      email: "promo@covai.dev",
      systemRole: "USER",
      isAdmin: false,
      token: userToken,
    }),
  );

  const initialUser = readUserFromStorage();
  assert.equal(initialUser.id, "u-promo");
  assert.equal(initialUser.isAdmin, false);

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => {
      if (String(url).endsWith("/users/me")) {
        return new Response(
          JSON.stringify({
            id: "u-promo",
            email: "promo@covai.dev",
            name: "Promoted User",
            systemRole: "ADMIN",
            isAdmin: true,
            isSuperAdmin: false,
            isSuspended: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    };

    const synced = await syncCurrentUserProfile(userToken, { force: true });
    assert.equal(synced.systemRole, SYSTEM_ROLES.ADMIN);
    assert.equal(synced.isAdmin, true);
    const authChangeEvt = dispatched.find((e) => e.type === "covai:auth-change");
    assert.ok(authChangeEvt);
    assert.equal(shouldHandleAuthStorageEvent(authChangeEvt), true);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("resolveAdminRoutePhase fails closed on /api/users/me error and keeps verified admin mounted during same-user token rotation", async () => {
  const { resolveAdminRoutePhase } = await import("../lib/adminRouteGuard.js");

  // Unresolved check never allows AdminPage even before /users/me finishes
  assert.equal(
    resolveAdminRoutePhase(
      { token: null, userId: null, resolved: false, isAdmin: false },
      { token: "t1", userId: "u1" },
    ),
    "checking",
  );

  // Fail-closed after /users/me error (authCheck.isAdmin === false)
  assert.equal(
    resolveAdminRoutePhase(
      { token: "t1", userId: "u1", resolved: true, isAdmin: false },
      { token: "t1", userId: "u1" },
    ),
    "denied",
  );

  // Verified admin stays allowed when background refresh rotates token for same userId
  assert.equal(
    resolveAdminRoutePhase(
      { token: "t1", userId: "u1", resolved: true, isAdmin: true },
      { token: "t2", userId: "u1" },
    ),
    "allowed",
  );

  // Immediately denied if background revalidation discovers demotion or errors
  assert.equal(
    resolveAdminRoutePhase(
      { token: "t2", userId: "u1", resolved: true, isAdmin: false },
      { token: "t2", userId: "u1" },
    ),
    "denied",
  );

  // Switching to another userId forces re-checking instead of leaking prior admin grant
  assert.equal(
    resolveAdminRoutePhase(
      { token: "t1", userId: "u1", resolved: true, isAdmin: true },
      { token: "t3", userId: "u2" },
    ),
    "checking",
  );

  // Missing token redirects to login
  assert.equal(
    resolveAdminRoutePhase(
      { token: "t1", userId: "u1", resolved: true, isAdmin: true },
      { token: null, userId: null },
    ),
    "unauthenticated",
  );
});
