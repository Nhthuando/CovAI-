import { expect } from "@playwright/test";
import { dismissTours, test, uiLogin } from "../../helpers/ui.mjs";
import { withProject } from "../project-fixtures.mjs";

async function analyzeAndOpenFile(page, user, project, snapshot, filePath) {
  await dismissTours(page);
  await uiLogin(page, user.email, user.password);
  await expect(page).toHaveURL(/\/projects(?:\?|$)/);
  await page.goto(`/main-editor?projectId=${project.id}&snapshotId=${snapshot.id}&tab=architecture`);
  const runAnalysis = page.locator("header").getByRole("button", { name: "Run Analysis", exact: true });
  await expect(runAnalysis).toBeEnabled({ timeout: 30_000 });
  await runAnalysis.click();
  const graph = page.locator("svg:has(#arch-dot-grid)").locator("..");
  const file = graph.getByTitle(filePath, { exact: true });
  await expect(file).toBeVisible({ timeout: 180_000 });
  await file.click();
}

test("TC_AST_18 displays the arrow and export badges and exact source range", async ({ page }) => {
  test.setTimeout(240_000);
  const filePath = "checkout.service.js";
  await withProject("ast18", { [filePath]: "export const checkout = () => true;" }, async ({ user, project, snapshot }) => {
    await analyzeAndOpenFile(page, user, project, snapshot, filePath);
    const row = page.getByText("checkout", { exact: true }).locator("../..");
    await expect(row.getByText("=>", { exact: true })).toBeVisible();
    const exportBadge = row.getByText("exp", { exact: true });
    await expect(exportBadge).toBeVisible();
    await expect(exportBadge).toHaveText("EXP", { useInnerText: true });
    await expect(row.getByText("L1–L1", { exact: true })).toBeVisible();
  });
});

test("TC_AST_19 displays the empty function list for a constants file", async ({ page }) => {
  test.setTimeout(240_000);
  const filePath = "constants.js";
  await withProject("ast19", { [filePath]: "export const PI = 3.14;" }, async ({ user, project, snapshot }) => {
    await analyzeAndOpenFile(page, user, project, snapshot, filePath);
    await expect(page.getByText("No functions detected in this file.", { exact: true })).toBeVisible();
  });
});
