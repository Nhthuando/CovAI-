import { expect } from "@playwright/test";
import { test } from "../../helpers/ui.mjs";
import { disconnectDb, getDb } from "../../helpers/db.mjs";
import { openTestWorkspace } from "../../sprint3/ui/workspace.mjs";
import { projectFixture } from "../fixtures.mjs";
import { seedRun } from "../regression-fixtures.mjs";
import { click, timeout } from "./ui-fixtures.mjs";

test.describe.configure({ timeout: 300_000 });

const fixture = projectFixture("s4-regression-ui");

test.beforeAll(() => fixture.start({ files: {
  "package.json": '{"name":"s4-regression-ui","version":"1.0.0"}',
  "index.js": "module.exports = 1;",
} }));

test.afterAll(async () => {
  try {
    await fixture.dispose();
  } finally {
    await disconnectDb();
  }
});

async function openHistory(page) {
  await openTestWorkspace(page, fixture, "Integration Test");
  const history = page.locator("div.fixed").filter({
    has: page.getByRole("heading", { name: "Version History & Diff", exact: true }),
  });
  const trigger = page.locator('[data-guide="int-history"]');
  await expect(trigger).toBeEnabled(timeout);
  await expect(async () => {
    if (!(await history.isVisible())) await trigger.click(timeout);
    await expect(history).toBeVisible({ timeout: 1_000 });
  }).toPass(timeout);
  return history;
}

test("TC_RGC_15 Run A only offers Latest Run and the completed run", async ({ page }) => {
  const ids = ["pass001-full", "live001-full"];
  try {
    await seedRun(fixture.snapshot, { id: ids[0], day: 1, status: "PASSED" });
    await seedRun(fixture.snapshot, { id: ids[1], day: 2, status: "RUNNING", totalTests: 0 });
    const history = await openHistory(page);
    await click(history.getByRole("button", { name: "Before / After Comparison", exact: true }));
    const picker = history.locator("#select-baseline-run");
    await click(picker);
    await expect(picker.locator("option")).toHaveText(["Latest Run", "pass001 (PASSED)"], timeout);
  } finally {
    const db = await getDb();
    await db.testRun.deleteMany({ where: { snapshotId: fixture.snapshot.id, id: { in: ids } } });
  }
});

test("TC_RGC_16 artifact inspector shows the Read-Only Guarantee for a saved run", async ({ page }) => {
  const run = await seedRun(fixture.snapshot, { day: 1, status: "PASSED" });
  const history = await openHistory(page);
  const row = history.getByTitle("Full ID: " + run.id, { exact: true }).locator("../..");
  await click(row.getByRole("button", { name: "Inspect Version", exact: true }));
  const inspector = history.getByRole("heading", { name: "Artifact Inspector", exact: true }).locator("..");
  await expect(inspector.getByText("Read-Only Guarantee", { exact: true })).toBeVisible(timeout);
});
