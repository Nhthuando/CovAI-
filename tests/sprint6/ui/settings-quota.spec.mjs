import { expect } from "@playwright/test";
import { createTestUser } from "../../helpers/fixtures.mjs";
import { test } from "../../helpers/ui.mjs";
import { click, loaded, signIn } from "./support.mjs";

let user;
const settingPath = (setting) => "/main-editor?tab=settings&setting=" + setting;
const quotaPath = (url) => url.pathname === "/api/settings/ai-quotas" || url.pathname === "/api/settings/ai-quotas/";
const engines = [
  ["UNIT_TEST", "Unit Test Generation"],
  ["INTEGRATION_TEST", "Integration Test Engine"],
  ["E2E_TEST", "System / E2E Test Engine"],
  ["CHATBOX", "COV AI Chatbox"],
];

test.beforeAll(async () => {
  user = await createTestUser("s6-ui-settings");
});

async function openSetting(page, setting) {
  await signIn(page, user);
  await page.goto(settingPath(setting));
}

async function expectToast(page, title, message) {
  await expect(page.getByText(title, { exact: true })).toBeVisible(loaded);
  await expect(page.getByText(message, { exact: true })).toBeVisible(loaded);
}

test("TC_QUO_13 manual refresh confirms Gemini usage was retrieved", async ({ page }) => {
  await openSetting(page, "usage");
  await expect(page.getByRole("heading", { name: "Models & Usage", exact: true })).toBeVisible(loaded);
  const successfulRefresh = page.waitForResponse((response) =>
    quotaPath(new URL(response.url())) && response.request().method() === "GET" && response.status() === 200, loaded);
  await Promise.all([successfulRefresh, click(page.getByTitle("Refresh usage", { exact: true }))]);
  await expectToast(page, "Usage Refreshed", "Model usage metrics updated from server.");
});

test("TC_QUO_18 all four Gemini engines display Dedicated badges", async ({ page }) => {
  const channels = engines.map(([channelId, label]) => ({
    channelId, label, keyMode: "DEDICATED",
    channelUsedTokens: { inputTokens: 0, outputTokens: 0, totalTokens: 0, requestCount: 0 },
  }));
  await page.route(quotaPath, (route) => route.fulfill({
    json: { success: true, data: {
      channels,
      summary: { totalQuotaPool: 4000000, totalEffectiveUsedTokens: 0 },
    } },
  }));
  await openSetting(page, "usage");
  const usage = page.getByText("Usage by Engine", { exact: true }).locator("..");
  await expect(usage.getByText("Dedicated", { exact: true })).toHaveCount(4, loaded);
  for (const [, label] of engines) {
    const engine = usage.getByText(label, { exact: true }).locator("..");
    await expect(engine.getByText("Dedicated", { exact: true })).toBeVisible(loaded);
  }
});

test("TC_QUO_19 Profile shows an inline error for a whitespace-only name", async ({ page }) => {
  await openSetting(page, "profile");
  const name = page.locator("#profile-name");
  await expect(name).toHaveValue(user.name, loaded);
  await name.fill(" ");
  await click(page.getByRole("button", { name: "Save Changes", exact: true }));
  await expect(name.locator("..").getByText("Name is required!", { exact: true })).toBeVisible(loaded);
});

test("TC_QUO_20 Profile blocks saving an avatar over 2 MiB", async ({ page }) => {
  await openSetting(page, "profile");
  await expect(page.locator("#profile-name")).toHaveValue(user.name, loaded);
  await page.locator("#avatar-upload").setInputFiles({
    name: "avatar.png", mimeType: "image/png", buffer: Buffer.alloc(2097153),
  });
  await click(page.getByRole("button", { name: "Save Changes", exact: true }));
  await expectToast(page, "Avatar Too Large", "Avatar image size must not exceed 2MB. Please select a smaller photo.");
});

test("TC_QUO_21 the selected light theme survives reloading", async ({ page }) => {
  await openSetting(page, "appearance");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark", loaded);
  await click(page.getByText("Light Clean", { exact: true }));
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light", loaded);
});

test("TC_QUO_22 System Default follows browser color scheme changes", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await openSetting(page, "appearance");
  await click(page.getByText("System Default", { exact: true }));
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light", loaded);
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark", loaded);
});

test("TC_QUO_23 Security displays the first matching password validation message", async ({ page }) => {
  await openSetting(page, "security");
  const form = page.locator("form").filter({ has: page.getByRole("button", { name: "Update Password", exact: true }) });
  for (const [current, next, confirmation, message] of [
    ["", "Abcdef12", "Abcdef12", "Please enter your current password."],
    ["Current123!", "Abcd123", "Abcd123", "New password must be at least 8 characters long."],
    ["Current123!", "Abcdef12", "Abcdef13", "Confirm password does not match new password."],
  ]) {
    await form.getByPlaceholder("Enter current password").fill(current);
    await form.getByPlaceholder("At least 8 characters").fill(next);
    await form.getByPlaceholder("Repeat new password").fill(confirmation);
    await click(form.getByRole("button", { name: "Update Password", exact: true }));
    await expect(page.getByText(message, { exact: true })).toBeVisible(loaded);
  }
});
