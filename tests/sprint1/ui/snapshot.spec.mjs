import { expect } from "@playwright/test";
import { createTestProject, createTestUser } from "../../helpers/fixtures.mjs";
import { ingestSnapshot, projectApi, saveSource } from "../../helpers/project.mjs";
import { dismissTours, test, uiLogin } from "../../helpers/ui.mjs";

test("TC_SNP_09 switching to Release 1 updates the dashboard URL", async ({ page }) => {
  const owner = await createTestUser("snp09");
  const project = await createTestProject(owner, "snp09");
  const base = await ingestSnapshot(owner, project.id, { "index.js": "export const version = 1;" });
  const path = `/projects/${project.id}`;
  const client = projectApi(owner);
  const renamed = await client.patch(`${path}/snapshot-vcs/checkpoints/${base.id}`).send({ label: "Release 1" });
  expect(renamed.status).toBe(200);
  await saveSource(owner, project.id, base.id, "export const version = 2;");
  const second = await client.post(`${path}/snapshots`).send({ label: "Release 2" });
  expect(second.status).toBe(201);
  const current = second.body.data.id;

  await dismissTours(page);
  await uiLogin(page, owner.email, owner.password);
  await page.waitForURL((url) => url.pathname === "/projects");
  await page.goto(`/main-editor?projectId=${project.id}&snapshotId=${current}&tab=overview`);
  const switcher = page.getByRole("combobox", { name: "Select Snapshot", exact: true });
  await expect(switcher).toHaveValue(current);
  await switcher.selectOption({ label: "Release 1" });

  await expect(page).toHaveURL((url) => url.searchParams.get("snapshotId") === base.id);
});
