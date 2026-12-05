import { expect } from "@playwright/test";
import { disconnectDb, getDb } from "../../helpers/db.mjs";
import { dismissTours, test, uiLogin } from "../../helpers/ui.mjs";
import { withProject } from "../project-fixtures.mjs";

test.afterAll(disconnectDb);

const checkoutPath = "checkout.js";
const checkoutFiles = { [checkoutPath]: "function checkout() { return true; }" };

async function openCfg(page, user, project, snapshot) {
  await dismissTours(page);
  await uiLogin(page, user.email, user.password);
  await expect(page).toHaveURL(/\/projects(?:\?|$)/);
  await page.goto(`/main-editor?projectId=${project.id}&snapshotId=${snapshot.id}&tab=logic-analysis`);
  const cfg = page.locator('[data-guide="cfg-calculator"]');
  await expect(cfg).toBeVisible();
  return cfg;
}

async function seedCfg(snapshot, filePath, functionName, { startLine = 1, endLine = 1, conditionLine, value } = {}) {
  const nodes = [{ id: "start", type: "start", line: startLine }];
  const edges = [];
  if (conditionLine) {
    nodes.push({ id: "if_1", type: "condition", line: conditionLine });
    nodes.push({ id: "return_2", type: "return", line: conditionLine });
    nodes.push({ id: "return_3", type: "return", line: conditionLine + 1 });
    edges.push(
      { from: "start", to: "if_1", label: null },
      { from: "if_1", to: "return_2", label: "true" },
      { from: "if_1", to: "return_3", label: "false" },
    );
  } else {
    nodes.push({ id: "return_1", type: "return", line: endLine });
    edges.push({ from: "start", to: "return_1", label: null });
  }
  const db = await getDb();
  const cfg = await db.cfg.create({ data: {
    snapshotId: snapshot.id, filePath, functionName, startLine, endLine,
    graphJson: JSON.stringify({ nodes, edges }),
  } });
  if (value !== undefined) {
    await db.cyclomatic.create({ data: {
      snapshotId: snapshot.id, filePath, functionName, cfgId: cfg.id, value,
    } });
  }
}

async function chooseFunction(cfg, name) {
  await expect(cfg.getByText("Functions in file", { exact: true })).toBeVisible();
  await cfg.locator('[data-no-pan="true"]').getByText(`${name}()`, { exact: true }).click();
}

test("TC_CFG_17 sends a build request for the open snapshot", async ({ page }) => {
  test.setTimeout(240_000);
  await withProject("cfg17", checkoutFiles, async ({ user, project, snapshot }) => {
    const cfg = await openCfg(page, user, project, snapshot);
    await expect(cfg.getByText("No CFG data available", { exact: true })).toBeVisible();
    const path = `/api/projects/${project.id}/cfg/build`;
    const [request] = await Promise.all([
      page.waitForRequest((request) => request.method() === "POST" && new URL(request.url()).pathname === path),
      cfg.getByRole("button", { name: "Build CFG & CC", exact: true }).click(),
    ]);
    expect(request.postDataJSON()).toEqual({ snapshotId: snapshot.id });
  });
});

test("TC_CFG_18 shows the control flow graph for the selected function", async ({ page }) => {
  await withProject("cfg18", checkoutFiles, async ({ user, project, snapshot }) => {
    await seedCfg(snapshot, checkoutPath, "checkout");
    const cfg = await openCfg(page, user, project, snapshot);
    await cfg.getByRole("combobox").selectOption(checkoutPath);
    await chooseFunction(cfg, "checkout");
    await expect(cfg.getByText("Control flow graph", { exact: true })).toBeVisible();
  });
});

test("TC_CFG_19 explains a condition node in the inspector", async ({ page }) => {
  const source = "\n".repeat(11) + "function checkout(ready) {\n  if (ready) return true;\n  return false;\n}";
  await withProject("cfg19", { [checkoutPath]: source }, async ({ user, project, snapshot }) => {
    await seedCfg(snapshot, checkoutPath, "checkout", { startLine: 12, endLine: 15, conditionLine: 13 });
    const cfg = await openCfg(page, user, project, snapshot);
    await chooseFunction(cfg, "checkout");
    await cfg.locator('[data-no-pan="true"]').getByText("condition", { exact: true }).click();
    await expect(cfg.getByText(
      "Branching node: Evaluates predicate condition and creates 2 alternative execution branches (+1 McCabe Complexity).",
      { exact: true },
    )).toBeVisible();
  });
});

test("TC_CFG_20 shows risk badges at the complexity boundaries", async ({ page }) => {
  const cases = [
    [4, "Low Complexity (Low Risk)"],
    [5, "Moderate Complexity (Moderate Risk)"],
    [10, "Moderate Complexity (Moderate Risk)"],
    [11, "High Complexity (High Risk)"],
    [20, "High Complexity (High Risk)"],
    [21, "Critical Complexity (Very High Risk)"],
  ];
  const filePath = "complexity.js";
  const source = cases.map(([value]) => `function cc${value}() { return ${value}; }`).join("\n");
  await page.setViewportSize({ width: 1440, height: 1000 });
  await withProject("cfg20", { [filePath]: source }, async ({ user, project, snapshot }) => {
    for (const [index, [value]] of cases.entries()) {
      await seedCfg(snapshot, filePath, `cc${value}`, { startLine: index + 1, endLine: index + 1, value });
    }
    const cfg = await openCfg(page, user, project, snapshot);
    for (const [index, [value, badge]] of cases.entries()) {
      if (index > 0) await cfg.getByRole("button", { name: "Back", exact: true }).click();
      await chooseFunction(cfg, `cc${value}`);
      await expect(cfg.getByText(badge, { exact: true })).toBeVisible();
    }
    await expect(cfg.getByText("20+ Crit", { exact: true })).toBeVisible();
  });
});

test("TC_CFG_21 clamps graph zoom to 20 percent and 300 percent", async ({ page }) => {
  await withProject("cfg21", checkoutFiles, async ({ user, project, snapshot }) => {
    await seedCfg(snapshot, checkoutPath, "checkout");
    const cfg = await openCfg(page, user, project, snapshot);
    await chooseFunction(cfg, "checkout");
    const zoomOut = cfg.getByTitle("Zoom Out", { exact: true });
    const zoomIn = cfg.getByTitle("Zoom In", { exact: true });
    const zoom = zoomOut.locator("..").locator("span").filter({ hasText: /^\d+%$/ });
    await expect(zoom).toHaveText("100%");
    for (let click = 0; click < 10; click++) await zoomOut.click();
    await expect(zoom).toHaveText("20%");
    await cfg.getByRole("button", { name: "Reset", exact: true }).click();
    for (let click = 0; click < 20; click++) await zoomIn.click();
    await expect(zoom).toHaveText("300%");
  });
});

test("TC_CFG_22 opens checkout.js at line four in Explorer", async ({ page }) => {
  const source = "\n\n\nfunction checkout() {\n" + "\n".repeat(14) + "  return true;\n}";
  await withProject("cfg22", { [checkoutPath]: source }, async ({ user, project, snapshot }) => {
    await seedCfg(snapshot, checkoutPath, "checkout", { startLine: 4, endLine: 20 });
    const cfg = await openCfg(page, user, project, snapshot);
    await chooseFunction(cfg, "checkout");
    await cfg.getByRole("button", { name: "Open in Editor", exact: true }).click();
    await expect(page).toHaveURL((url) => url.searchParams.get("tab") === "explorer");
    const editor = page.locator(".monaco-editor.focused");
    await expect(editor.locator(".view-lines")).toContainText("checkout");
    await expect(editor.locator(".line-numbers.active-line-number")).toHaveText("4");
  });
});
