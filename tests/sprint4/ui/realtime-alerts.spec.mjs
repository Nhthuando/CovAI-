import { expect } from "@playwright/test";
import { test } from "../../helpers/ui.mjs";
import { disconnectDb, getDb } from "../../helpers/db.mjs";
import { createTestUser } from "../../helpers/fixtures.mjs";
import { openTestWorkspace } from "../../sprint3/ui/workspace.mjs";
import { jestFiles, projectFixture, seedNotifications, waitForJob } from "../fixtures.mjs";
import { click, login, timeout } from "./ui-fixtures.mjs";

test.describe.configure({ timeout: 300_000 });

const fixture = projectFixture("s4-realtime-ui");
const build = "Build finished";
const review = "Review finished";
const inbox = [{ title: build }, { title: review }];
const readAt = new Date("2026-01-01T10:00:00Z");

test.beforeAll(() => fixture.start({ files: jestFiles, name: "Storefront" }));
test.afterAll(async () => {
  try {
    if (fixture.user) {
      const db = await getDb();
      await db.notification.deleteMany({ where: { userId: fixture.user.userId } });
    }
    await fixture.dispose();
  } finally {
    await disconnectDb();
  }
});

const isNotificationList = (response) => response.request().method() === "GET"
  && /\/notifications\/?$/.test(new URL(response.url()).pathname);

async function openNotifications(page, entries, user = fixture.user) {
  await seedNotifications(user, entries);
  const initial = page.waitForResponse(isNotificationList, timeout);
  await Promise.all([login(page, user), initial]);
  const trigger = page.locator("header").getByRole("button", { name: "Notifications", exact: true });
  await click(trigger);
  return trigger.locator("..");
}

function titles(panel) {
  return panel.locator("span.text-xs.truncate");
}

async function unread(panel) {
  await click(panel.getByRole("button", { name: /^Unread\s*\d*$/ }));
}

test("TC_SRT_04 shows the live successful job toast without a page reload", async ({ page }) => {
  const subscribed = new Set();
  page.on("websocket", (socket) => {
    socket.on("framesent", ({ payload }) => {
      if (String(payload).includes("subscribe_notifications")) subscribed.add(socket);
    });
    socket.on("close", () => subscribed.delete(socket));
  });
  await openTestWorkspace(page, fixture, "Unit Test");
  await expect.poll(() => subscribed.size, timeout).toBeGreaterThan(0);
  const navigations = [];
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) navigations.push(frame.url());
  });
  const endpoint = "/coverage/" + fixture.snapshot.id + "/unit/run";
  const toast = page.getByRole("status").filter({ hasText: "Job RUN_TESTS for project 'Storefront'" });
  const run = page.locator('[data-guide="unit-run"]');
  await expect(run).toBeEnabled(timeout);
  const [response] = await Promise.all([
    page.waitForResponse((response) => response.request().method() === "POST"
      && new URL(response.url()).pathname.endsWith(endpoint), timeout),
    expect(toast.getByText("Job SUCCESS", { exact: true })).toBeVisible({ timeout: 180_000 }),
    run.click(),
  ]);
  const body = await response.json();
  const job = body.data?.job ?? body.data?.jobs?.[0] ?? body.job;
  await waitForJob(fixture.client, job.id);
  expect(navigations).toEqual([]);
});

test("TC_SRT_05 refreshes page one with the default notification query", async ({ page }) => {
  const panel = await openNotifications(page, inbox);
  await expect(titles(panel)).toHaveText([build, review], timeout);
  const refreshed = page.waitForResponse(isNotificationList, timeout);
  await click(panel.getByRole("button", { name: "Refresh notifications", exact: true }));
  const { searchParams } = new URL((await refreshed).url());
  expect(Object.fromEntries(searchParams)).toMatchObject({ page: "1", limit: "20", unreadOnly: "false" });
});

test("TC_SRT_06 Unread contains only the unread build notification", async ({ page }) => {
  const panel = await openNotifications(page, [{ title: build }, { title: review, readAt }]);
  await expect(titles(panel)).toHaveText([build, review], timeout);
  await unread(panel);
  await expect(titles(panel)).toHaveText([build], timeout);
});

test("TC_SRT_07 clicking the build notification leaves only the unread review", async ({ page }) => {
  const panel = await openNotifications(page, inbox);
  await unread(panel);
  await expect(titles(panel)).toHaveText([build, review], timeout);
  await click(panel.getByText(build, { exact: true }));
  await expect(titles(panel)).toHaveText([review], timeout);
});

test("TC_SRT_08 marking all as read shows No unread notifications", async ({ page }) => {
  const user = await createTestUser("s4-mark-all-read");
  try {
    const panel = await openNotifications(page, inbox, user);
    await unread(panel);
    await expect(titles(panel)).toHaveText([build, review], timeout);
    await click(panel.getByRole("button", { name: "Mark all as read", exact: true }));
    await expect(panel.getByText("No unread notifications", { exact: true })).toBeVisible(timeout);
  } finally {
    const db = await getDb();
    await db.notification.deleteMany({ where: { userId: user.userId } });
  }
});

test("TC_SRT_09 appends the next page in descending notification order", async ({ page }) => {
  const ordered = Array.from({ length: 24 }, (_, index) => "N" + String(index + 1).padStart(2, "0"));
  const panel = await openNotifications(page, ordered.map((title) => ({ title })));
  await expect(titles(panel)).toHaveText(ordered.slice(0, 20), timeout);
  await click(panel.getByRole("button", { name: "Load more", exact: true }));
  await expect(titles(panel)).toHaveText(ordered, timeout);
});

test("TC_SRT_10 saving the weekly digest preference displays its confirmation toast", async ({ page }) => {
  await login(page, fixture.user);
  await page.goto("/main-editor?projectId=" + fixture.project.id + "&tab=settings&setting=notifications");
  const settings = page.getByRole("heading", { name: "Notifications & Alerts", exact: true }).locator("../..");
  const weekly = settings.getByText("Weekly Summary Digest", { exact: true }).locator("../..").getByRole("checkbox");
  await expect(weekly).toBeEnabled(timeout);
  await weekly.check();
  await click(settings.getByRole("button", { name: "Save Preferences", exact: true }));
  const toast = page.getByRole("status").getByText("Preferences Saved", { exact: true });
  await expect(toast).toBeVisible(timeout);
});
