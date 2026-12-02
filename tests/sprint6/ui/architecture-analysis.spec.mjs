import { expect } from "@playwright/test";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { analyzeProjectStructure } from "../../../server/src/services/projectStructureAnalyzer.service.js";
import { disconnectDb, getDb } from "../../helpers/db.mjs";
import { createTestProject, createTestUser } from "../../helpers/fixtures.mjs";
import { projectApi, uploadArchive } from "../../helpers/project.mjs";
import { cleanupProject } from "../../helpers/project-fixtures.mjs";
import { zipFiles } from "../../helpers/archive.mjs";
import { dismissTours, test, uiLogin } from "../../helpers/ui.mjs";

test.describe.configure({ timeout: 300_000 });
test.use({ viewport: { width: 1440, height: 900 } });

const uiWait = { timeout: 20_000 };
const jobWait = { timeout: 180_000 };
const serviceFile = "server/services/order.service.js";
const controllerFile = "server/controllers/order.controller.js";
const orderFiles = {
  [controllerFile]: "import { createOrder } from '../services/order.service.js'; export function order() { return createOrder(); }",
  [serviceFile]: "export function createOrder() { return 1; }",
};
const boundaries = [
  [4, "1-4 Low"], [5, "5-10 Mod"], [10, "5-10 Mod"],
  [11, "11-20 High"], [20, "11-20 High"], [21, "20+ Crit"],
];
const complexitySource = boundaries.map(([value]) => {
  const decisions = Array.from({ length: value - 1 }, (_, index) =>
    `  if (x === ${index + 1}) x++;`);
  return [`function cc${value}(x) {`, ...decisions, "  return x;", "}"].join("\n");
}).join("\n");
const freshFiles = {
  "src/app.js": "export function answer() { return 42; }",
  "src/answer.js": "function answer() { return 42; }",
};

let owner, project, client, order, modules, hover, summary, oldSnapshot, newSnapshot, fresh, logic;

async function waitForJob(jobId, wait = jobWait) {
  await expect.poll(async () => {
    const response = await client.get(`/job/${jobId}`).query({ summary: "true" });
    return response.body.job?.status;
  }, wait).toBe("SUCCESS");
}

async function ingest(files, filename, wait = jobWait) {
  const payload = {
    "package.json": '{"name":"qa-architecture-ui","version":"1.0.0","type":"module"}',
    ...files,
  };
  const response = await uploadArchive(owner, project.id, zipFiles(payload), filename);
  expect(response.status).toBe(201);
  await waitForJob(response.body.job.id, wait);
  return response.body.snapshot;
}

async function prepareSnapshotCfg(db, snapshot) {
  const { id, rootDir } = await db.projectSnapshot.findUniqueOrThrow({
    where: { id: snapshot.id },
    select: { id: true, rootDir: true },
  });
  expect(rootDir).toBeTruthy();
  expect((await stat(rootDir)).isDirectory()).toBe(true);
  const { buildCfgForSnapshot } = await import("../../../server/src/services/buildCfg.service.js");
  await buildCfgForSnapshot(id);

  const response = await client.get(`/projects/${project.id}/cfg`).query({ snapshotId: id });
  expect(response.status).toBe(200);
  expect(Array.isArray(response.body.data)).toBe(true);
  expect(response.body.data.length).toBeGreaterThan(0);
}

async function storeGraph(db, snapshot, files) {
  const root = await mkdtemp(join(tmpdir(), "qa-auto-s6-graph-"));
  try {
    for (const [path, source] of Object.entries(files)) {
      const target = join(root, path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, source);
    }
    const analysis = analyzeProjectStructure(root, { snapshotId: snapshot.id });
    await db.projectStructureAnalysis.create({ data: {
      snapshotId: snapshot.id,
      schemaVersion: analysis.schemaVersion,
      resultJson: JSON.stringify(analysis),
    } });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function graphSnapshot(db, name, files, commitSha) {
  const snapshot = await db.projectSnapshot.create({ data: {
    projectId: project.id, source: "ZIP", storagePath: `qa-auto/${project.id}/${name}`, commitSha,
  } });
  await storeGraph(db, snapshot, files);
  return snapshot;
}

test.beforeAll(async () => {
  test.setTimeout(480_000);
  owner = await createTestUser("s6-architecture-ui");
  project = await createTestProject(owner, "s6-architecture-ui");
  client = projectApi(owner);
  const db = await getDb();
  [order, modules, hover, summary, oldSnapshot, newSnapshot] = await Promise.all([
    graphSnapshot(db, "orders", orderFiles),
    graphSnapshot(db, "modules", {
      "src/modules/auth/login.js": "export function login() {}",
      "src/modules/billing/invoice.js": "export function invoice() {}",
    }),
    graphSnapshot(db, "hover", {
      "src/a.js": "import './b.js';",
      "src/b.js": "export const b = 1;",
      "src/c.js": "import './a.js';",
      "src/d.js": "export const d = 1;",
    }),
    graphSnapshot(db, "summary", {
      [controllerFile]: "export function order() {}",
      [serviceFile]: "export function total() { return 42; }",
    }),
    graphSnapshot(db, "old-commit", { "src/old.js": "export const previous = 1;" }, "a1b2c3d"),
    graphSnapshot(db, "new-commit", { "src/new.js": "export const current = 2;" }, "b2c3d4e"),
  ]);
  logic = await ingest({
    "src/app.js": freshFiles["src/app.js"],
    "src/answer.js": "export function answer(x) { if (x) return 1; return 0; }",
    "src/pick.js": "function pick(x) {\n  if (x) return 1;\n  return 0;\n}",
    "src/complexity.js": complexitySource,
  }, "logic.zip");
  fresh = await ingest(freshFiles, "fresh.zip", { timeout: 240_000 });
  await Promise.all([
    storeGraph(db, logic, { "src/app.js": freshFiles["src/app.js"], "src/answer.js": "export function answer(x) { if (x) return 1; return 0; }", "src/pick.js": "function pick(x) {\n  if (x) return 1;\n  return 0;\n}", "src/complexity.js": complexitySource }),
    prepareSnapshotCfg(db, logic),
    prepareSnapshotCfg(db, fresh),
  ]);
  // ARC_02 starts with an unanalyzed snapshot.
  await db.projectStructureAnalysis.deleteMany({ where: { snapshotId: fresh.id } });
});

test.afterAll(async () => {
  try {
    if (project) await cleanupProject(owner, project.id);
  } finally {
    await disconnectDb();
  }
});

test.beforeEach(async ({ page }) => {
  await dismissTours(page);
  await uiLogin(page, owner.email, owner.password);
  await expect(page).toHaveURL(/\/projects(?:\?|$)/, uiWait);
  await page.route(/\/api\/projects\/[^/]+\/architecture\/ai-summary\/?(?:\?|$)/, async (route) => {
    const { filePath } = route.request().postDataJSON();
    await route.fulfill({ json: {
      success: true,
      data: {
        fileSummary: filePath === serviceFile ? "The order service returns the total." : "Handles project requests.",
        functionSummaries: {},
      },
    } });
  });
});

async function click(locator) {
  await expect(locator).toBeEnabled(uiWait);
  await locator.click();
}

function editorUrl(tab, snapshot) {
  const snapshotQuery = snapshot ? `&snapshotId=${snapshot.id}` : "";
  return `/main-editor?projectId=${project.id}${snapshotQuery}&tab=${tab}`;
}

function architecturePanel(page) {
  return page.locator('[data-guide="workspace-main"] section').filter({
    has: page.getByTitle("Select Git commit snapshot", { exact: true }),
  });
}

async function selectSnapshot(panel, option) {
  const select = panel.getByTitle("Select Git commit snapshot", { exact: true });
  await expect(select).toBeEnabled(uiWait);
  await select.selectOption(option, uiWait);
}

async function openArchitecture(page, snapshot) {
  await page.goto(editorUrl("architecture", snapshot));
  const panel = architecturePanel(page);
  await selectSnapshot(panel, { value: snapshot.id });
  return panel;
}

function fileNames(panel) {
  return panel.locator('div[style*="position: absolute"][style*="opacity:"] > div[title]');
}

function filename(panel, path) {
  return fileNames(panel).and(panel.getByTitle(path, { exact: true }));
}

function inspector(panel) {
  return panel.getByTitle("Drag to resize Inspector drawer", { exact: true }).locator("..");
}

async function repeatClick(control, count) {
  await expect(control).toBeEnabled(uiWait);
  for (let i = 0; i < count; i++) await control.click();
}

async function dragTo(page, handle, x, steps = 8) {
  await handle.hover(uiWait);
  const box = await handle.boundingBox();
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(x, y, { steps });
  await page.mouse.up();
}

async function openLogic(page, snapshot, filename) {
  await page.goto(editorUrl("logic-analysis", snapshot));
  const panel = page.locator('[data-guide="cfg-calculator"]');
  const files = panel.getByRole("combobox");
  await expect(files.locator(`option[value="${filename}"]`)).toBeAttached(uiWait);
  await expect(files).toBeEnabled(uiWait);
  await files.selectOption(filename, uiWait);
  await expect(panel.getByText("Functions in file", { exact: true })).toBeVisible(uiWait);
  return panel;
}

function functionNode(panel, name) {
  return panel.locator('[data-no-pan="true"]').getByText(`${name}()`, { exact: true });
}

async function openFunction(panel, name) {
  await click(functionNode(panel, name));
  await expect(panel.getByText("Control flow graph", { exact: true })).toBeVisible(uiWait);
}

test("TC_ARC_01 opens the Architecture network graph", async ({ page }) => {
  await page.goto(editorUrl("explorer", logic));
  await click(page.locator('[data-guide="activity-bar"]').getByRole("button", { name: "Architecture", exact: true }));
  const panel = architecturePanel(page);
  await selectSnapshot(panel, { value: logic.id });
  const breadcrumb = panel.locator("header").getByText("Network Graph", { exact: true }).locator("..");
  await expect(breadcrumb).toHaveText(/^Architecture\s*\/\s*Network Graph$/, uiWait);
});

test("TC_ARC_02 updates the status chip after the first analysis", async ({ page }) => {
  const panel = await openArchitecture(page, fresh);
  const runAnalysis = page.locator("header").getByRole("button", { name: "Run Analysis", exact: true });
  await expect(runAnalysis).toBeEnabled({ timeout: 60_000 });
  await runAnalysis.click();
  await expect.poll(() =>
    panel.getByTitle("Status: Completed", { exact: true }).textContent({ timeout: 1000 }).catch(() => ""),
  jobWait).toBe("Completed");
});

test("TC_ARC_04 updates the overview summary when Controller is hidden", async ({ page }) => {
  const panel = await openArchitecture(page, order);
  await click(panel.getByTitle("Toggle role Controller", { exact: true }));
  const summaryLine = panel.getByText("dependencies", { exact: true }).locator("..");
  await expect(summaryLine).toHaveText("1 files · 0 dependencies · 2 functions", { ...uiWait, useInnerText: true });
});

test("TC_ARC_05 keeps the last active role visible", async ({ page }) => {
  const panel = await openArchitecture(page, order);
  await click(panel.getByTitle("Toggle role Controller", { exact: true }));
  await click(panel.getByTitle("Toggle role Service", { exact: true }));
  await expect(filename(panel, serviceFile)).toBeVisible(uiWait);
});

test("TC_ARC_06 shows only the selected domain's file cards", async ({ page }) => {
  const panel = await openArchitecture(page, modules);
  await click(panel.getByRole("button", { name: "Module View", exact: true }));
  await click(panel.getByRole("button", { name: /^Auth\s*1$/ }));
  await expect(fileNames(panel)).toHaveText(["login.js"], uiWait);
});

test("TC_ARC_07 exposes the project-relative path on hover", async ({ page }) => {
  const panel = await openArchitecture(page, order);
  const name = fileNames(panel).filter({ hasText: /^order\.service\.js$/ });
  await name.hover(uiWait);
  await expect(name).toHaveAttribute("title", serviceFile, uiWait);
});

test("TC_ARC_08 dims an unrelated card only during hover", async ({ page }) => {
  const panel = await openArchitecture(page, hover);
  await click(panel.getByTitle("Collapse Inspector", { exact: true }));
  const unrelated = filename(panel, "src/d.js").locator("..");
  await expect(unrelated).toHaveCSS("opacity", "1", uiWait);
  await filename(panel, "src/a.js").hover(uiWait);
  await expect(unrelated).toHaveCSS("opacity", "0.35", uiWait);
  await panel.locator("header").getByText("Network Graph", { exact: true }).hover(uiWait);
  await expect(unrelated).toHaveCSS("opacity", "1", uiWait);
});

test("TC_ARC_09 clamps the Architecture zoom controls", async ({ page }) => {
  const panel = await openArchitecture(page, order);
  const reset = panel.getByTitle("Reset View (100%)", { exact: true });
  for (const [control, percentage] of [["Zoom In (+)", "250%"], ["Zoom Out (-)", "25%"]]) {
    await click(reset);
    await repeatClick(panel.getByTitle(control, { exact: true }), 20);
    await expect(reset).toHaveText(percentage, uiWait);
  }
});

test("TC_ARC_10 clamps the Inspector drawer width", async ({ page }) => {
  const panel = await openArchitecture(page, order);
  const handle = panel.getByTitle("Drag to resize Inspector drawer", { exact: true });
  await dragTo(page, handle, 1);
  await expect(inspector(panel)).toHaveCSS("width", "700px", uiWait);
  await dragTo(page, handle, 1439);
  await expect(inspector(panel)).toHaveCSS("width", "280px", uiWait);
});

test("TC_ARC_11 marks the exported createOrder function", async ({ page }) => {
  const panel = await openArchitecture(page, order);
  await click(filename(panel, serviceFile));
  const functions = inspector(panel).getByRole("heading", { name: "Functions & Methods (1)", exact: true }).locator("..");
  const row = functions.getByText("createOrder", { exact: true }).locator("../..");
  const badge = row.locator("span.uppercase");
  await expect(badge).toBeVisible(uiWait);
  await expect(badge).toHaveText("EXP", { ...uiWait, useInnerText: true });
});

test("TC_ARC_12 opens an outgoing dependency in the inspector", async ({ page }) => {
  const panel = await openArchitecture(page, order);
  await click(filename(panel, controllerFile));
  const outgoing = inspector(panel).getByRole("heading", { name: "Outgoing Dependencies (1)", exact: true }).locator("..");
  await click(outgoing.getByTitle(`Jump to ${serviceFile}`, { exact: true }));
  const header = inspector(panel).getByRole("heading", { name: "order.service.js", exact: true }).locator("..");
  await expect(header.getByText(serviceFile, { exact: true })).toBeVisible(uiWait);
});

test("TC_ARC_13 displays the selected file's AI Architecture Summary", async ({ page }) => {
  const panel = await openArchitecture(page, summary);
  await click(filename(panel, serviceFile));
  const card = inspector(panel).getByText("AI Architecture Summary", { exact: true }).locator("../../..");
  await expect(card.getByText("The order service returns the total.", { exact: true })).toBeVisible(uiWait);
});

test("TC_ARC_14 swaps the visible cards when a commit is selected", async ({ page }) => {
  const panel = await openArchitecture(page, oldSnapshot);
  await expect(fileNames(panel)).toHaveText(["old.js"], uiWait);
  await selectSnapshot(panel, { label: "b2c3d4e" });
  await expect(fileNames(panel)).toHaveText(["new.js"], uiWait);
});

test("TC_CFGR_01 closes the direct Logic Analysis link back to Explorer", async ({ page }) => {
  const panel = await openLogic(page, undefined, "src/answer.js");
  await click(panel.getByTitle("Close", { exact: true }));
  await expect(page).toHaveURL(new URL(editorUrl("explorer"), page.url()).href, uiWait);
});

test("TC_CFGR_02 opens answer's control flow graph from the file graph", async ({ page }) => {
  const panel = await openLogic(page, logic, "src/answer.js");
  await click(functionNode(panel, "answer"));
  await expect(panel.getByText("Control flow graph", { exact: true })).toBeVisible(uiWait);
});

test("TC_CFGR_04 highlights source line 2 when its decision node is clicked", async ({ page }) => {
  const panel = await openLogic(page, logic, "src/pick.js");
  await openFunction(panel, "pick");
  const node = panel.locator('[data-no-pan="true"].rounded-lg').filter({
    has: page.getByText("L2", { exact: true }),
  });
  await click(node);
  await expect(panel.locator("#cfg-source-line-2")).toHaveClass(/\bborder-l-\[var\(--ps-cobalt\)\]/, uiWait);
});

test("TC_CFGR_05 highlights the correct tier at each complexity boundary", async ({ page }) => {
  const panel = await openLogic(page, logic, "src/complexity.js");
  const labels = panel.locator("span.font-medium").and(panel.getByText(/^(1-4 Low|5-10 Mod|11-20 High|20\+ Crit)$/));
  for (const [value, label] of boundaries) {
    await openFunction(panel, `cc${value}`);
    await expect(labels).toHaveText([label], uiWait);
    await click(panel.getByRole("button", { name: "Back", exact: true }));
  }
});

test("TC_CFGR_06 zooms by 15 points and clamps at both limits", async ({ page }) => {
  const panel = await openLogic(page, logic, "src/answer.js");
  await openFunction(panel, "answer");
  const zoomIn = panel.getByTitle("Zoom In", { exact: true });
  const zoomOut = panel.getByTitle("Zoom Out", { exact: true });
  const readout = zoomOut.locator("..").getByText(/^\d+%$/);
  await expect(readout).toHaveText("100%", uiWait);
  await click(zoomIn);
  await expect(readout).toHaveText("115%", uiWait);
  await repeatClick(zoomIn, 20);
  await expect(readout).toHaveText("300%", uiWait);
  await repeatClick(zoomOut, 20);
  await expect(readout).toHaveText("20%", uiWait);
});

test("TC_CFGR_07 clamps the desktop Source code pane width", async ({ page }) => {
  const panel = await openLogic(page, logic, "src/answer.js");
  await openFunction(panel, "answer");
  const source = panel.getByText("Source code", { exact: true }).locator("../../..");
  const divider = source.locator(':scope > div[style*="cursor: col-resize"]');
  await dragTo(page, divider, 100);
  await expect(source).toHaveCSS("width", "200px", uiWait);
  await dragTo(page, divider, 1000, 1);
  await expect(source).toHaveCSS("width", "800px", uiWait);
});

test("TC_ARC_27 renders one visible Virtual Exit node", async ({ page }) => {
  const panel = await openLogic(page, fresh, "src/answer.js");
  await openFunction(panel, "answer");
  const exit = panel.locator('[data-no-pan="true"]').getByText("Virtual Exit", { exact: true });
  await expect(exit).toHaveCount(1, uiWait);
  await expect(exit).toBeVisible(uiWait);
});
