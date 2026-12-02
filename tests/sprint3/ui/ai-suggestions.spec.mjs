import { expect } from "@playwright/test";
import { test } from "../../helpers/ui.mjs";
import { withProject } from "../../helpers/project-fixtures.mjs";
import { ok, openTestWorkspace, samePath } from "./workspace.mjs";

test.describe.configure({ timeout: 240_000 });

const filePath = "src/cart.js";

test("TC_AIP_16 displays the apply control for one selected draft", async ({ page }) => {
  await withProject("aip16", {
    "package.json": '{"name":"qa-cart","version":"1.0.0","devDependencies":{"jest":"29.7.0"}}',
    [filePath]: "export const total = (price, quantity) => price * quantity;",
  }, async (fixture) => {
    const base = "/coverage/" + fixture.snapshot.id;
    const draft = {
      suggestionId: "cart-draft", status: "DRAFT", framework: "jest",
      sourceFile: filePath, testFile: "tests/cart.test.js",
      suggestedTestCode: 'test("multiplies price and quantity", () => expect(2 * 3).toBe(6));',
    };
    for (const [endpoint, data] of [
      ["summary", { hasRun: true, coverage: { statements: 0, branches: 0, functions: 0, lines: 0 } }],
      ["files", { files: [{ filePath, linesPct: 0 }] }],
      ["functions", { functions: [{ filePath, functionName: "total", hit: 0 }] }],
      ["test-suites", { testSuites: [] }],
    ]) {
      await page.route((url) => samePath(base + "/" + endpoint)(url) && url.searchParams.get("type") === "unit",
        (route) => route.fulfill(ok(data)));
    }
    await page.route(samePath(base + "/test-execution"), (route) => route.fulfill(ok({
      persistedSuggestions: { [filePath]: [draft] },
    })));
    await openTestWorkspace(page, fixture, "Unit Test");
    const matrix = page.locator('[data-guide="unit-matrix"]');
    const source = matrix.getByRole("checkbox", { name: "Select " + filePath, exact: true });
    await expect(source).toBeEnabled({ timeout: 20_000 });
    await source.check();
    await expect(matrix.getByRole("button", { name: "Apply Selected Drafts (1)", exact: true }))
      .toBeVisible({ timeout: 20_000 });
  });
});
