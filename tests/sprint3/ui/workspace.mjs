import { expect } from "@playwright/test";
import { dismissTours, uiLogin } from "../../helpers/ui.mjs";

export const samePath = (path) => (url) => url.pathname === "/api" + path;
export const ok = (data, status = 200) => ({ status, json: { success: true, data } });

export async function openTestWorkspace(page, { project, snapshot, user }, level) {
  await dismissTours(page);
  await uiLogin(page, user.email, user.password);
  await expect(page).toHaveURL(/\/projects(?:\?|$)/, { timeout: 20_000 });
  await page.goto("/main-editor?projectId=" + project.id + "&snapshotId=" + snapshot.id + "&tab=explorer");
  const tab = page.getByRole("tablist", { name: "Coverage Test Levels" }).getByRole("tab", { name: level, exact: true });
  await expect(tab).toBeEnabled({ timeout: 20_000 });
  await tab.click();
}
