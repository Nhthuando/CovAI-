import { expect } from "@playwright/test";
import { test } from "../../helpers/ui.mjs";
import { withProject } from "../../helpers/project-fixtures.mjs";
import { cancelRunnerJobs, playwrightFiles, playwrightSpec, supertestFiles } from "../runner-fixtures.mjs";
import { ok, openTestWorkspace, samePath } from "./workspace.mjs";

test.describe.configure({ timeout: 240_000 });

test("TC_RUN_11 Run Coverage admits an integration run with an existing Supertest suite", async ({ page }) => {
  await withProject("run11", supertestFiles, async (fixture) => {
    const base = "/coverage/" + fixture.snapshot.id + "/integration";
    const detection = page.waitForResponse((response) =>
      samePath(base + "/frameworks")(new URL(response.url())) && response.ok(), { timeout: 20_000 });
    await Promise.all([detection, openTestWorkspace(page, fixture, "Integration Test")]);
    await page.locator('button[data-guide="int-scan-primary"]').click({ timeout: 20_000 });
    const run = page.locator('button[data-guide="int-run"]').filter({ hasText: "Run Coverage" });
    await expect(run).toBeEnabled({ timeout: 20_000 });
    let response;
    try {
      [response] = await Promise.all([
        page.waitForResponse((candidate) => candidate.request().method() === "POST"
          && samePath(base + "/run")(new URL(candidate.url())), { timeout: 180_000 }),
        run.click(),
      ]);
      expect(response.status()).toBe(202);
    } finally {
      if (response) await cancelRunnerJobs(fixture.client, await response.json());
    }
  });
});

test("TC_RUN_22 switches to Live run after running the selected Full Stack scenario", async ({ page }) => {
  await withProject("run22", playwrightFiles, async (fixture) => {
    const { project, snapshot } = fixture;
    const base = "/coverage/" + snapshot.id + "/system";
    const scenario = {
      id: "health", title: "Health page opens", filePath: playwrightSpec,
      reviewState: "EXPECTED_CONFIRMED", fullStackCompatible: true,
      expected: "The health page displays a Healthy heading.", scenarioHash: "health-fixture",
    };
    const jobId = "qa-live-" + snapshot.id;
    for (const [path, data] of [
      ["/projects/" + project.id + "/system-test/frameworks", {
        totalFilesCount: 1, frameworks: [{ name: "playwright", testFileCount: 1, testFiles: [scenario] }],
      }],
      [base + "/catalog", { scenarios: [scenario] }],
      [base + "/catalog/sync", { scenarios: [scenario] }],
      [base + "/catalog/features", { features: [] }],
      [base + "/readiness", { ready: true, blockers: [] }],
      [base + "/setup", { ready: true, issues: [] }],
      [base + "/capabilities", { enabled: true, coverageEnabled: true }],
      [base + "/discovery", {}],
    ]) {
      await page.route(samePath(path), (route) => route.fulfill(ok(data)));
    }
    await page.route(samePath(base + "/assessments"), (route) =>
      route.request().method() === "POST" ? route.fulfill(ok({ jobId }, 202)) : route.fallback());
    await page.route(samePath("/job/" + jobId), (route) => route.fulfill({
      json: { job: { id: jobId, status: "RUNNING", progress: 5, logs: [] } },
    }));
    const discovery = page.waitForResponse((response) =>
      samePath("/projects/" + project.id + "/system-test/frameworks")(new URL(response.url())) && response.ok(),
    { timeout: 20_000 });
    await Promise.all([discovery, openTestWorkspace(page, fixture, "System Test")]);
    const navigation = page.getByRole("navigation", { name: "System test views" });
    await page.getByRole("button", { name: "Expand all", exact: true }).click({ timeout: 20_000 });
    const selection = page.getByRole("checkbox", { name: "Select scenario Health page opens", exact: true });
    await expect(selection).toBeEnabled({ timeout: 20_000 });
    await selection.check();
    const run = page.getByRole("button", { name: "Run selected scenarios (1)", exact: true });
    await expect(run).toBeEnabled({ timeout: 20_000 });
    await run.click();
    await expect(navigation.getByRole("button", { name: /^Live Run/ }))
      .toHaveAttribute("aria-pressed", "true", { timeout: 20_000 });
  });
});
