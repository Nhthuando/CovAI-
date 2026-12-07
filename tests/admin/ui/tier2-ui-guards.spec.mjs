import { expect } from "@playwright/test";
import { disconnectDb } from "../../helpers/db.mjs";
import { newIsolatedPage, test } from "../../helpers/ui.mjs";
import {
  cleanupAdminFixtures,
  createFixtureTracker,
  createUserWithRole,
} from "../helpers/admin-fixtures.mjs";
import {
  getAdminNavLink,
  loaded,
  uiSignIn,
} from "../helpers/admin-ui-helpers.mjs";

const tracker = createFixtureTracker();
let standardUser;
let operatorUser;

test.beforeAll(async () => {
  standardUser = await createUserWithRole("t2-ui-user", "USER", { tracker });
  operatorUser = await createUserWithRole("t2-ui-oper", "OPERATOR", {
    tracker,
  });
});

test.afterAll(async () => {
  await cleanupAdminFixtures(tracker);
  await disconnectDb();
});

test("T2-R1-06 Non-admin (USER and OPERATOR) navigating to /admin is denied access and never sees admin tabs", async ({
  browser,
}) => {
  for (const actor of [standardUser, operatorUser]) {
    const { context, page } = await newIsolatedPage(browser);
    try {
      await uiSignIn(page, actor);
      await expect(getAdminNavLink(page)).toHaveCount(0);

      let fetchedAdminUsers = false;
      page.on("response", (res) => {
        if (
          new URL(res.url()).pathname.startsWith("/api/admin/") &&
          res.status() === 200
        ) {
          fetchedAdminUsers = true;
        }
      });

      await page.goto("/admin");
      const denied = page
        .getByTestId("admin-access-denied")
        .or(page.getByRole("heading", { name: /Access Denied/i }))
        .or(page.getByText(/Access Denied|403/i));
      await expect(denied.first()).toBeVisible(loaded);

      await expect(page.getByTestId("admin-users-table")).toHaveCount(0);
      await expect(page.getByTestId("admin-top-users-table")).toHaveCount(0);
      expect(fetchedAdminUsers).toBe(false);

      const backLink = page
        .getByTestId("admin-back-to-projects")
        .or(page.getByRole("link", { name: /Back to Projects/i }))
        .or(page.getByRole("button", { name: /Back to Projects/i }));
      await expect(backLink.first()).toBeVisible(loaded);
    } finally {
      await context.close();
    }
  }
});

test("T2-R5-06 Usage.jsx hides 'Reset usage counters' for non-admin USER and OPERATOR even when usage > 0", async ({
  browser,
}) => {
  const mockedSnapshot = {
    success: true,
    data: {
      summary: {
        usageDate: "2026-12-05",
        timeZone: "Asia/Ho_Chi_Minh",
        nextResetAt: new Date(Date.now() + 3_600_000).toISOString(),
        totalQuotaPool: 4_000_000,
        totalEffectiveUsedTokens: 5000,
        totalRemainingTokens: 3_995_000,
        totalRequests: 4,
      },
      channels: [
        {
          channelId: "UNIT_TEST",
          label: "Unit Test Generation",
          keyMode: "DEDICATED",
          quotaLimit: 1_000_000,
          effectiveUsedTokens: 5000,
          remainingTokens: 995_000,
          usagePercent: 0.5,
          status: "ACTIVE",
          channelUsedTokens: {
            inputTokens: 2000,
            outputTokens: 3000,
            totalTokens: 5000,
            requestCount: 4,
          },
        },
        {
          channelId: "INTEGRATION_TEST",
          label: "Integration Test Engine",
          keyMode: "DEDICATED",
          quotaLimit: 1_000_000,
          effectiveUsedTokens: 0,
          remainingTokens: 1_000_000,
          usagePercent: 0,
          status: "ACTIVE",
          channelUsedTokens: {
            inputTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            requestCount: 0,
          },
        },
        {
          channelId: "E2E_TEST",
          label: "System / E2E Test Engine",
          keyMode: "DEDICATED",
          quotaLimit: 1_000_000,
          effectiveUsedTokens: 0,
          remainingTokens: 1_000_000,
          usagePercent: 0,
          status: "ACTIVE",
          channelUsedTokens: {
            inputTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            requestCount: 0,
          },
        },
        {
          channelId: "CHATBOX",
          label: "COV AI Chatbox",
          keyMode: "DEDICATED",
          quotaLimit: 1_000_000,
          effectiveUsedTokens: 0,
          remainingTokens: 1_000_000,
          usagePercent: 0,
          status: "ACTIVE",
          channelUsedTokens: {
            inputTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            requestCount: 0,
          },
        },
      ],
    },
  };

  for (const actor of [standardUser, operatorUser]) {
    const { context, page } = await newIsolatedPage(browser);
    try {
      await page.route(
        (url) =>
          url.pathname === "/api/settings/ai-quotas" ||
          url.pathname === "/api/settings/ai-quotas/",
        (route) => route.fulfill({ json: mockedSnapshot }),
      );

      await uiSignIn(page, actor);
      await page.goto("/main-editor?tab=settings&setting=usage");

      await expect(
        page.getByRole("heading", { name: "Models & Usage", exact: true }),
      ).toBeVisible(loaded);
      await expect(page.getByText(/5,000/).first()).toBeVisible(loaded);
      await expect(
        page.getByRole("button", { name: "Reset usage counters" }),
      ).toHaveCount(0);
    } finally {
      await context.close();
    }
  }
});
