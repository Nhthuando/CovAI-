import { expect } from "@playwright/test";
import { createTestUser } from "../../helpers/fixtures.mjs";
import { dismissTours, test, uiLogin } from "../../helpers/ui.mjs";

async function openRepositoryDialog(page, tag) {
  const user = await createTestUser(tag);
  await dismissTours(page);
  await uiLogin(page, user.email, user.password);
  await page.waitForURL((url) => url.pathname === "/projects");
  await page.getByRole("button", { name: "Project", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Add repository" });
  await dialog.waitFor({ state: "visible" });
  return dialog;
}

function urlInput(dialog) {
  return dialog.getByPlaceholder("https://github.com/organization/repository");
}

test("TC_GH_02 malformed GitHub URLs disable Import", async ({ page }) => {
  const dialog = await openRepositoryDialog(page, "gh02");
  for (const value of ["https://gitlab.com/owner/repo", "https://github.com/", "random-text-string"]) {
    await urlInput(dialog).fill(value);
    await expect(dialog.locator("#url-import-btn")).toBeDisabled();
  }
});

test("TC_GH_03 a failed URL import deletes the project it just created", async ({ page }) => {
  const dialog = await openRepositoryDialog(page, "gh03");
  const origin = new URL(page.url()).origin;
  await page.route("**/api/github/projects/*/import-github-url", async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    await route.fulfill({
      status: 404,
      headers: {
        "access-control-allow-origin": origin,
        "access-control-allow-credentials": "true",
      },
      json: { message: "Repository not found." },
    });
  });
  await urlInput(dialog).fill("https://github.com/nonexistent-org-covai/ghost-repo");

  const [created, deleted] = await Promise.all([
    page.waitForResponse((response) => response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/projects"),
    page.waitForRequest((request) => request.method() === "DELETE" &&
      /^\/api\/projects\/[^/]+$/.test(new URL(request.url()).pathname)),
    dialog.locator("#url-import-btn").click(),
  ]);

  expect(created.status()).toBe(201);
  const { data } = await created.json();
  expect(new URL(deleted.url()).pathname).toBe(`/api/projects/${data.id}`);
  await deleted.response();
});

// MANUAL: Sign in through GitHub with a fixture account that can see covai-fixture and other-fixture, then apply the filter.
test.skip("TC_GH_04 the connected repository filter matches names case-insensitively", () => {});

// MANUAL: Sign in through GitHub with a linked token that can see the C++-only fixture repository.
test.skip("TC_GH_05 a C++-only repository has a disabled Unsupported button", () => {});

// MANUAL: Sign in through GitHub with a linked token that can import Class_Student_Management.
test.skip("TC_GH_06 a supported connected repository shows the import notification", () => {});
