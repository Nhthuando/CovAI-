import { expect } from "@playwright/test";
import { zipFiles } from "../../helpers/archive.mjs";
import { createTestUser } from "../../helpers/fixtures.mjs";
import { cleanupProject } from "../../helpers/project-fixtures.mjs";
import { dismissTours, test } from "../../helpers/ui.mjs";

const timeout = { timeout: 20_000 };
let user;
let importedProjectId;
test.describe.configure({ timeout: 300_000 });

test.beforeAll(async () => {
  user = await createTestUser("s7-demo-import", { password: "DemoS7!2026" });
});

test.afterAll(async () => {
  if (importedProjectId) await cleanupProject(user, importedProjectId);
});

async function login(page, password) {
  await dismissTours(page);
  await page.goto("/login");
  await page.locator("#auth-email").fill(user.email);
  await page.locator("#auth-password").fill(password);
  const submit = page.locator("#auth-submit-btn");
  await expect(submit).toBeEnabled(timeout);
  await submit.click();
}

test("TC_DEMO_03 shows the incorrect password alert", async ({ page }) => {
  await login(page, "Wrong123!");
  const alert = page.getByRole("alert").filter({ hasText: "Incorrect email or password" });
  await expect(alert).toHaveText("Incorrect email or password", timeout);
});

test("TC_DEMO_05 shows the indexing toast after importing the ZIP", async ({ page }) => {
  await login(page, user.password);
  await expect(page).toHaveURL(/\/projects$/, timeout);
  const add = page.locator('[data-guide="portfolio-add-project"]');
  await expect(add).toBeEnabled(timeout);
  await add.click();
  const dialog = page.getByRole("dialog", { name: "Add repository", exact: true });
  const archive = dialog.locator("#browse-files-btn");
  await expect(archive).toBeEnabled(timeout);
  const [chooser] = await Promise.all([page.waitForEvent("filechooser", timeout), archive.click()]);
  await chooser.setFiles({
    name: "demo-todo-app.zip",
    mimeType: "application/zip",
    buffer: zipFiles({
      "package.json": '{"name":"demo-todo-app","version":"1.0.0"}',
      "src/todo.js": "module.exports = (title) => ({ title, done: false });",
    }),
  });
  const submit = dialog.getByRole("button", { name: "Import archive", exact: true });
  await expect(submit).toBeEnabled(timeout);
  const creation = page.waitForResponse((response) => response.request().method() === "POST"
    && new URL(response.url()).pathname.replace(/\/$/, "") === "/api/projects", timeout);
  await submit.click();
  const response = await creation;
  importedProjectId = (await response.json()).data?.id;
  await expect(page.getByText("Processing started", { exact: true })).toBeVisible(timeout);
});
