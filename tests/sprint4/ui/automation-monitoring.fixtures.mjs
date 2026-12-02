import { expect } from "@playwright/test";
import { zipFiles } from "../../helpers/archive.mjs";
import { createTestProject, createTestUser } from "../../helpers/fixtures.mjs";
import { addProjectMember, projectApi, uploadArchive } from "../../helpers/project.mjs";
import { dismissTours, uiLogin } from "../../helpers/ui.mjs";

export const timeout = { timeout: 20_000 };
export const button = (scope, name) => scope.getByRole("button", { name, exact: true });
export const main = (page) => page.locator('[data-guide="workspace-main"]');
export const exact = (scope, value) => scope.getByText(value, { exact: true });
export const endpoint = (path) => (url) => url.pathname === "/api" + path;
export const ok = (data) => ({ json: { success: true, data } });
export const sourcePath = "src/sum.js";
export const addition = "export const sum = (a, b) => a + b;";
export const subtraction = "export const sum = (a, b) => a - b;";

export async function click(locator) {
  await expect(locator).toBeEnabled(timeout);
  await locator.click();
}

export async function select(locator, value) {
  await expect(locator).toBeEnabled(timeout);
  await locator.selectOption(value);
}

export async function signIn(page, user) {
  await dismissTours(page);
  await uiLogin(page, user.email, user.password);
  await expect(page).toHaveURL(/\/projects(?:\?|$)/, timeout);
}

export function editorUrl(project, query = {}) {
  return "/main-editor?" + new URLSearchParams({ projectId: project.id, tab: "explorer", ...query });
}

export async function activity(page, name) {
  await click(button(page.locator('[data-guide="activity-bar"]'), name));
}

export async function openEditor(page, user, project, query) {
  await signIn(page, user);
  await page.goto(editorUrl(project, query));
  await expect(page.locator('[data-guide="activity-bar"]')).toBeVisible(timeout);
}

async function ingestAutomationSnapshot(fixture) {
  const files = zipFiles({
    "package.json": '{"name":"qa-monitoring","version":"1.0.0"}',
    [sourcePath]: subtraction,
  });
  const { status, body } = await uploadArchive(fixture.owner, fixture.project.id, files);
  expect(status).toBe(201);
  await expect.poll(async () => {
    const job = await fixture.client.get("/job/" + body.job.id).query({ summary: "true" });
    return job.body.job?.status;
  }, { timeout: 180_000 }).toBe("SUCCESS");
  return body.snapshot;
}

export async function createAutomationWorkspace(fixture) {
  fixture.owner = await createTestUser("s4-monitor-owner");
  fixture.project = await createTestProject(fixture.owner, "s4-monitor-ui");
  fixture.client = projectApi(fixture.owner);
  [fixture.editor, fixture.viewer, fixture.snapshot] = await Promise.all([
    addProjectMember(fixture.project, "EDITOR", "s4-monitor-editor"),
    addProjectMember(fixture.project, "VIEWER", "s4-monitor-viewer"),
    ingestAutomationSnapshot(fixture),
  ]);
}

export async function writeSource(fixture, content) {
  const { client, project, snapshot } = fixture;
  const route = "/projects/" + project.id + "/file-content";
  const projectResponse = await client.get("/projects/" + project.id);
  expect(projectResponse.status).toBe(200);
  const snapshotId = projectResponse.body.data.activeSnapshotId || snapshot.id;
  const current = await client.get(route).query({ snapshotId, path: sourcePath });
  expect(current.status).toBe(200);
  if (current.body.data.content === content) return;
  const { version, workspaceRevision } = current.body.data;
  const response = await client.put(route).send({
    path: sourcePath, content, snapshotId,
    expectedVersion: version, expectedWorkspaceRevision: workspaceRevision,
  });
  expect(response.status).toBe(200);
}

export async function capture(fixture, label, message, content) {
  await writeSource(fixture, content);
  const response = await fixture.client.post("/projects/" + fixture.project.id + "/snapshot-vcs/checkpoints")
    .send({ label, message, stageAll: true });
  expect(response.status).toBe(201);
}

export function editorContents(page) {
  return page.locator('[data-guide="editor-workspace"] .monaco-editor .view-lines');
}

export async function openSource(page, filename) {
  await activity(page, "Explorer");
  const tree = page.locator('[data-guide="sidebar-explorer"]');
  const parts = filename.split("/");
  for (const [index, part] of parts.entries()) {
    const item = exact(tree, part);
    if (index === parts.length - 1 || !(await exact(tree, parts[index + 1]).isVisible())) {
      await click(item);
    }
  }
}

export async function observeResponse(page, path, method, action) {
  const pending = page.waitForResponse((response) =>
    endpoint(path)(new URL(response.url())) && response.request().method() === method, timeout);
  if (!action) return pending;
  const [response] = await Promise.all([pending, action()]);
  return response;
}

export async function toast(page, title, message) {
  const statuses = page.getByRole("status");
  const status = statuses.filter({ has: exact(page, title) });
  await expect(exact(status, message)).toBeVisible(timeout);
}

export async function notificationPeer(page, userId) {
  let subscribed;
  const ready = new Promise((resolve) => { subscribed = resolve; });
  await page.routeWebSocket("**/socket.io/**", (socket) => {
    socket.send("0" + JSON.stringify({
      sid: "s4-engine", upgrades: [], pingInterval: 25000, pingTimeout: 20000,
      maxPayload: 1000000,
    }));
    socket.onMessage((data) => {
      const packet = String(data);
      if (packet.startsWith("40")) socket.send('40{"sid":"s4-notifications"}');
      if (packet === "42" + JSON.stringify(["subscribe_notifications", userId])) subscribed(socket);
    });
  });
  return {
    async deliver(notification) {
      let timer;
      try {
        const socket = await Promise.race([
          ready,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("Notification socket did not subscribe")), timeout.timeout);
          }),
        ]);
        socket.send("42" + JSON.stringify(["notification", notification]));
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
