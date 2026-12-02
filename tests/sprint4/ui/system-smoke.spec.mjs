import { expect } from "@playwright/test";
import { createTestUser } from "../../helpers/fixtures.mjs";
import { dismissTours, test } from "../../helpers/ui.mjs";
import { jestFiles, projectFixture } from "../fixtures.mjs";
import { click, login, timeout } from "./ui-fixtures.mjs";

test.describe.configure({ timeout: 300_000 });

const demo = projectFixture("s4-smoke-ui");
const disposable = projectFixture("s4-smoke-delete");
let user;

test.beforeAll(async () => {
  user = await createTestUser("s4-smoke-ui", { password: "SmokePass123!" });
  await demo.start({ user, files: jestFiles, name: "demo" });
  await disposable.start({ user, name: "sitqa_delete" });
});

test.afterAll(async () => {
  await demo.dispose();
  await disposable.dispose();
});

test("TC_SIT_02 shows the email input with its company-address placeholder", async ({ page }) => {
  await page.goto("/login");
  const input = page.locator("#auth-email");
  await expect(input).toBeVisible(timeout);
  await expect(input).toHaveAttribute("placeholder", "alex@company.com", timeout);
});

test("TC_SIT_03 email sign-in opens the project portfolio", async ({ page }) => {
  await dismissTours(page);
  await page.goto("/login");
  await page.locator("#auth-email").fill(user.email);
  await page.locator("#auth-password").fill(user.password);
  await click(page.locator("#auth-submit-btn"));
  await expect(page).toHaveURL((url) => url.pathname === "/projects", timeout);
});

test("TC_SIT_04 shows Logic Analysis navigation in the editor", async ({ page }) => {
  await login(page, user);
  await page.goto("/main-editor?projectId=" + demo.project.id + "&tab=overview");
  const bar = page.locator('[data-guide="activity-bar"]');
  await expect(bar.getByRole("button", { name: "Logic Analysis", exact: true })).toBeVisible(timeout);
});

test("TC_SIT_10 confirmed sign-out returns to the landing page", async ({ page }) => {
  await login(page, user);
  await click(page.locator("header").getByRole("button", { name: "Sign Out", exact: true }));
  const dialog = page.getByRole("dialog", { name: "Sign Out", exact: true });
  await click(dialog.getByRole("button", { name: "Sign Out", exact: true }));
  await expect(page).toHaveURL((url) => url.pathname === "/", timeout);
});

test("TC_SIT_16 confirmed deletion removes the workspace portfolio card", async ({ page }) => {
  await login(page, user);
  const card = page.locator("#project-card-" + disposable.project.id);
  await click(card.getByRole("button", { name: "Project actions", exact: true }));
  await click(card.getByRole("button", { name: "Delete workspace", exact: true }));
  const dialog = page.getByRole("dialog", { name: "Delete Project Workspace", exact: true });
  await click(dialog.getByRole("button", { name: "Delete Permanently", exact: true }));
  await expect(card).toBeHidden(timeout);
});
