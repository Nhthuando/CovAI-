import { expect } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { disconnectDb, getDb, readServerEnv } from "../../helpers/db.mjs";
import { createTestProject, createTestUser } from "../../helpers/fixtures.mjs";
import { cleanupProject } from "../../helpers/project-fixtures.mjs";
import { dismissTours, test } from "../../helpers/ui.mjs";
import {
  activity, addition, button, capture, click, createAutomationWorkspace, editorContents, editorUrl,
  endpoint, exact, main, notificationPeer, observeResponse, ok, openEditor, openSource, select,
  signIn, sourcePath, subtraction, timeout, toast, writeSource,
} from "./automation-monitoring.fixtures.mjs";

test.describe.configure({ timeout: 300_000 });

const fixture = {};
let db;

test.beforeAll(async () => {
  db = await getDb();
  await createAutomationWorkspace(fixture);
  fixture.inboxUser = await createTestUser("s4-monitor-inbox");
});

test.afterAll(async () => {
  try {
    if (fixture.owner) await db.notification.deleteMany({ where: { userId: fixture.owner.userId } });
    if (fixture.inboxUser) await db.notification.deleteMany({ where: { userId: fixture.inboxUser.userId } });
    if (fixture.project) await cleanupProject(fixture.owner, fixture.project.id);
  } finally {
    await disconnectDb();
  }
});

const webhookCard = (page) => exact(main(page), "Automatic Analysis on Push").locator("../../..");
const webhookConfigPath = () => "/webhook/config/" + fixture.project.id;

async function webhookState(webhookEnabled, webhookBranch = null, lastAnalyzedCommit = null) {
  await db.project.update({
    where: { id: fixture.project.id },
    data: {
      webhookEnabled, webhookBranch, lastAnalyzedCommit,
      ...(!webhookEnabled && { webhookSecretEnc: null }),
    },
  });
}

async function webhookPanel(page, user = fixture.owner) {
  await openEditor(page, user, fixture.project);
  await activity(page, "Settings");
  const config = observeResponse(page, webhookConfigPath(), "GET");
  const desktopWebhook = page.locator('[data-guide="sidebar-explorer"]')
    .getByRole("button", { name: /^GitHub Webhook Auto-analysis on push$/ });
  await click(desktopWebhook.or(main(page).locator('[data-setting="webhook"]')));
  const response = await config;
  await expect(webhookCard(page)).toBeVisible(timeout);
  return response;
}

async function webhookAction(page, name, action, status, payload = {}) {
  const response = await observeResponse(page, "/webhook/" + action, "POST",
    () => click(button(webhookCard(page), name)));
  expect(response.status()).toBe(status);
  expect(response.request().postDataJSON()).toEqual({ projectId: fixture.project.id, ...payload });
  return response;
}

async function webhookBranch(page, branch, status) {
  const response = await observeResponse(page, "/webhook/update-branch", "POST",
    () => select(main(page).getByRole("combobox"), branch));
  expect(response.status()).toBe(status);
  expect(response.request().postDataJSON()).toEqual({ projectId: fixture.project.id, branch });
}

test("TC_WH_01 shows Not enabled for an unconfigured webhook", async ({ page }) => {
  await webhookState(false);
  await webhookPanel(page);
  await expect(exact(webhookCard(page), "Not enabled")).toBeVisible(timeout);
});

test("TC_WH_02 enables webhook tracking on main", async ({ page }) => {
  await webhookState(false);
  await webhookPanel(page);
  await webhookAction(page, "Enable", "enable", 200, { branch: "main" });
  await expect(exact(webhookCard(page), "Enabled on branch: main")).toBeVisible(timeout);
});

test("TC_WH_03 displays the editor's enable error", async ({ page }) => {
  await webhookState(false);
  await webhookPanel(page, fixture.editor);
  await webhookAction(page, "Enable", "enable", 404, { branch: "main" });
  await toast(page, "Enable Failed", "Project not found or unauthorized");
});

test("TC_WH_04 copies the displayed webhook URL", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await webhookState(true, "main");
  await webhookPanel(page);
  const field = exact(main(page), "Webhook URL").locator("..").getByRole("textbox");
  await expect(field).toHaveValue(/\/webhook\/github$/, timeout);
  const url = await field.inputValue();
  await click(button(main(page), "Copy URL"));
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()), timeout).toBe(url);
});

test("TC_WH_05 persists the selected develop branch across reload", async ({ page }) => {
  await webhookState(true, "main");
  await webhookPanel(page);
  await webhookBranch(page, "develop", 200);
  await expect(exact(webhookCard(page), "Enabled on branch: develop")).toBeVisible(timeout);
  await page.reload();
  await expect(main(page).getByRole("combobox")).toHaveValue("develop", timeout);
});

test("TC_WH_06 shows the stale tab's branch update error", async ({ page, context }) => {
  await webhookState(true, "main");
  await webhookPanel(page);
  const stale = await context.newPage();
  try {
    await dismissTours(stale);
    await stale.goto(page.url());
    await expect(main(stale).getByRole("combobox")).toHaveValue("main", timeout);
    await webhookAction(page, "Disable", "disable", 200);
    await expect(exact(webhookCard(page), "Not enabled")).toBeVisible(timeout);
    await webhookBranch(stale, "dev", 400);
    await toast(stale, "Update Failed", "Webhook not enabled for this project");
  } finally {
    await stale.close();
  }
});

test("TC_WH_07 persists a disabled webhook across reload", async ({ page }) => {
  await webhookState(true, "develop");
  await webhookPanel(page);
  await webhookAction(page, "Disable", "disable", 200);
  await expect(exact(webhookCard(page), "Not enabled")).toBeVisible(timeout);
  await page.reload();
  await expect(exact(webhookCard(page), "Not enabled")).toBeVisible(timeout);
});

test("TC_WH_08 abbreviates the last analyzed commit to twelve characters", async ({ page }) => {
  await webhookState(true, "main", "0123456789abcdef0123456789abcdef01234567");
  await webhookPanel(page);
  const commit = exact(main(page), "Last Analyzed Commit").locator("..");
  await expect(exact(commit, "0123456789ab")).toBeVisible(timeout);
});

test("TC_WH_09 shows Not enabled when the editor's config request returns 404", async ({ page }) => {
  await webhookState(true, "main");
  expect((await webhookPanel(page, fixture.editor)).status()).toBe(404);
  await expect(exact(webhookCard(page), "Not enabled")).toBeVisible(timeout);
});

test("TC_WH_10 copies the returned webhook secret", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await webhookState(false);
  await webhookPanel(page);
  const response = await webhookAction(page, "Enable", "enable", 200, { branch: "main" });
  const { secret } = await response.json();
  expect(secret).toMatch(/^[a-fA-F0-9]{64}$/);
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()), timeout).toBe(secret);
});

const notificationsButton = (page) => button(page, "Notifications");
const unreadBadge = (page) => notificationsButton(page).locator(":scope > span.tabular-nums.pointer-events-none");
const notificationsPanel = (page) => notificationsButton(page).locator("..");
const notificationsPath = "/notifications/";
const finished = "Unit run finished";
const queued = "Unit run queued";

async function seedNotifications(titles, user = fixture.inboxUser) {
  await db.notification.deleteMany({ where: { userId: user.userId } });
  if (!titles.length) return [];
  const started = Date.now() - 1_000;
  return db.notification.createManyAndReturn({ data: titles.map((title, index) => ({
    userId: user.userId, type: "JOB_FINISHED", title,
    createdAt: new Date(started - 1_000 * index),
  })) });
}

test("TC_NT_05 displays the unread badge at its boundaries", async ({ page }) => {
  await seedNotifications([]);
  const initial = await observeResponse(page, notificationsPath, "GET", () => signIn(page, fixture.inboxUser));
  expect((await initial.json()).meta.unreadCount).toBe(0);
  await expect(unreadBadge(page)).toHaveCount(0, timeout);
  for (const [count, label] of [[5, "5"], [9, "9"], [10, "9+"], [12, "9+"]]) {
    await seedNotifications(Array.from({ length: count }, (_, index) => "Run " + index));
    const response = await observeResponse(page, notificationsPath, "GET", () => page.reload());
    expect((await response.json()).meta.unreadCount).toBe(count);
    await expect(unreadBadge(page)).toHaveText(label, timeout);
  }
});

test("TC_NT_06 marks one unread notification as read", async ({ page }) => {
  const entries = await seedNotifications([finished, queued]);
  await signIn(page, fixture.inboxUser);
  await expect(unreadBadge(page)).toHaveText("2", timeout);
  await click(notificationsButton(page));
  const read = observeResponse(page, "/notifications/" + entries.find((entry) => entry.title === finished).id + "/read", "PATCH");
  await click(exact(notificationsPanel(page), finished));
  expect((await read).status()).toBe(200);
  await expect(unreadBadge(page)).toHaveText("1", timeout);
});

test("TC_NT_07 clears the badge after marking all notifications as read", async ({ page }) => {
  await seedNotifications([finished, queued]);
  await signIn(page, fixture.inboxUser);
  await expect(unreadBadge(page)).toHaveText("2", timeout);
  await click(notificationsButton(page));
  const read = observeResponse(page, "/notifications/read-all", "PATCH");
  await click(button(notificationsPanel(page), "Mark all as read"));
  expect((await read).status()).toBe(200);
  await expect(unreadBadge(page)).toHaveCount(0, timeout);
});

test("TC_WH_12 appends all remaining notification rows on Load more", async ({ page }) => {
  const titles = Array.from({ length: 21 }, (_, index) => "Run " + String(index + 1).padStart(2, "0"));
  await seedNotifications(titles);
  await signIn(page, fixture.inboxUser);
  await click(notificationsButton(page));
  const panel = notificationsPanel(page);
  await expect(panel.getByText(/^Run \d{2}$/)).toHaveText(titles.slice(0, 20), timeout);
  const response = await observeResponse(page, notificationsPath, "GET",
    () => click(button(panel, "Load more")));
  expect(Object.fromEntries(new URL(response.url()).searchParams)).toEqual({
    page: "2", limit: "20", unreadOnly: "false",
  });
  await expect(panel.getByText(/^Run \d{2}$/)).toHaveText(titles, timeout);
});

test("TC_WH_13 delivers a realtime execution toast through Socket.IO", async ({ page }) => {
  await seedNotifications([], fixture.owner);
  const peer = await notificationPeer(page, fixture.owner.userId);
  await signIn(page, fixture.owner);
  await peer.deliver({
    id: randomUUID(), type: "JOB_FINISHED", title: finished,
    message: "3 tests passed.", createdAt: new Date().toISOString(),
  });
  await toast(page, finished, "3 tests passed.");
});

const runningTitle = "Running Coverage Analysis";

async function seedRunningIndicator(page) {
  const jobId = randomUUID();
  const { project, owner, snapshot } = fixture;
  await page.route(endpoint("/job/" + jobId), (route) => route.fulfill({
    json: { job: { id: jobId, projectId: project.id, status: "RUNNING", progress: 42 } },
  }));
  await page.addInitScript(({ projectId, userId, snapshotId, jobId }) => {
    if (location.pathname !== "/main-editor" ||
      new URLSearchParams(location.search).get("projectId") !== projectId) return;
    sessionStorage.setItem("covai_running_processes_" + userId, JSON.stringify({
      analysis: { isRunning: true, projectId, snapshotId, jobId, type: "integration", progress: 42 },
    }));
  }, { projectId: project.id, userId: owner.userId, snapshotId: snapshot.id, jobId });
}

test("TC_NT_08 opens integration coverage with the correct URL parameters", async ({ page }) => {
  await seedRunningIndicator(page);
  await openEditor(page, fixture.owner, fixture.project, { coverageType: "unit" });
  const indicator = exact(page, runningTitle).locator("../../..");
  await click(button(indicator, "View in Coverage"));
  await expect(page).toHaveURL((url) =>
    url.pathname === "/main-editor" && url.searchParams.get("projectId") === fixture.project.id &&
    url.searchParams.get("tab") === "coverage" && url.searchParams.get("type") === "integration" &&
    !url.searchParams.has("coverageType"), timeout);
});

test("TC_NT_10 hides Alpha's running indicator on the portfolio and in Beta", async ({ page }) => {
  const beta = await createTestProject(fixture.owner, "s4-monitor-beta");
  try {
    await seedRunningIndicator(page);
    await signIn(page, fixture.owner);
    for (const destination of ["/projects", editorUrl(beta)]) {
      await page.goto(editorUrl(fixture.project));
      await expect(exact(page, runningTitle)).toBeVisible(timeout);
      await page.goto(destination);
      await expect(page).toHaveURL((url) => url.pathname + url.search === destination, timeout);
      const destinationReady = destination === "/projects"
        ? notificationsButton(page)
        : page.locator('[data-guide="activity-bar"]');
      await expect(destinationReady).toBeVisible(timeout);
      await expect(exact(page, runningTitle)).toBeHidden(timeout);
    }
  } finally {
    await cleanupProject(fixture.owner, beta.id);
  }
});

const chartName = "Multi-tier coverage trend chart over recent test runs";

async function openTrend(page, empty = false) {
  const series = empty ? [] : [40, 55, 65].map((unitCoverage, index) => ({
    timestamp: Date.UTC(2026, 0, index + 1), runLabel: "Run " + (index + 1),
    unitCoverage, integrationCoverage: 50, systemCoverage: 75,
  }));
  const trend = {
    series,
    beforeAfter: { before: { unit: 40, integration: 50, system: 75 }, after: { unit: 65, integration: 50, system: 75 } },
  };
  await page.route(endpoint("/coverage/" + fixture.snapshot.id + "/unified-dashboard"),
    (route) => route.fulfill(ok({ trend })));
  await openEditor(page, fixture.owner, fixture.project);
  await activity(page, "Overview");
  return page.locator("#ud-zone-trend");
}

test("TC_HT_01 opens the multitier historical chart by default", async ({ page }) => {
  const trend = await openTrend(page);
  await expect(trend.getByLabel(chartName, { exact: true })).toBeVisible(timeout);
});

test("TC_HT_02 omits the hidden Unit series from the latest hover readout", async ({ page }) => {
  const trend = await openTrend(page);
  const legend = trend.getByRole("group", { name: "Chart series" });
  await click(button(legend, "Unit Code Coverage"));
  const point = trend.getByLabel(chartName, { exact: true }).locator('rect[fill-opacity="0.08"]').nth(2);
  await point.hover(timeout);
  const readout = trend.getByText(/^Run 3 .* \| /);
  await expect(readout).toContainText("API Endpoint Coverage: 50.0%", timeout);
  await expect(readout).toContainText("System Flow Coverage: 75.0%", timeout);
  await expect(readout).not.toContainText("Unit Code Coverage", timeout);
});

test("TC_HT_03 compares the first and latest Unit coverage points", async ({ page }) => {
  const trend = await openTrend(page);
  await click(button(trend, "Before / After"));
  const unit = exact(trend, "Unit Code Coverage").locator("..");
  await expect(exact(unit, "+25%")).toBeVisible(timeout);
});

test("TC_HT_04 displays the historical trend empty state", async ({ page }) => {
  const trend = await openTrend(page, true);
  await expect(exact(trend, "No Historical Trend Points Recorded Yet")).toBeVisible(timeout);
});

const checkpointsPath = () => "/projects/" + fixture.project.id + "/snapshot-vcs/checkpoints";
const graphLabels = (page) => main(page).getByPlaceholder("Search checkpoints...").locator("../../..")
  .locator("div.divide-y > div > div:first-child > span:nth-child(2)");
const dialog = (page, name) => page.getByRole("dialog", { name, exact: true });

async function baselineCheckpoint() {
  const response = await fixture.client.get(checkpointsPath()).query({ search: "auth-migration" });
  expect(response.status).toBe(200);
  if (!response.body.data.checkpoints.some((checkpoint) => checkpoint.label === "Before refactor")) {
    await capture(fixture, "Before refactor", "auth-migration baseline", addition);
  }
}

async function selectVersionControl(page) {
  await click(page.locator('[data-guide="activity-bar"] #activity-version-control'));
}

async function openVersionControl(page, user = fixture.owner) {
  await openEditor(page, user, fixture.project);
  await selectVersionControl(page);
}

async function timeline(page) {
  await click(button(main(page), "Timeline & Graph"));
  await expect(main(page).getByPlaceholder("Search checkpoints...")).toBeVisible(timeout);
}

async function captureDialog(page) {
  await click(button(main(page), "Capture Checkpoint"));
  return dialog(page, "Capture Checkpoint");
}

test("TC_HT_05 searches checkpoint notes case-insensitively", async ({ page }) => {
  await baselineCheckpoint();
  await capture(fixture, "Cleanup", "remove dead code", subtraction + "\n// Cleanup checkpoint");
  await openVersionControl(page);
  await timeline(page);
  await expect(graphLabels(page).filter({ hasText: /^Cleanup$/ })).toBeVisible(timeout);
  await main(page).getByPlaceholder("Search checkpoints...").fill("AUTH-MIGRATION");
  await click(button(main(page), "Apply"));
  await expect(graphLabels(page)).toHaveText(["Before refactor"], timeout);
});

test("TC_HT_07 rolls back to the checkpoint's addition implementation", async ({ page }) => {
  await baselineCheckpoint();
  await writeSource(fixture, subtraction);
  await openVersionControl(page);
  await timeline(page);
  await click(graphLabels(page).filter({ hasText: /^Before refactor$/ }));
  await click(button(main(page), "Rollback to this"));
  const [rollback] = await Promise.all([
    page.waitForResponse((response) => {
      const path = new URL(response.url()).pathname;
      const prefix = "/api" + checkpointsPath() + "/";
      return response.request().method() === "POST" && path.startsWith(prefix)
        && /^[^/]+\/restore\/?$/.test(path.slice(prefix.length));
    }, timeout),
    click(button(dialog(page, "Rollback Workspace to Snapshot?"), "Rollback Code")),
  ]);
  expect(rollback.ok()).toBe(true);
  await openSource(page, sourcePath);
  await expect(editorContents(page)).toHaveText(addition, timeout);
});

test("TC_HT_06 puts the captured checkpoint at the top of the graph", async ({ page }) => {
  await writeSource(fixture, addition + "\n// Review sum implementation");
  await openVersionControl(page);
  const captureForm = await captureDialog(page);
  await captureForm.getByLabel("Checkpoint label").fill("Before refactor");
  await captureForm.getByLabel("Checkpoint note").fill("Preserve sum implementation");
  const captured = observeResponse(page, checkpointsPath(), "POST");
  await click(button(captureForm, "Capture Checkpoint"));
  const response = await captured;
  expect(response.status()).toBe(201);
  expect(response.request().postDataJSON()).toMatchObject({ stageAll: true });
  await timeline(page);
  await expect(graphLabels(page).first()).toHaveText("Before refactor", timeout);
});

test("TC_WH_15 shows the changed checkpoint line as an addition", async ({ page }) => {
  await capture(fixture, "Baseline", "Subtract in baseline", "export function sum(a, b) {\n  return a - b;\n}");
  await capture(fixture, "Updated", "Add in update", "export function sum(a, b) {\n  return a + b;\n}");
  await openVersionControl(page);
  await click(button(main(page), "Compare"));
  const base = exact(main(page), "Base:").locator("..").getByRole("combobox");
  const target = exact(main(page), "Target:").locator("..").getByRole("combobox");
  await expect(base.getByRole("option", { name: / · Baseline$/ })).toHaveCount(1, timeout);
  await select(base, await base.getByRole("option", { name: / · Baseline$/ }).getAttribute("value"));
  await select(target, await target.getByRole("option", { name: / · Updated$/ }).getAttribute("value"));
  await click(button(base.locator("../.."), "Compare"));
  await click(main(page).getByRole("button", { name: /^src\/sum\.js(?:\s|$)/ }));
  const modified = main(page).locator(".monaco-diff-editor .editor.modified");
  await expect(modified.locator(".view-lines").getByText("return a + b;", { exact: true })).toBeVisible(timeout);
  await expect(modified.locator(".view-overlays .line-insert")).toHaveCount(1, timeout);
});

test("TC_WH_16 rejects a whitespace-only checkpoint label", async ({ page }) => {
  await writeSource(fixture, subtraction + "\n// Uncaptured workspace edit");
  await openVersionControl(page);
  const captureForm = await captureDialog(page);
  await captureForm.getByLabel("Checkpoint label").fill("   ");
  await click(button(captureForm, "Capture Checkpoint"));
  await expect(exact(main(page), "Enter a checkpoint label to capture.")).toBeVisible(timeout);
});

test("TC_WH_17 disables checkpoint capture for the viewer", async ({ page }) => {
  await writeSource(fixture, addition + "\n// Uncaptured viewer fixture");
  const access = observeResponse(page, "/projects/" + fixture.project.id + "/access", "GET");
  await openVersionControl(page, fixture.viewer);
  expect((await (await access).json()).data.role).toBe("VIEWER");
  await expect(button(main(page), "Capture Checkpoint")).toBeDisabled(timeout);
});

const statuses = {
  QUEUED: "Queued", RUNNING: "Running", PAUSED: "Paused",
  SUCCESS: "Completed", FAILED: "Failed", CANCELED: "Canceled",
};
const errorMessage = "Dependency installation failed.\nnpm exited with code 1.";
const jobList = (page) => main(page).locator("div.flex-1.overflow-y-auto.divide-y");
const jobRow = (page, id) => jobList(page).locator(":scope > div").filter({
  has: exact(page, "#" + id.slice(0, 8)),
});

function jobFixture(status, { id = randomUUID(), type = "VITEST_COVERAGE", ...fields } = {}) {
  return { id, status, type, projectId: fixture.project.id, createdAt: new Date().toISOString(), ...fields };
}

async function stubJobs(page, jobs) {
  await page.route(endpoint("/job/" + fixture.project.id + "/jobs"),
    (route) => route.fulfill({ json: { jobs } }));
}

async function stubActivity(page) {
  const entry = {
    id: "checkpoint-baseline", sequence: 1, type: "workspace.changed",
    createdAt: new Date(Date.now() - 1_000).toISOString(),
    payload: { kind: "SNAPSHOT_CAPTURED", message: "Checkpoint captured: Baseline" },
  };
  await page.route(endpoint("/projects/" + fixture.project.id + "/events"),
    (route) => route.fulfill(ok({ events: [entry] })));
}

async function openLog(page, queue = false) {
  await openEditor(page, fixture.owner, fixture.project);
  await activity(page, "Activity Log");
  if (queue) await click(main(page).getByRole("tab", { name: /^Task Queue \d+$/ }));
}

test("TC_SL_01 defaults to the Activity Log tab", async ({ page }) => {
  await openLog(page);
  await expect(main(page).getByRole("tab", { name: "Activity Log", exact: true }))
    .toHaveAttribute("aria-selected", "true", timeout);
});

test("TC_SL_02 displays the no-match message for an activity search", async ({ page }) => {
  await stubActivity(page);
  await openLog(page);
  await click(button(main(page), "All"));
  await expect(exact(main(page), "Checkpoint captured: Baseline")).toBeVisible(timeout);
  await main(page).getByPlaceholder("Search operations, tasks, events...").fill("zzzz_no_match");
  await expect(exact(main(page), "No activity matches the current filters.")).toBeVisible(timeout);
});

test("TC_SL_03 keeps only the test run's payload expanded", async ({ page }) => {
  await stubActivity(page);
  const job = jobFixture("SUCCESS", { id: "unit-run-1", type: "RUN_TESTS" });
  await stubJobs(page, [job]);
  await openLog(page);
  const checkpoint = exact(main(page), "Checkpoint captured: Baseline")
    .locator('xpath=ancestor::div[.//button[@title="Expand details" or @title="Collapse details"]][1]');
  const run = exact(main(page), "Run Tests")
    .locator('xpath=ancestor::div[.//button[@title="Expand details" or @title="Collapse details"]][1]');
  const payload = "Detailed Payload / Context:";
  await click(checkpoint.getByTitle("Expand details"));
  await expect(exact(main(page), payload)).toBeVisible(timeout);
  await click(run.getByTitle("Expand details"));
  await expect(exact(main(page), payload)).toHaveCount(1, timeout);
  await expect(exact(run.locator(".."), payload)).toBeVisible(timeout);
  await expect(exact(checkpoint.locator(".."), payload)).toBeHidden(timeout);
});

test("TC_SL_04 displays exactly the expected job badges for each status filter", async ({ page }) => {
  await stubJobs(page, Object.keys(statuses).map((status) => jobFixture(status)));
  await openLog(page, true);
  const active = button(main(page), "Active");
  const filter = active.locator("..");
  const badge = jobList(page).getByText(/^(Queued|Running|Paused|Completed|Failed|Canceled)$/);
  for (const [name, expected] of [
    ["All", Object.values(statuses)], ["Active", ["Queued", "Running", "Paused"]],
    ["Completed", ["Completed"]], ["Failed", ["Failed"]],
  ]) {
    await click(button(filter, name));
    await expect.poll(async () => (await badge.allTextContents()).sort(), timeout).toEqual([...expected].sort());
  }
});

test("TC_SL_05 shows Canceled after canceling a paused job", async ({ page }) => {
  const seed = jobFixture("PAUSED", { userId: fixture.owner.userId });
  const job = await db.job.create({ data: { ...seed, payloadJson: JSON.stringify({ analysisType: "unit" }) } });
  await openLog(page, true);
  const row = jobRow(page, job.id);
  await expect(exact(row, "Paused")).toBeVisible(timeout);
  const canceled = observeResponse(page, "/job/" + job.id + "/cancel", "POST");
  await click(button(row, "Cancel"));
  expect((await canceled).status()).toBe(200);
  await expect(exact(row, "Canceled")).toBeVisible(timeout);
});

test("TC_SL_07 shows the complete multiline error in expanded job logs", async ({ page }) => {
  const failed = jobFixture("FAILED");
  await stubJobs(page, [failed]);
  await page.route(endpoint("/job/" + failed.id), (route) => route.fulfill({
    json: { job: { ...failed, errorMessage, logs: [] } },
  }));
  await openLog(page, true);
  const row = jobRow(page, failed.id);
  await expect(exact(row, "Failed")).toBeVisible(timeout);
  const details = observeResponse(page, "/job/" + failed.id, "GET");
  await click(button(row, "Logs"));
  expect((await details).status()).toBe(200);
  await expect(row.locator(".whitespace-pre-wrap")).toBeVisible(timeout);
  await expect.poll(() => row.locator(".whitespace-pre-wrap").textContent(), timeout).toBe(errorMessage);
});

const pr = {
  id: 42, number: 42, title: "Add sum", state: "open", mergedAt: null,
  headRef: "feature/sum", baseRef: "main", author: "qa-fixture",
  createdAt: "2026-01-01T00:00:00Z", htmlUrl: "https://github.com/qa-fixture/monitoring/pull/42",
};
const testPath = "tests/sum.test.js";
const assertion = "expect(sum(2, 3)).toBe(5);";
const proposed = [
  'import { expect, test } from "vitest";',
  'import { sum } from "../src/sum.js";',
  'test("adds two numbers", () => {',
  "  " + assertion,
  "});",
].join("\n");
const previewPath = "/git/github/pulls/42/remediation-preview";
const previewTitle = "Pull Request Remediation Preview";
const previewButton = (page) => button(exact(main(page), "#42").locator("../../.."), "Preview remediation");

async function openPullRequests(page, user = fixture.owner) {
  const require = createRequire(new URL("../../../server/package.json", import.meta.url));
  const jwt = require("jsonwebtoken");
  const secret = process.env.JWT_SECRET || readServerEnv().JWT_SECRET;
  if (!secret) throw new Error("Set JWT_SECRET to the local API's signing secret for GitHub-mode fixtures.");
  const token = jwt.sign({ ...jwt.decode(user.accessToken), authProvider: "github" }, secret);
  const repoUrl = "https://github.com/qa-fixture/monitoring";
  const status = {
    hasGit: true, isReady: true, isGitHubProject: true, isGitHubLinked: true,
    clean: true, branch: "main", defaultBranch: "main", repoUrl,
    operationState: "IDLE", staged: [], unstaged: [], untracked: [], conflicts: [],
  };
  const proposal = {
    path: testPath, sourcePath, framework: "vitest", isNew: true, proposed,
    additions: 5, deletions: 0, diff: proposed.split("\n").map((line, index) => ({
      type: "add", newLine: index + 1, text: line,
    })),
  };
  const responses = {
    "/api/git/status": status,
    "/api/git/github/pulls": [pr],
    "/api/git/github/checks": null,
    ["/api" + previewPath]: { pr, proposals: [proposal], changedFiles: [] },
    "/api/git/branches": { current: "main", defaultBranch: "main", local: [], remote: [] },
  };
  await page.route((url) => url.pathname.startsWith("/api/git/"), (route) => {
    if (route.request().method() !== "GET") return route.abort();
    const path = new URL(route.request().url()).pathname;
    return route.fulfill(ok(path in responses ? responses[path] : []));
  });
  await page.route(endpoint("/auth/github/capabilities"), (route) =>
    route.fulfill({ json: { valid: true, hasRepoWriteScope: true, scopes: ["repo"] } }));
  await signIn(page, user);
  await page.addInitScript((accessToken) => {
    if (location.pathname === "/main-editor") localStorage.setItem("token", accessToken);
  }, token);
  const access = observeResponse(page, "/projects/" + fixture.project.id + "/access", "GET");
  await page.goto(editorUrl(fixture.project));
  expect((await (await access).json()).data.role).toBe(user === fixture.owner ? "OWNER" : "VIEWER");
  await selectVersionControl(page);
  await click(button(main(page), "Pull Requests"));
  await expect(exact(main(page), "#42")).toBeVisible(timeout);
}

async function openPreview(page) {
  await openPullRequests(page);
  const request = observeResponse(page, previewPath, "GET");
  await click(previewButton(page));
  const response = await request;
  expect(new URL(response.url()).searchParams.get("projectId")).toBe(fixture.project.id);
  return dialog(page, previewTitle);
}

test("TC_PR_01 opens the remediation preview for PR #42", async ({ page }) => {
  await expect(await openPreview(page)).toBeVisible(timeout);
});

test("TC_PR_02 shows the proposed Vitest assertion in an added diff row", async ({ page }) => {
  const preview = await openPreview(page);
  const proposals = exact(preview, "Proposed test additions (1)").locator("..");
  await click(proposals.getByRole("button", { name: /^tests\/sum\.test\.js\b/ }));
  const added = preview.getByTestId("remediation-diff").locator('tr[data-diff-type="add"]')
    .filter({ has: exact(page, assertion) });
  await expect(exact(added, "+")).toBeVisible(timeout);
  await expect(exact(added, assertion)).toBeVisible(timeout);
});

test("TC_WH_18 applies the proposed test to the workspace and opens it in Explorer", async ({ page }) => {
  const preview = await openPreview(page);
  await click(button(preview, "Apply to workspace"));
  const saved = observeResponse(page, "/projects/" + fixture.project.id + "/files", "POST");
  await click(button(dialog(page, "Apply proposed tests to the workspace?"), "Apply to workspace"));
  const response = await saved;
  expect(response.ok()).toBe(true);
  expect(response.request().postDataJSON()).toMatchObject({ path: testPath, content: proposed, requestId: expect.any(String) });
  await click(preview.getByRole("button", { name: "Close preview", exact: true }));
  await activity(page, "Explorer");
  const tree = page.locator('[data-guide="sidebar-explorer"]');
  await observeResponse(page, "/projects/" + fixture.project.id + "/tree", "GET",
    () => click(button(tree, "Refresh Files")));
  const [folder, filename] = testPath.split("/");
  const folderNode = exact(tree, folder).locator("../..");
  await click(exact(folderNode, filename));
  await expect(editorContents(page)).toContainText(assertion, timeout);
});

test("TC_WH_19 denies remediation preview to a viewer", async ({ page }) => {
  await openPullRequests(page, fixture.viewer);
  const preview = previewButton(page);
  await expect(preview).toBeDisabled(timeout);
  await expect(preview).toHaveAttribute("title", "Requires permission to use AI", timeout);
});
