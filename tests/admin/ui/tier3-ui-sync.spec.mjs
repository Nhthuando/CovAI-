import { expect } from "@playwright/test";
import { io } from "socket.io-client";
import { api, authHeader } from "../../helpers/api.mjs";
import { disconnectDb, getDb } from "../../helpers/db.mjs";
import { newIsolatedPage, test } from "../../helpers/ui.mjs";
import {
  captureChannelLimits,
  cleanupAdminFixtures,
  createFixtureTracker,
  createUserWithRole,
  restoreChannelLimits,
} from "../helpers/admin-fixtures.mjs";
import {
  clickWhenEnabled,
  confirmDialogAction,
  loaded,
  uiSignIn,
} from "../helpers/admin-ui-helpers.mjs";
import { assertAuditLogRecorded } from "../helpers/audit-assertions.mjs";

const tracker = createFixtureTracker();
let adminActor;
let originalLimits;

function waitForBrowserSocketReady(page, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      page.off("websocket", onWebSocket);
      page.off("response", onResponse);
    };
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      if (err) reject(err);
      else resolve();
    };
    const timer = setTimeout(
      () =>
        finish(new Error("Timed out waiting for browser Socket.IO handshake")),
      timeoutMs,
    );

    const onWebSocket = (ws) => {
      if (!ws.url().includes("/socket.io/")) return;
      const onFrame = (frame) => {
        const payload = typeof frame?.payload === "string" ? frame.payload : "";
        if (payload.startsWith("40")) {
          ws.off("framereceived", onFrame);
          finish();
        }
      };
      ws.on("framereceived", onFrame);
    };

    const onResponse = (res) => {
      try {
        const u = new URL(res.url());
        if (
          u.pathname.startsWith("/socket.io/") &&
          u.searchParams.get("transport") === "polling" &&
          res.request().method() === "POST" &&
          res.status() === 200
        ) {
          finish();
        }
      } catch {
        // Ignore non-HTTP URLs
      }
    };

    page.on("websocket", onWebSocket);
    page.on("response", onResponse);
  });
}

test.beforeAll(async () => {
  adminActor = await createUserWithRole("t3-ui-admin", "ADMIN", { tracker });
  originalLimits = await captureChannelLimits(adminActor.accessToken);
});

test.afterAll(async () => {
  await restoreChannelLimits(adminActor?.accessToken, originalLimits);
  await cleanupAdminFixtures(tracker);
  await disconnectDb();
});

test("T3-05-UI Quota limit update & reset emit Socket.IO ai_quotas:updated, sync /admin UI live, and persist AdminAuditLog", async ({
  page,
}) => {
  const socketOrigin = new URL(process.env.API_URL).origin;
  const socket = io(socketOrigin, {
    auth: { token: adminActor.accessToken },
    transports: ["websocket", "polling"],
  });

  const beforeLimits = await captureChannelLimits(adminActor.accessToken);

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Socket.IO connect timeout")),
        10_000,
      );
      socket.once("connect", () => {
        clearTimeout(timer);
        resolve();
      });
      socket.once("connect_error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    await uiSignIn(page, adminActor);

    const browserSocketReady = waitForBrowserSocketReady(page);
    await page.goto("/admin?tab=ai-quota");
    await expect(
      page.getByTestId("admin-quota-channel-E2E_TEST"),
    ).toBeVisible(loaded);
    await browserSocketReady;
    await page.waitForLoadState("networkidle");

    const limitEventPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Timed out waiting for ai_quotas:updated")),
        10_000,
      );
      const handler = (snapshot) => {
        const ch = snapshot?.channels?.find((c) => c.channelId === "E2E_TEST");
        if (ch?.quotaLimit === 550_000) {
          clearTimeout(timer);
          socket.off("ai_quotas:updated", handler);
          resolve(snapshot);
        }
      };
      socket.on("ai_quotas:updated", handler);
    });

    const patchRes = await api()
      .patch("/settings/ai-quotas/limit")
      .set(authHeader(adminActor.accessToken))
      .send({ channelId: "E2E_TEST", quotaLimit: 550_000 });
    expect(patchRes.status).toBe(200);

    const socketSnapshot = await limitEventPromise;
    expect(
      socketSnapshot.channels.find((c) => c.channelId === "E2E_TEST").quotaLimit,
    ).toBe(550_000);

    const limitInput = page.getByTestId("admin-quota-limit-input-E2E_TEST");
    await expect(limitInput).toHaveValue("550000", loaded);

    const resetEventPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(
        () =>
          reject(new Error("Timed out waiting for reset ai_quotas:updated")),
        10_000,
      );
      socket.once("ai_quotas:updated", (snapshot) => {
        clearTimeout(timer);
        resolve(snapshot);
      });
    });

    const resetApiWait = page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname === "/api/settings/ai-quotas/reset" &&
        res.request().method() === "POST" &&
        res.status() === 200,
      loaded,
    );

    await clickWhenEnabled(page.getByTestId("admin-quota-reset-E2E_TEST"));
    const [, resetSnapshot] = await Promise.all([
      resetApiWait,
      resetEventPromise,
      confirmDialogAction(page, /Reset/i),
    ]);
    const resetChannel = resetSnapshot.channels.find(
      (c) => c.channelId === "E2E_TEST",
    );
    expect(resetChannel).toEqual(
      expect.objectContaining({
        channelId: "E2E_TEST",
        quotaLimit: 550_000,
        effectiveUsedTokens: 0,
        remainingTokens: 550_000,
        status: "ACTIVE",
      }),
    );
    expect(resetChannel.channelUsedTokens.totalTokens).toBe(0);
    expect(resetChannel.channelUsedTokens.requestCount).toBe(0);

    await expect(
      page.getByRole("status").filter({ hasText: /reset/i }).first(),
    ).toBeVisible(loaded);
    await expect(limitInput).toHaveValue("550000", loaded);
    await expect(
      page.getByTestId("admin-quota-channel-E2E_TEST"),
    ).toContainText(/550,000/, loaded);

    const db = await getDb();
    const limitAudit = await assertAuditLogRecorded(db, {
      actorId: adminActor.userId,
      action: "AI_QUOTA_LIMIT_UPDATE",
      targetId: "E2E_TEST",
    });
    expect(limitAudit.afterSnapshot).toBeTruthy();

    await assertAuditLogRecorded(db, {
      actorId: adminActor.userId,
      action: "AI_QUOTA_RESET",
      targetId: "E2E_TEST",
    });
  } finally {
    socket.disconnect();
    await restoreChannelLimits(adminActor.accessToken, beforeLimits);
  }
});

test("T3-07 Active browser session suspended -> protected requests fail and session is redirected to /login with error UX", async ({
  browser,
}) => {
  const target = await createUserWithRole("t3-07-ui-susp", "USER", {
    tracker,
  });
  const { context, page } = await newIsolatedPage(browser);

  try {
    await uiSignIn(page, target);
    await expect(page).toHaveURL(/\/projects(?:\?|$)/, loaded);

    let suspendedApiBody = null;
    let resolveSuspendedApi;
    const suspendedApiPromise = new Promise((resolve) => {
      resolveSuspendedApi = resolve;
    });

    await page.route("**/api/**", async (route) => {
      const pathname = new URL(route.request().url()).pathname;
      if (pathname.startsWith("/api/auth/")) {
        await route.continue();
        return;
      }
      const response = await route.fetch();
      if (response.status() === 403 && !suspendedApiBody) {
        const body = await response.json().catch(() => null);
        if (body?.code === "ACCOUNT_SUSPENDED") {
          suspendedApiBody = body;
          resolveSuspendedApi(body);
        }
      }
      await route.fulfill({ response });
    });

    const suspendRes = await api()
      .patch(`/admin/users/${target.userId}/suspend`)
      .set(authHeader(adminActor.accessToken))
      .send({ suspended: true });
    expect(suspendRes.status).toBe(200);

    if (/\/projects(?:\?|$)/.test(page.url())) {
      await page.reload().catch(() => {});
    }

    await expect
      .poll(() => suspendedApiBody?.code, loaded)
      .toBe("ACCOUNT_SUSPENDED");
    await suspendedApiPromise;
    await page.unroute("**/api/**");

    await expect(page).toHaveURL(/\/login(?:\?|$)/, loaded);
    await expect(page.locator("#auth-session-notice")).toContainText(
      /Your account has been suspended\. Please contact an administrator\./i,
      loaded,
    );
    const storedToken = await page.evaluate(() =>
      localStorage.getItem("token"),
    );
    expect(storedToken).toBeNull();

    await page.locator("#auth-email").fill(target.email);
    await page.locator("#auth-password").fill(target.password);
    await page.locator("#auth-submit-btn").click();

    const serverError = page.locator("#auth-server-error");
    await expect(serverError).toBeVisible(loaded);
    await expect(serverError).toContainText(
      /Your account has been suspended\. Please contact an administrator\./i,
      loaded,
    );
    await expect(page).toHaveURL(/\/login(?:\?|$)/, loaded);
  } finally {
    await context.close();
  }
});
