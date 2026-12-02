import { expect } from "@playwright/test";
import { test } from "../../helpers/ui.mjs";
import { baseline, chatWorkspace, click, fileFor, generateChanges, reviewHeading, timeout, totals } from "./ai-analysis-fixtures.mjs";

test.describe.configure({ timeout: 240_000 });
const total = fileFor("total");
const tax = fileFor("tax");
const apply = (panel, path) => panel.getByTitle("Apply testcases to " + path, { exact: true });

test("TC_SK_01 reports generation while the request is pending", async ({ page }) => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  try {
    await chatWorkspace(page, "sk01", { names: ["total"], pending }, async ({ panel }) => {
      try {
        await click(panel.getByRole("button", { name: /Generate tests for uncovered files/ }));
        await expect(panel.getByText("Analyzing project coverage and generating test cases...", { exact: true })).toBeVisible(timeout);
      } finally {
        release();
      }
    });
  } finally {
    release();
  }
});

test("TC_SK_02 restores the baseline of an existing test file", async ({ page }) => {
  await chatWorkspace(page, "sk02", { names: ["total"], existing: true }, async ({ panel, client, project, snapshot }) => {
    const filePath = "/projects/" + project.id + "/file-content";
    const original = await client.get(filePath).query({ path: total, snapshotId: snapshot.id });
    expect(original.body.data.content).toBe(baseline);
    await generateChanges(panel, ["total"]);
    await click(apply(panel, total));
    await click(panel.getByTitle("Undo this file", { exact: true }));
    await expect(apply(panel, total)).toBeVisible(timeout);
    await page.goto("/main-editor?projectId=" + project.id + "&snapshotId=" + snapshot.id + "&tab=explorer");
    const explorer = page.locator('[data-guide="sidebar-explorer"]');
    await expect(explorer).toBeVisible(timeout);
    await click(explorer.getByText("total.test.js", { exact: true }));
    const reopened = await client.get(filePath).query({ path: total, snapshotId: snapshot.id });
    expect(reopened.body.data.content).toBe(original.body.data.content);
  });
});

test("TC_RC_01 shows three changed files in the proposal header", async ({ page }) => {
  await chatWorkspace(page, "rc01", { names: totals }, async ({ panel }) => {
    await generateChanges(panel, totals);
    await expect(panel.getByText("3 files changed", { exact: true })).toBeVisible(timeout);
  });
});

test("TC_RC_02 shows the Applied badge on the written file", async ({ page }) => {
  await chatWorkspace(page, "rc02", { names: ["total"] }, async ({ panel }) => {
    await generateChanges(panel, ["total"]);
    await click(apply(panel, total));
    const row = panel.getByTitle("Click to review diff of " + total, { exact: true }).locator("..");
    await expect(row.getByText("Applied", { exact: true })).toBeVisible(timeout);
  });
});

test("TC_RC_03 shows All Applied after writing both drafts", async ({ page }) => {
  await chatWorkspace(page, "rc03", { names: ["total", "tax"] }, async ({ panel }) => {
    await generateChanges(panel, ["total", "tax"]);
    await click(panel.getByTitle("Apply all suggested test files", { exact: true }));
    await expect(panel.getByText("All Applied", { exact: true })).toBeVisible({ timeout: 90_000 });
  });
});

test("TC_HD_01 opens the candidate unit-test review dialog", async ({ page }) => {
  await chatWorkspace(page, "hd01", { names: ["total", "tax"] }, async ({ panel }) => {
    await generateChanges(panel, ["total", "tax"]);
    await click(panel.getByTitle("Open Review & Diff for comprehensive comparison", { exact: true }));
    await reviewHeading(page);
  });
});

test("TC_HD_02 opens the chosen candidate path in the review header", async ({ page }) => {
  await chatWorkspace(page, "hd02", { names: ["total", "tax"] }, async ({ panel }) => {
    await generateChanges(panel, ["total", "tax"]);
    await click(panel.getByTitle("Click to review diff of " + tax, { exact: true }));
    const heading = await reviewHeading(page);
    await expect(heading.locator("../..").getByText(tax, { exact: true })).toBeVisible(timeout);
  });
});

test("TC_HD_03 offers Apply Selected for one remaining test case", async ({ page }) => {
  await chatWorkspace(page, "hd03", { names: ["total"] }, async ({ panel }) => {
    await generateChanges(panel, ["total"]);
    await click(panel.getByTitle("Click to review diff of " + total, { exact: true }));
    await reviewHeading(page);
    const cases = page.getByTitle("Select all or specific test cases to run or apply", { exact: true });
    await expect(cases).toBeEnabled(timeout);
    const withoutTax = page.getByText("total without tax", { exact: true });
    if (!(await withoutTax.isVisible())) await click(cases);
    await expect(page.getByText("total with tax", { exact: true })).toBeVisible(timeout);
    await withoutTax.click();
    await expect(page.getByRole("button", { name: "Apply Selected (1)", exact: true })).toBeVisible(timeout);
  });
});
