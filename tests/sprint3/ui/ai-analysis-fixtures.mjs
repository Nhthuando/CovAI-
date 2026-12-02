import { expect } from "@playwright/test";
import { withProject } from "../../helpers/project-fixtures.mjs";
import { ok, openTestWorkspace, samePath } from "./workspace.mjs";

export const timeout = { timeout: 20_000 };
export const baseline = "test('baseline', () => expect(1).toBe(1));";
export const reply = "Line coverage measures which executable lines the tests run.";
export const totals = ["total", "tax", "cart"];
export const fileFor = (name) => "src/" + name + ".test.js";
export const chatMessage = "Explain line coverage.";
export const unitPackage = '{"name":"qa-analysis-panel","version":"1.0.0","devDependencies":{"jest":"29.7.0","vitest":"2.1.0"}}';
export const sourceFiles = (names) => Object.fromEntries(names.map((name) =>
  ["src/" + name + ".js", "module.exports = (value) => value + 1;"]));

export async function click(locator) {
  await expect(locator).toBeEnabled(timeout);
  await locator.click();
}

export async function chatWorkspace(page, tag, options, run) {
  const names = options.names || ["utils"];
  const files = {
    "package.json": unitPackage, ...sourceFiles(names),
    ...(options.existing ? { [fileFor("total")]: baseline } : {}),
  };
  return withProject(tag, files, async (fixture) => {
    const { project, snapshot } = fixture;
    const path = "/projects/" + project.id;
    await page.route(samePath(path + "/chat"), (route) => route.fulfill(ok({ reply })));

    let sessions = options.sessions || [];
    if (options.sessions) {
      await page.route(samePath(path + "/chat/sessions"), (route) => route.fulfill(ok(sessions)));
      for (const session of sessions) {
        await page.route(samePath(path + "/chat/sessions/" + session.id), (route) => {
          const request = route.request();
          if (request.method() === "PATCH") {
            const updated = { ...session, title: request.postDataJSON().title };
            sessions = sessions.map((item) => item.id === session.id ? updated : item);
            return route.fulfill(ok(updated));
          }
          if (request.method() === "DELETE") {
            sessions = sessions.filter((item) => item.id !== session.id);
            return route.fulfill(ok({}));
          }
          return route.fulfill(ok({ session, messages: session.messages }));
        });
      }
    }
    await page.route(samePath("/coverage/" + snapshot.id + "/suggest-testcase"), async (route) => {
      if (options.pending) await options.pending;
      const { filePath } = route.request().postDataJSON();
      const name = filePath.split("/").at(-1).replace(/\.js$/, "");
      const originalCode = options.existing ? baseline : "";
      const candidate = [
        originalCode,
        "test('" + name + " with tax', () => expect(2 + 1).toBe(3));",
        "test('" + name + " without tax', () => expect(2).toBe(2));",
      ].filter(Boolean).join("\n");
      await route.fulfill(ok({ suggestions: [{
        sourceFile: filePath, framework: "jest", targetTestFile: fileFor(name),
        originalCode, isExisting: Boolean(options.existing), fullUpdatedContent: candidate,
      }] }));
    });

    await openTestWorkspace(page, fixture, "Unit Test");
    await expect(page.getByRole("heading", { name: "Unit Test Coverage", exact: true })).toBeVisible(timeout);
    const toggle = page.locator("#covai-chatbot-toggle");
    await expect(toggle).toHaveAttribute("aria-expanded", "false", timeout);
    await click(toggle);
    await expect(toggle).toHaveAttribute("aria-expanded", "true", timeout);
    const panel = page.locator("#covai-chatbot");
    const composer = panel.getByPlaceholder("Ask COV or type @ to reference a file...");
    await expect(composer).toBeVisible(timeout);
    await expect(panel.getByRole("button", { name: "What AI knows", exact: true })).toBeEnabled(timeout);
    if (options.names) {
      await composer.fill("@src/" + names[0] + ".js");
      await expect(panel.getByText(names[0] + ".js", { exact: true })).toBeVisible(timeout);
      await composer.fill("");
    }
    return run({ ...fixture, panel, composer });
  });
}

export async function sendMessage(composer) {
  await composer.fill(chatMessage);
  await composer.press("Enter");
}

export async function openHistory(panel) {
  await click(panel.getByTitle("View chat history", { exact: true }));
  const search = panel.getByPlaceholder("Search conversations...");
  await expect(search).toBeVisible(timeout);
  return search;
}

export function savedChat(title, text) {
  const createdAt = "2026-01-02T00:00:00Z";
  return {
    id: title.toLowerCase().replaceAll(" ", "-"), title, createdAt, updatedAt: createdAt,
    messages: [{ id: "first-message", role: "user", content: text, createdAt }],
  };
}

export async function generateChanges(panel, names) {
  await click(panel.getByRole("button", { name: /Generate tests for uncovered files/ }));
  const widget = panel.getByText(names.length + " " + (names.length === 1 ? "file" : "files") + " changed",
    { exact: true });
  await expect(widget).toBeVisible(timeout);
  return widget.locator("../../..");
}

export async function reviewHeading(page) {
  const heading = page.getByText("Review, Test & Apply Candidate Unit Tests", { exact: true });
  await expect(heading).toBeVisible(timeout);
  return heading;
}
