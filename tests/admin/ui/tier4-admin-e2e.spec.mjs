import { expect } from "@playwright/test";
import { api, authHeader, loginUser } from "../../helpers/api.mjs";
import { disconnectDb, getDb } from "../../helpers/db.mjs";
import { newIsolatedPage, test } from "../../helpers/ui.mjs";
import {
  captureChannelLimits,
  cleanupAdminFixtures,
  createFixtureTracker,
  createUserWithRole,
  getTodayInQuotaTimezone,
  restoreChannelLimits,
  seedProjectAndJob,
} from "../helpers/admin-fixtures.mjs";
import {
  clickWhenEnabled,
  confirmDialogAction,
  getAdminNavLink,
  inspectSleekIndustrialDarkMode,
  loaded,
  navigateToAdminFromProjects,
  switchAdminTab,
  uiSignIn,
} from "../helpers/admin-ui-helpers.mjs";
import { assertAuditLogRecorded } from "../helpers/audit-assertions.mjs";

const tracker = createFixtureTracker();
let adminActor;
let superAdminActor;
let originalLimits;

async function assertKpiNumericMatch(
  locator,
  expectedValue,
  { isDurationMs = false } = {},
) {
  await expect(locator).toBeVisible(loaded);
  await expect(locator).toContainText(/\d/, loaded);
  const text = await locator.innerText();
  const formatted = expectedValue.toLocaleString();
  const plain = String(expectedValue);

  const escapedFormatted = formatted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const escapedPlain = plain.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const exactRe = new RegExp(
    `(?:^|\\D)(?:${escapedFormatted}|${escapedPlain})(?:$|\\D)`,
  );

  if (exactRe.test(text)) {
    return;
  }

  if (isDurationMs) {
    const h = text.match(/(\d+(?:\.\d+)?)\s*h/i);
    const m = text.match(/(\d+(?:\.\d+)?)\s*m(?!s)/i);
    const s = text.match(/(\d+(?:\.\d+)?)\s*s/i);
    const ms = text.match(/([\d,]+)\s*ms/i);
    let parsedMs = null;
    if (h || m || s) {
      parsedMs =
        (h ? Number(h[1]) * 3_600_000 : 0) +
        (m ? Number(m[1]) * 60_000 : 0) +
        (s ? Number(s[1]) * 1_000 : 0);
    } else if (ms) {
      parsedMs = Number(ms[1].replace(/,/g, ""));
    }
    expect(parsedMs).not.toBeNull();
    const tolerance = Math.max(1_000, expectedValue * 0.05);
    expect(Math.abs(parsedMs - expectedValue)).toBeLessThanOrEqual(tolerance);
    return;
  }

  const compact = text.match(/([\d,.]+)\s*([KMB])\b/i);
  if (compact) {
    const mult = { K: 1e3, M: 1e6, B: 1e9 }[compact[2].toUpperCase()];
    const approx = Number(compact[1].replace(/,/g, "")) * mult;
    const tolerance = Math.max(100, expectedValue * 0.05);
    expect(Math.abs(approx - expectedValue)).toBeLessThanOrEqual(tolerance);
    return;
  }

  throw new Error(
    `KPI text "${text.trim()}" did not match expected value ${formatted} (${plain})`,
  );
}

test.beforeAll(async () => {
  adminActor = await createUserWithRole("t4-admin", "ADMIN", { tracker });
  superAdminActor = await createUserWithRole("t4-super", "SUPERADMIN", {
    tracker,
  });
  originalLimits = await captureChannelLimits(adminActor.accessToken);
});

test.afterAll(async () => {
  await restoreChannelLimits(adminActor?.accessToken, originalLimits);
  await cleanupAdminFixtures(tracker);
  await disconnectDb();
});

test("T4-01 Admin login, /projects -> /admin navigation, tab reload persistence, Sleek Industrial Dark Mode & English audit", async ({
  page,
}) => {
  await uiSignIn(page, adminActor);
  await navigateToAdminFromProjects(page);

  await expect(
    page.getByRole("tab", { name: "Overview & Analytics" }),
  ).toBeVisible(loaded);
  await expect(
    page.getByRole("tab", { name: "User Management" }),
  ).toBeVisible(loaded);
  await expect(page.getByRole("tab", { name: "AI Quota" })).toBeVisible(loaded);

  await expect(page.getByTestId("admin-kpi-users")).toBeVisible(loaded);

  const designAudit = await inspectSleekIndustrialDarkMode(page);
  expect(designAudit.dataTheme).toBe("dark");
  expect(designAudit.bodyLuminance).not.toBeNull();
  expect(designAudit.bodyLuminance).toBeLessThan(0.15);
  expect(designAudit.gradientViolations).toEqual([]);
  expect(designAudit.hasVietnameseDiacritics).toBe(false);
  expect(designAudit.kpiValues.length).toBeGreaterThanOrEqual(6);
  for (const kpi of designAudit.kpiValues) {
    expect(kpi.hasTabularNums).toBe(true);
  }

  await switchAdminTab(page, "users");
  await page.goto("/admin?tab=users");
  await page.reload();
  await expect(
    page
      .getByRole("tab", { name: "User Management" })
      .or(page.getByTestId("admin-tab-users"))
      .first(),
  ).toHaveAttribute("aria-selected", "true", loaded);

  const backBtn = page
    .getByTestId("admin-back-to-projects")
    .or(page.getByRole("link", { name: /Back to Projects/i }))
    .or(page.getByRole("button", { name: /Back to Projects/i }))
    .first();
  await clickWhenEnabled(backBtn);
  await expect(page).toHaveURL(/\/projects(?:\?|$)/, loaded);
});

test("T4-02 Tab 1 Overview & Analytics live KPIs, Top AI Users, Recent Jobs, and DB/Redis health match API", async ({
  page,
}) => {
  const db = await getDb();
  const maxAgg = await db.user.aggregate({
    _max: { aiTokenUsage: true },
  });
  const topTokenTarget = (maxAgg._max.aiTokenUsage ?? 0) + 20_000;

  const highAiUser = await createUserWithRole("t4-02-top", "USER", {
    name: "QA E2E Top AI",
    aiUsageCount: 11,
    aiTokenUsage: topTokenTarget,
    tracker,
  });
  const { project } = await seedProjectAndJob(highAiUser.userId, "t4-02-job", {
    status: "SUCCESS",
    computeTimeMs: 4321,
    tracker,
  });

  const apiRes = await api()
    .get("/analytics/dashboard")
    .set(authHeader(adminActor.accessToken));
  expect(apiRes.status).toBe(200);
  const { overview, health } = apiRes.body.data;

  await uiSignIn(page, adminActor);
  await page.goto("/admin?tab=overview");

  await assertKpiNumericMatch(
    page.getByTestId("admin-kpi-users"),
    overview.totalUsers,
  );
  await assertKpiNumericMatch(
    page.getByTestId("admin-kpi-projects"),
    overview.totalProjects,
  );
  await assertKpiNumericMatch(
    page.getByTestId("admin-kpi-jobs"),
    overview.totalJobs,
  );
  await assertKpiNumericMatch(
    page.getByTestId("admin-kpi-ai-requests"),
    overview.totalAiUsage,
  );
  await assertKpiNumericMatch(
    page.getByTestId("admin-kpi-ai-tokens"),
    overview.totalAiTokens,
  );
  await assertKpiNumericMatch(
    page.getByTestId("admin-kpi-compute-time"),
    overview.totalComputeTimeMs,
    { isDurationMs: true },
  );

  expect(Array.isArray(overview.jobsByStatus)).toBe(true);
  const successStatus = overview.jobsByStatus.find(
    (entry) => entry.status === "SUCCESS",
  );
  expect(successStatus).toBeDefined();
  const adminPageText = await page.getByTestId("admin-page").innerText();
  for (const entry of overview.jobsByStatus) {
    const escapedCount = entry.count.toLocaleString().replace(/,/g, ",?");
    const statusPattern = new RegExp(
      `(?:${entry.status}[\\s\\S]{0,60}${escapedCount}|${escapedCount}[\\s\\S]{0,60}${entry.status})`,
      "i",
    );
    expect(adminPageText).toMatch(statusPattern);
  }

  await expect(page.getByTestId("admin-health-db")).toContainText(
    health.db.connected ? /Connected/i : /Disconnected|Offline|Error/i,
    loaded,
  );
  await expect(page.getByTestId("admin-health-redis")).toContainText(
    health.redis.connected
      ? /Connected|Online|Healthy/i
      : /Disconnected|Offline|Unavailable|Error/i,
    loaded,
  );

  const topUsersTable = page.getByTestId("admin-top-users-table");
  await expect(topUsersTable).toBeVisible(loaded);
  await expect(topUsersTable).toContainText(highAiUser.email, loaded);
  await expect(topUsersTable).toContainText(
    topTokenTarget.toLocaleString(),
    loaded,
  );

  const recentJobsTable = page.getByTestId("admin-recent-jobs-table");
  await expect(recentJobsTable).toBeVisible(loaded);
  await expect(recentJobsTable).toContainText(project.name, loaded);
});

test("T4-03 Tab 2 User Management search, filter, suspend/unsuspend, and unlock locked account with AdminAuditLog", async ({
  page,
}) => {
  const activeTarget = await createUserWithRole("t4-03-act", "USER", {
    name: "QA E2E Active Target",
    tracker,
  });
  const lockedTarget = await createUserWithRole("t4-03-lock", "USER", {
    name: "QA E2E Locked Target",
    tracker,
  });

  for (let i = 0; i < 5; i++) {
    await loginUser({
      email: lockedTarget.email,
      password: "WrongPassword123!",
    });
  }

  await uiSignIn(page, adminActor);
  await page.goto("/admin?tab=users");

  const searchInput = page.getByTestId("admin-users-search");
  const statusFilter = page.getByTestId("admin-users-status-filter");

  await searchInput.fill(activeTarget.email);
  const activeRow = page.getByTestId(`admin-user-row-${activeTarget.userId}`);
  await expect(activeRow).toBeVisible(loaded);

  await clickWhenEnabled(
    page.getByTestId(`admin-user-suspend-${activeTarget.userId}`),
  );
  await confirmDialogAction(page, /Suspend/i);
  await expect(activeRow).toContainText(/Suspended/i, loaded);

  const db = await getDb();
  const dbSuspended = await db.user.findUnique({
    where: { id: activeTarget.userId },
    select: { isSuspended: true, refreshToken: true },
  });
  expect(dbSuspended.isSuspended).toBe(true);
  expect(dbSuspended.refreshToken).toBeNull();

  await statusFilter.selectOption("SUSPENDED");
  await searchInput.fill(activeTarget.email);
  await expect(activeRow).toBeVisible(loaded);

  await statusFilter.selectOption("LOCKED");
  await searchInput.fill(lockedTarget.email);
  const lockedRow = page.getByTestId(`admin-user-row-${lockedTarget.userId}`);
  await expect(lockedRow).toBeVisible(loaded);
  await expect(activeRow).toHaveCount(0);

  await clickWhenEnabled(
    page.getByTestId(`admin-user-unlock-${lockedTarget.userId}`),
  );
  const maybeDialog = page.getByRole("dialog");
  if (await maybeDialog.isVisible().catch(() => false)) {
    await confirmDialogAction(page, /Unlock/i);
  }

  await statusFilter.selectOption("ACTIVE");
  await searchInput.fill(lockedTarget.email);
  await expect(lockedRow).toBeVisible(loaded);

  const recoveredLogin = await loginUser({
    email: lockedTarget.email,
    password: lockedTarget.password,
  });
  expect(recoveredLogin.status).toBe(200);

  await statusFilter.selectOption("SUSPENDED");
  await searchInput.fill(activeTarget.email);
  await expect(activeRow).toBeVisible(loaded);
  await clickWhenEnabled(
    page.getByTestId(`admin-user-suspend-${activeTarget.userId}`),
  );
  await confirmDialogAction(page, /Unsuspend/i);

  await statusFilter.selectOption("ACTIVE");
  await searchInput.fill(activeTarget.email);
  await expect(activeRow).toBeVisible(loaded);

  await searchInput.fill("");
  await statusFilter.selectOption("ALL");
  await expect(
    page.locator('[data-testid^="admin-user-row-"]').first(),
  ).toBeVisible(loaded);

  await assertAuditLogRecorded(db, {
    actorId: adminActor.userId,
    action: "USER_SUSPEND",
    targetModel: "User",
    targetId: activeTarget.userId,
  });
  await assertAuditLogRecorded(db, {
    actorId: adminActor.userId,
    action: "USER_UNLOCK",
    targetModel: "User",
    targetId: lockedTarget.userId,
  });
  await assertAuditLogRecorded(db, {
    actorId: adminActor.userId,
    action: "USER_UNSUSPEND",
    targetModel: "User",
    targetId: activeTarget.userId,
  });
});

test("T4-04 Tab 2 ADMIN cannot change roles vs SUPERADMIN promotes USER -> ADMIN -> verified in isolated browser", async ({
  browser,
}) => {
  const promotable = await createUserWithRole("t4-04-promo", "USER", {
    name: "QA E2E Promotable",
    tracker,
  });

  const adminCtx = await newIsolatedPage(browser);
  try {
    await uiSignIn(adminCtx.page, adminActor);
    await adminCtx.page.goto("/admin?tab=users");
    await adminCtx.page
      .getByTestId("admin-users-search")
      .fill(promotable.email);
    await expect(
      adminCtx.page.getByTestId(`admin-user-row-${promotable.userId}`),
    ).toBeVisible(loaded);

    const roleControl = adminCtx.page.getByTestId(
      `admin-user-role-select-${promotable.userId}`,
    );
    const count = await roleControl.count();
    if (count > 0) {
      await expect(roleControl).toBeDisabled(loaded);
    }
  } finally {
    await adminCtx.context.close();
  }

  const superCtx = await newIsolatedPage(browser);
  try {
    await uiSignIn(superCtx.page, superAdminActor);
    await superCtx.page.goto("/admin?tab=users");
    await superCtx.page
      .getByTestId("admin-users-search")
      .fill(promotable.email);

    const roleSelect = superCtx.page.getByTestId(
      `admin-user-role-select-${promotable.userId}`,
    );
    await expect(roleSelect).toBeEnabled(loaded);
    await roleSelect.selectOption("ADMIN");
    await confirmDialogAction(superCtx.page, /Confirm|Change Role|Update/i);

    await expect(
      superCtx.page.getByTestId(`admin-user-row-${promotable.userId}`),
    ).toContainText(/ADMIN/, loaded);

    const db = await getDb();
    await assertAuditLogRecorded(db, {
      actorId: superAdminActor.userId,
      action: "USER_ROLE_CHANGE",
      targetModel: "User",
      targetId: promotable.userId,
      verifyDiffKeys: ["systemRole"],
    });
  } finally {
    await superCtx.context.close();
  }

  const promotedCtx = await newIsolatedPage(browser);
  try {
    await uiSignIn(promotedCtx.page, promotable);
    await navigateToAdminFromProjects(promotedCtx.page);
    await switchAdminTab(promotedCtx.page, "users");
    const promotedSearch = promotedCtx.page.getByTestId("admin-users-search");
    await expect(promotedSearch).toBeVisible(loaded);
    await promotedSearch.fill(adminActor.email);
    await expect(
      promotedCtx.page.getByTestId(`admin-user-row-${adminActor.userId}`),
    ).toBeVisible(loaded);
    const ownRoleControl = promotedCtx.page.getByTestId(
      `admin-user-role-select-${adminActor.userId}`,
    );
    if ((await ownRoleControl.count()) > 0) {
      await expect(ownRoleControl).toBeDisabled(loaded);
    }
  } finally {
    await promotedCtx.context.close();
  }
});

test("T4-05 Tab 3 AI Quota channel limit update, channel reset & per-user aiUsageCount reset with reload & audit verification", async ({
  page,
}) => {
  const today = getTodayInQuotaTimezone();
  const usageTarget = await createUserWithRole("t4-05-quota", "USER", {
    name: "QA E2E Quota User",
    aiUsageCount: 22,
    aiUsageDate: today,
    aiTokenUsage: 3300,
    tracker,
  });

  const beforeLimits = await captureChannelLimits(adminActor.accessToken);
  const db = await getDb();

  try {
    await uiSignIn(page, adminActor);
    await page.goto("/admin?tab=ai-quota");

    const unitCard = page.getByTestId("admin-quota-channel-UNIT_TEST");
    await expect(unitCard).toBeVisible(loaded);

    const limitInput = page.getByTestId("admin-quota-limit-input-UNIT_TEST");
    await limitInput.fill("750000");

    const patchWait = page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname === "/api/settings/ai-quotas/limit" &&
        res.request().method() === "PATCH" &&
        res.status() === 200,
      loaded,
    );
    await Promise.all([
      patchWait,
      clickWhenEnabled(page.getByTestId("admin-quota-save-UNIT_TEST")),
    ]);

    await page.reload();
    await expect(
      page.getByTestId("admin-quota-limit-input-UNIT_TEST"),
    ).toHaveValue("750000", loaded);

    const resetWait = page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname === "/api/settings/ai-quotas/reset" &&
        res.request().method() === "POST" &&
        res.status() === 200,
      loaded,
    );
    await clickWhenEnabled(page.getByTestId("admin-quota-reset-CHATBOX"));
    await Promise.all([resetWait, confirmDialogAction(page, /Reset/i)]);

    const usageTable = page.getByTestId("admin-ai-usage-table");
    await expect(usageTable).toBeVisible(loaded);

    const usageSearch = page
      .getByTestId("admin-ai-usage-search")
      .or(page.getByPlaceholder(/search/i))
      .first();
    await expect(usageSearch).toBeVisible(loaded);
    await usageSearch.fill(usageTarget.email);

    const userUsageRow = page.getByTestId(
      `admin-ai-usage-row-${usageTarget.userId}`,
    );
    await expect(userUsageRow).toBeVisible(loaded);
    await expect(userUsageRow).toContainText("22", loaded);

    await clickWhenEnabled(
      page.getByTestId(`admin-ai-usage-reset-${usageTarget.userId}`),
    );
    await confirmDialogAction(page, /Reset/i);

    await expect(userUsageRow).not.toContainText(/\b22\b/, loaded);

    const refreshedDbUser = await db.user.findUnique({
      where: { id: usageTarget.userId },
      select: { aiUsageCount: true, aiUsageDate: true },
    });
    expect(refreshedDbUser.aiUsageCount).toBe(0);
    expect(refreshedDbUser.aiUsageDate).toBeNull();

    await assertAuditLogRecorded(db, {
      actorId: adminActor.userId,
      action: "AI_QUOTA_LIMIT_UPDATE",
      targetId: "UNIT_TEST",
    });
    await assertAuditLogRecorded(db, {
      actorId: adminActor.userId,
      action: "AI_QUOTA_RESET",
      targetId: "CHATBOX",
    });
    await assertAuditLogRecorded(db, {
      actorId: adminActor.userId,
      action: "USER_AI_QUOTA_RESET",
      targetModel: "User",
      targetId: usageTarget.userId,
    });
  } finally {
    await restoreChannelLimits(adminActor.accessToken, beforeLimits);
  }
});

test("T4-06 Non-admin (USER & OPERATOR) access denial, hidden Usage reset button, and suspended login error UX", async ({
  browser,
}) => {
  const regularUser = await createUserWithRole("t4-06-user", "USER", {
    tracker,
  });
  const operatorUser = await createUserWithRole("t4-06-oper", "OPERATOR", {
    tracker,
  });
  const suspendedUser = await createUserWithRole("t4-06-susp", "USER", {
    isSuspended: true,
    tracker,
  });

  for (const actor of [regularUser, operatorUser]) {
    const { context, page } = await newIsolatedPage(browser);
    try {
      await uiSignIn(page, actor);
      await expect(getAdminNavLink(page)).toHaveCount(0);

      await page.goto("/admin");
      const denied = page
        .getByTestId("admin-access-denied")
        .or(page.getByRole("heading", { name: /Access Denied/i }))
        .or(page.getByText(/Access Denied|403/i));
      await expect(denied.first()).toBeVisible(loaded);
      await expect(page.getByTestId("admin-users-table")).toHaveCount(0);

      await page.route(
        (url) =>
          url.pathname === "/api/settings/ai-quotas" ||
          url.pathname === "/api/settings/ai-quotas/",
        (route) =>
          route.fulfill({
            json: {
              success: true,
              data: {
                summary: {
                  usageDate: "2026-12-05",
                  timeZone: "Asia/Ho_Chi_Minh",
                  nextResetAt: new Date(Date.now() + 3_600_000).toISOString(),
                  totalQuotaPool: 4_000_000,
                  totalEffectiveUsedTokens: 8800,
                  totalRemainingTokens: 3_991_200,
                  totalRequests: 7,
                },
                channels: [
                  {
                    channelId: "UNIT_TEST",
                    label: "Unit Test Generation",
                    keyMode: "DEDICATED",
                    quotaLimit: 1_000_000,
                    effectiveUsedTokens: 8800,
                    remainingTokens: 991_200,
                    usagePercent: 0.9,
                    status: "ACTIVE",
                    channelUsedTokens: {
                      inputTokens: 4000,
                      outputTokens: 4800,
                      totalTokens: 8800,
                      requestCount: 7,
                    },
                  },
                ],
              },
            },
          }),
      );

      await page.goto("/main-editor?tab=settings&setting=usage");
      await expect(
        page.getByRole("heading", { name: "Models & Usage", exact: true }),
      ).toBeVisible(loaded);
      await expect(
        page.getByRole("button", { name: "Reset usage counters" }),
      ).toHaveCount(0);
    } finally {
      await context.close();
    }
  }

  const adminUsageCtx = await newIsolatedPage(browser);
  try {
    await adminUsageCtx.page.route(
      (url) =>
        url.pathname === "/api/settings/ai-quotas" ||
        url.pathname === "/api/settings/ai-quotas/",
      (route) =>
        route.fulfill({
          json: {
            success: true,
            data: {
              summary: {
                usageDate: "2026-12-05",
                timeZone: "Asia/Ho_Chi_Minh",
                nextResetAt: new Date(Date.now() + 3_600_000).toISOString(),
                totalQuotaPool: 4_000_000,
                totalEffectiveUsedTokens: 8800,
                totalRemainingTokens: 3_991_200,
                totalRequests: 7,
              },
              channels: [
                {
                  channelId: "UNIT_TEST",
                  label: "Unit Test Generation",
                  keyMode: "DEDICATED",
                  quotaLimit: 1_000_000,
                  effectiveUsedTokens: 8800,
                  remainingTokens: 991_200,
                  usagePercent: 0.9,
                  status: "ACTIVE",
                  channelUsedTokens: {
                    inputTokens: 4000,
                    outputTokens: 4800,
                    totalTokens: 8800,
                    requestCount: 7,
                  },
                },
              ],
            },
          },
        }),
    );

    await uiSignIn(adminUsageCtx.page, adminActor);
    await adminUsageCtx.page.goto("/main-editor?tab=settings&setting=usage");
    await expect(
      adminUsageCtx.page.getByRole("heading", {
        name: "Models & Usage",
        exact: true,
      }),
    ).toBeVisible(loaded);
    await expect(
      adminUsageCtx.page.getByRole("button", { name: "Reset usage counters" }),
    ).toBeVisible(loaded);
  } finally {
    await adminUsageCtx.context.close();
  }

  const suspCtx = await newIsolatedPage(browser);
  try {
    await suspCtx.page.goto("/login");
    await suspCtx.page.locator("#auth-email").fill(suspendedUser.email);
    await suspCtx.page.locator("#auth-password").fill(suspendedUser.password);
    await suspCtx.page.locator("#auth-submit-btn").click();

    const errBanner = suspCtx.page.locator("#auth-server-error");
    await expect(errBanner).toBeVisible(loaded);
    await expect(errBanner).toContainText(
      /Your account has been suspended\. Please contact an administrator\./i,
      loaded,
    );
    await expect(suspCtx.page).toHaveURL(/\/login(?:\?|$)/, loaded);
  } finally {
    await suspCtx.context.close();
  }
});
