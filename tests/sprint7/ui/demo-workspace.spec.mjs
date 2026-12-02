import { expect } from "@playwright/test";
import { zipFiles } from "../../helpers/archive.mjs";
import { createTestProject, createTestUser } from "../../helpers/fixtures.mjs";
import { projectApi, uploadArchive } from "../../helpers/project.mjs";
import { cleanupProject } from "../../helpers/project-fixtures.mjs";
import { dismissTours, test, uiLogin } from "../../helpers/ui.mjs";

const timeout = { timeout: 20_000 };
const path = "src/todo.js";
let user;
let todo;
let notes;
let snapshot;

test.describe.configure({ timeout: 300_000 });

test.beforeAll(async () => {
  user = await createTestUser("s7-demo-workspace");
  todo = await createTestProject(user, "s7-demo-todo", "demo-todo-app");
  snapshot = await ingest(todo, {
    "package.json": '{"name":"demo-todo-app","version":"1.0.0","scripts":{"test":"jest"},"devDependencies":{"jest":"^29.7.0"}}',
    [path]: "function completeTodo(done) { if (done) { return 'already done'; } else { return 'completed'; } }\nmodule.exports = { completeTodo };",
  });
});

async function ingest(project, files) {
  const response = await uploadArchive(user, project.id, zipFiles(files), project.name + ".zip");
  expect(response.status).toBe(201);
  await completed(response.body.job.id);
  return response.body.snapshot;
}

async function completed(jobId) {
  const client = projectApi(user);
  await expect.poll(async () => {
    const job = await client.get(`/job/${jobId}`).query({ summary: 1 });
    return job.body.job?.status;
  }, { timeout: 180_000 }).toBe("SUCCESS");
}

async function analyze(project, snapshot) {
  const response = await projectApi(user).post(`/pipeline/${project.id}/run-analysis`)
    .send({ snapshotId: snapshot.id });
  expect(response.status).toBe(202);
  await completed(response.body.jobId);
}

test.afterAll(async () => {
  if (todo) await cleanupProject(user, todo.id);
  if (notes) await cleanupProject(user, notes.id);
});

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await dismissTours(page);
  await uiLogin(page, user.email, user.password);
  await expect(page).toHaveURL(/\/projects$/, timeout);
});

async function click(locator) {
  await expect(locator).toBeEnabled(timeout);
  await locator.click();
}

function button(scope, name) {
  return scope.getByRole("button", { name, exact: true });
}

function activity(page, id) {
  return page.locator(`#activity-${id}`);
}

function level(page, name) {
  return page.locator('[data-guide="top-test-levels"]').getByRole("tab", { name, exact: true });
}

function editor(page) {
  const query = new URLSearchParams({ projectId: todo.id, snapshotId: snapshot.id, tab: "overview" });
  return page.goto(`/main-editor?${query}`);
}

function directory(page) {
  return page.locator('[data-guide="portfolio-directory"]');
}

function saved(page, path, data, matches = () => true) {
  const fullPath = `/api${path}`;
  return page.route((url) => url.pathname.replace(/\/$/, "") === fullPath && matches(url),
    (route) => route.request().method() === "GET" ? route.fulfill({ json: { success: true, data } }) : route.fallback());
}

async function openUnit(page) {
  const results = `/coverage/${snapshot.id}`;
  const unit = (url) => url.searchParams.get("type") === "unit";
  await saved(page, `${results}/summary`, {
    hasRun: true, coverage: { statements: 100, branches: 75, functions: 100, lines: 100 },
  }, unit);
  await saved(page, `${results}/files`, { files: [] }, unit);
  await saved(page, `${results}/functions`, { functions: [] }, unit);
  await saved(page, `${results}/test-suites`, { testSuites: [] }, unit);
  await editor(page);
  await click(level(page, "Unit Test"));
}

async function verifyDownload(page, trigger, extension) {
  const received = [];
  const record = (download) => received.push(download.suggestedFilename());
  page.on("download", record);
  try {
    const [download] = await Promise.all([page.waitForEvent("download", timeout), click(trigger)]);
    expect(await download.failure()).toBeNull();
    expect(received).toEqual([expect.stringMatching(new RegExp(`\\.${extension}$`, "i"))]);
  } finally {
    page.off("download", record);
  }
}

test("TC_DEMO_06 opens the project card at its Overview", async ({ page }) => {
  const projects = directory(page);
  await click(button(projects, "Grid View"));
  await click(button(projects, todo.name));
  await expect(page).toHaveURL((url) => url.pathname === "/main-editor"
    && url.searchParams.get("projectId") === todo.id && url.searchParams.get("tab") === "overview", timeout);
});

test("TC_DEMO_07 shows saved Unit code coverage", async ({ page }) => {
  await openUnit(page);
  const workspace = page.locator('[data-guide="workspace-main"]');
  await expect(workspace.getByText("Unit code coverage", { exact: true })).toBeVisible(timeout);
});

test("TC_DEMO_08 downloads unit reports in HTML, Markdown and JSON", async ({ page }) => {
  await openUnit(page);
  const dialog = page.getByRole("dialog", { name: "Export Unit Test Report", exact: true });
  for (const [format, extension] of [["Standalone HTML", "html"], ["GitHub Markdown", "md"], ["Normalized JSON", "json"]]) {
    if (!(await dialog.isVisible())) await click(page.locator('[data-guide="unit-export"]'));
    await click(dialog.getByRole("button", { name: new RegExp(`^${format}\\b`) }));
    await verifyDownload(page, button(dialog, `Download .${extension} Report`), extension);
  }
});

test("TC_DEMO_09 opens the system coverage route from System Test", async ({ page }) => {
  await editor(page);
  await click(level(page, "System Test"));
  await expect(page).toHaveURL((url) => url.pathname === "/main-editor"
    && url.searchParams.get("tab") === "coverage" && url.searchParams.get("coverageType") === "system", timeout);
});

test("TC_DEMO_10 opens the control flow graph for completeTodo", async ({ page }) => {
  const project = `/projects/${todo.id}`;
  const graphJson = JSON.stringify({
    nodes: [
      { id: "start", type: "start", line: 1 },
      { id: "if", type: "condition", line: 1 },
      { id: "done", type: "return", line: 1 },
      { id: "pending", type: "return", line: 1 },
    ],
    edges: [
      { from: "start", to: "if", label: null },
      { from: "if", to: "done", label: "true" },
      { from: "if", to: "pending", label: "false" },
    ],
  });
  await saved(page, `${project}/cfg`, [{
    filePath: path, functionName: "completeTodo", startLine: 1, endLine: 1, graphJson,
  }]);
  await saved(page, `${project}/cc`, []);
  await editor(page);
  await click(activity(page, "logic-analysis"));
  const cfg = page.locator('[data-guide="cfg-calculator"]');
  const file = cfg.getByRole("combobox");
  await expect(file).toBeEnabled(timeout);
  await file.selectOption(path);
  await expect(cfg.getByText("Functions in file", { exact: true })).toBeVisible(timeout);
  await click(cfg.locator('[data-no-pan="true"]').getByText("completeTodo()", { exact: true }));
  await expect(cfg.getByText("Control flow graph", { exact: true })).toBeVisible(timeout);
});

test("TC_DEMO_11 shows Completed on the saved architecture status chip", async ({ page }) => {
  await saved(page, `/projects/${todo.id}/structure-analysis`, {
    graph: { nodes: [], edges: [] }, summary: { totalFiles: 1, totalFunctions: 1 },
  });
  await editor(page);
  await click(activity(page, "architecture"));
  const chip = page.locator('[data-guide="workspace-main"]').getByTitle("Status: Completed", { exact: true });
  await expect(chip).toHaveText("Completed", timeout);
});

test("TC_DEMO_12 downloads the completed Chatbot Evaluation report as PDF", async ({ page }) => {
  const evaluation = `/projects/${todo.id}/ai-evaluations`;
  const run = {
    id: "s7-saved-evaluation", executionStatus: "COMPLETED", verdict: "PASSED",
    createdAt: "2026-01-02T00:00:00Z",
    summary: { verdict: "PASSED", scenarioPassRate: { wilson95: { rate: 1 } } },
    cases: [], evidence: [],
  };
  const report = `${evaluation}/runs/${run.id}`;
  await saved(page, `${evaluation}/capabilities`, { enabled: true, projectEnabled: true, canRun: true });
  await saved(page, evaluation, { runs: [run], targets: [], profiles: [], datasets: [] });
  await saved(page, report, run);
  await page.route((url) => url.pathname === `/api${report}/report`, (route) => route.fulfill({
    contentType: "application/pdf",
    headers: { "Content-Disposition": 'attachment; filename="evaluation-report.pdf"' },
    body: "%PDF-1.4\n%%EOF\n",
  }));
  await editor(page);
  await click(activity(page, "trustworthiness"));
  const evaluationWorkspace = page.locator('[data-guide="eval-workspace"]');
  await click(button(evaluationWorkspace, "Open full report"));
  await verifyDownload(page, button(evaluationWorkspace, "Download PDF"), "pdf");
});

test("TC_DEMO_13 exports the active checkpoint as a ZIP", async ({ page }) => {
  await editor(page);
  const vcs = activity(page, "version-control");
  await expect(vcs).toHaveAttribute("aria-label", "Snapshots & Checkpoints", timeout);
  await click(vcs);
  const workspace = page.locator('[data-guide="workspace-main"]');
  await verifyDownload(page, button(workspace, "Export ZIP"), "zip");
});

test("TC_DEMO_14 downloads portfolio reports in PDF, CSV and JSON", async ({ page }) => {
  notes = await createTestProject(user, "s7-demo-notes", "demo-notes-app");
  const notesSnapshot = await ingest(notes, {
    "package.json": '{"name":"demo-notes-app","version":"1.0.0"}',
    "src/note.js": "module.exports = (text) => ({ text });",
  });
  await Promise.all([analyze(todo, snapshot), analyze(notes, notesSnapshot)]);
  await page.reload();
  const projects = directory(page);
  await expect(projects.getByText(todo.name, { exact: true })).toBeVisible(timeout);
  await expect(projects.getByText(notes.name, { exact: true })).toBeVisible(timeout);
  const dialog = page.getByRole("dialog", { name: "Export Portfolio Quality Report", exact: true });
  for (const [format, extension] of [["PDF Report", "pdf"], ["CSV Spreadsheet", "csv"], ["JSON Data", "json"]]) {
    if (!(await dialog.isVisible())) await click(page.locator("#portfolio-btn-export"));
    await click(dialog.getByRole("button", { name: new RegExp(`^${format}\\b`) }));
    await verifyDownload(page, button(dialog, `Download ${extension.toUpperCase()}`), extension);
  }
});

function preferences(page) {
  return page.getByText("Preferences & Settings", { exact: true }).locator("../..");
}

test("TC_DEMO_15 persists Light Clean after reloading the workspace", async ({ page }) => {
  await editor(page);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark", timeout);
  await click(activity(page, "settings"));
  await click(preferences(page).getByRole("button", { name: /Appearance/ }));
  const theme = page.locator('[data-guide="workspace-main"]').getByText("Light Clean", { exact: true });
  await expect(theme).toBeVisible(timeout);
  await theme.click();
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light", timeout);
});

test("TC_DEMO_17 returns to the landing route after confirming Settings sign-out", async ({ page }) => {
  await editor(page);
  await click(activity(page, "settings"));
  await click(button(preferences(page), "Log Out"));
  await click(button(page.getByRole("dialog", { name: "Sign Out" }), "Sign Out"));
  await expect(page).toHaveURL(new URL("/", process.env.CLIENT_URL).href, timeout);
});
