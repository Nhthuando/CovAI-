import { expect } from "@playwright/test";
import { disconnectDb } from "../../helpers/db.mjs";
import { createTestProject, createTestUser } from "../../helpers/fixtures.mjs";
import { projectApi } from "../../helpers/project.mjs";
import { cleanupProject } from "../../helpers/project-fixtures.mjs";
import { test } from "../../helpers/ui.mjs";
import { eventSeries, ingestActivitySnapshot, seedEvents } from "../fixtures.mjs";
import { click, loaded, signIn } from "./support.mjs";

test.describe.configure({ timeout: 300_000 });

let owner, project;
const workspace = "Workspace Mutated";
const panel = (page) => page.locator('div[class="flex flex-col w-full h-full overflow-y-auto custom-scrollbar"]').filter({
  has: page.getByRole("heading", { name: "Activity Log & Task Queue", exact: true }),
  visible: true,
});
const cards = (page) => panel(page).locator('div[class="rounded-[var(--radius-md)] border transition-all"]');
const card = (page, title) => cards(page).filter({ has: page.getByText(title, { exact: true }) });
const search = (page) => panel(page).getByPlaceholder("Search operations, tasks, events...");

test.beforeAll(async () => {
  owner = await createTestUser("s6-ui-activity-owner");
  project = await createTestProject(owner, "s6-ui-activity");
  await ingestActivitySnapshot(owner, project);
});

test.afterAll(async () => {
  try {
    if (project) await cleanupProject(owner, project.id);
  } finally {
    await disconnectDb();
  }
});

async function openLog(page, events, jobs = []) {
  await seedEvents(project, owner, events);
  await page.route((url) => url.pathname === "/api/job/" + project.id + "/jobs",
    (route) => route.fulfill({ json: { success: true, jobs } }));
  await signIn(page, owner);
  await page.goto("/main-editor?projectId=" + encodeURIComponent(project.id) + "&tab=jobs");
  await expect(panel(page).getByRole("heading", { name: "Activity Log & Task Queue" })).toBeVisible(loaded);
}

test("TC_ACT_05 member join and update appear in Source & Checkpoints", async ({ page }) => {
  const types = ["member.joined", "member.updated"];
  await openLog(page, types.map((type) => ({ type })));
  await click(panel(page).getByRole("button", { name: "Source & Checkpoints", exact: true }));
  await expect(cards(page)).toHaveCount(2, loaded);
  for (const title of types) {
    await expect(card(page, title)).toBeVisible(loaded);
  }
});

test("TC_ACT_06 activity keyword search is case-insensitive", async ({ page }) => {
  await openLog(page, [{ type: "workspace.changed" }, { type: "invitation.changed" }]);
  for (const keyword of ["workspace", "WORKSPACE"]) {
    await search(page).fill(keyword);
    await expect(cards(page)).toHaveCount(1, loaded);
    await expect(card(page, workspace)).toBeVisible(loaded);
  }
});

test("TC_ACT_07 the first visible card is Event 100 when 105 events exist", async ({ page }) => {
  await openLog(page, eventSeries(105));
  await expect(cards(page).first().getByText("Event 100", { exact: true })).toBeVisible(loaded);
});

test("TC_ACT_10 expanding an activity card displays the recorded payload", async ({ page }) => {
  const payload = { kind: "CREATE_FILE", path: "accordion-check.txt" };
  await openLog(page, [{ payload }]);
  const activity = card(page, workspace);
  await click(activity.getByText(workspace, { exact: true }));
  await expect(activity.getByText("Detailed Payload / Context:", { exact: true })).toBeVisible(loaded);
  await expect(activity.locator("pre")).toBeVisible(loaded);
  expect(JSON.parse(await activity.locator("pre").innerText())).toEqual(payload);
});

test("TC_ACT_11 a failed AI Suggestions job keeps its standard activity summary", async ({ page }) => {
  await openLog(page, [], [{
    id: "qa-auto-s6-failed-suggestion", projectId: project.id, userId: owner.userId,
    type: "AI_SUGGEST", status: "FAILED", errorMessage: "ACTQA_DELIBERATE_FAILURE_REASON",
    progress: 0, createdAt: new Date().toISOString(),
  }]);
  await click(panel(page).getByRole("button", { name: "Tasks & Testing", exact: true }));
  await search(page).fill("AI Suggestions");
  await expect(card(page, "AI Suggestions").getByText("Generating AI test & improvement suggestions", { exact: true }))
    .toBeVisible(loaded);
});

test("TC_ACT_12 refreshing shows the newly recorded file creation", async ({ page }) => {
  await openLog(page, []);
  await expect(panel(page).getByText("No activity recorded yet", { exact: true })).toBeVisible(loaded);
  const path = "live-refresh-check.js";
  await projectApi(owner).post("/projects/" + project.id + "/files")
    .send({ path, content: "export const ready = true;" }).expect(201);
  const refresh = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return response.request().method() === "GET" && url.pathname === "/api/projects/" + project.id + "/events"
      && url.searchParams.get("after") === "0" && url.searchParams.get("limit") === "100";
  }, loaded);
  await Promise.all([refresh, click(panel(page).getByTitle("Refresh activity history and task queue"))]);
  const activity = card(page, workspace);
  await click(activity.getByText(workspace, { exact: true }));
  await expect(activity.locator("pre")).toContainText(path, loaded);
});
