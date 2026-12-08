import { expect } from "@playwright/test";
import { test, dismissTours, uiLogin } from "../../helpers/ui.mjs";
import { withProject } from "../../helpers/project-fixtures.mjs";
import { cypressFiles, supertestFiles, supertestSpec } from "../runner-fixtures.mjs";
import { baseline, click, fileFor, sourceFiles, timeout, unitPackage } from "./ai-analysis-fixtures.mjs";
import { ok, openTestWorkspace, samePath } from "./workspace.mjs";

test.describe.configure({ timeout: 240_000 });
const unitFiles = { "package.json": unitPackage, ...sourceFiles(["total"]), [fileFor("total")]: baseline };
const setupButton = (page) => page.locator('button[data-guide="unit-setup"]');
const runButton = (page) => page.locator('button[data-guide="unit-run"]');

async function unitWorkspace(page, tag, run, prepare) {
  await withProject(tag, unitFiles, async (fixture) => {
    const base = "/coverage/" + fixture.snapshot.id;
    await prepare?.(base);
    await openTestWorkspace(page, fixture, "Unit Test");
    await run(base, fixture);
  });
}

async function runRequest(page, path, button) {
  const match = samePath(path);
  await page.route(match, (route) => route.request().method() === "POST"
    ? route.fulfill(ok({}, 202)) : route.fallback());
  const [request] = await Promise.all([
    page.waitForRequest((request) => request.method() === "POST" && match(new URL(request.url())), { timeout: 180_000 }),
    click(button),
  ]);
  return request;
}

test("TC_MFR_01 marks the Auto per-file runner as Recommended", async ({ page }) => {
  await unitWorkspace(page, "mfr01", async () => {
    await click(setupButton(page));
    const auto = page.getByRole("button", { name: /^Auto \(Per-File\)/ });
    await expect(auto.getByText("Recommended", { exact: true })).toBeVisible(timeout);
  });
});

test("TC_MFR_02 shows the selected check on Vitest", async ({ page }) => {
  await unitWorkspace(page, "mfr02", async () => {
    await click(setupButton(page));
    await click(page.getByRole("button", { name: /^Auto \(Per-File\)/ }));
    const option = page.getByRole("button", { name: /^Vitest ESM \/ Vite/ });
    await click(option);
    await expect(option.locator("svg.lucide-check")).toBeVisible(timeout);
  });
});

test("TC_MFR_03 requests a restarted Jest coverage run", async ({ page }) => {
  await unitWorkspace(page, "mfr03", async (base) => {
    await click(setupButton(page));
    await click(page.getByRole("button", { name: /^Jest Node \/ CJS/ }));
    const setupTitle = page.getByRole("heading", { name: "Unit Test Setup & Runner Configuration", exact: true });
    await click(setupTitle.locator("../../..").getByRole("button", { name: "", exact: true }));
    const request = await runRequest(page, base + "/unit/run", runButton(page));
    expect(new URL(request.url()).searchParams.get("restart")).toBe("true");
    expect(request.postDataJSON().framework).toBe("jest");
  });
});

test("TC_MFR_04 displays the install label while the package request is pending", async ({ page }) => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  try {
    await unitWorkspace(page, "mfr04", async () => {
      try {
        const packages = page.getByRole("group", { name: "Packages reported missing by the test runner" });
        const jestPackage = packages.getByRole("checkbox", { name: "jest", exact: true });
        await expect(jestPackage).toBeEnabled(timeout);
        await jestPackage.check();
        await click(packages.getByRole("button", { name: "Install 1 & Rerun Tests", exact: true }));
        await expect(packages.getByRole("button", { name: "Installing packages…", exact: true })).toBeVisible(timeout);
      } finally {
        release();
      }
    }, async (base) => {
      await page.route(samePath(base + "/test-execution"), (route) => route.fulfill(ok({
        jest: { scenarios: [{
          title: "total works", testFile: fileFor("total"), status: "failed",
          failureMessages: ["Cannot find module 'jest' from 'src/total.test.js'"],
        }] },
      })));
      await page.route(samePath(base + "/install-dependency"), async (route) => {
        await pending;
        await route.fulfill(ok({}));
      });
    });
  } finally {
    release();
  }
});

test("TC_AW_12 sends the integration coverage POST from Run Coverage", async ({ page }) => {
  await withProject("aw12", {
    ...supertestFiles, "api/health.test.js": supertestFiles[supertestSpec].replace("../../app", "../app"),
  }, async (fixture) => {
    const base = "/coverage/" + fixture.snapshot.id + "/integration";
    // "Scan APIs" is now a queued job: stub its POST and report the endpoints as scanned afterwards.
    let scanned = false;
    await page.route(samePath(base + "/scan"), (route) => route.request().method() === "POST"
      ? route.fulfill(ok({}, 202)) : route.fallback());
    await page.route(samePath(base + "/workspace"), (route) => {
      const scanParam = new URL(route.request().url()).searchParams.get("scan") === "true";
      return route.fulfill(ok({ endpoints: [], generation: { hasScannedEndpoints: scanned || scanParam } }));
    });
    await page.route(samePath(base + "/frameworks"), (route) => route.fulfill(ok({ supertestFiles: ["api/health.test.js"] })));
    await openTestWorkspace(page, fixture, "Integration Test");
    await click(page.locator('button[data-guide="int-scan-primary"]'));
    scanned = true;
    const request = await runRequest(page, base + "/run", page.locator('button[data-guide="int-run"]'));
    expect(new URL(request.url()).pathname).toBe("/api" + base + "/run");
  });
});

test("TC_AW_13 sends Cypress in the system test run request", async ({ page }) => {
  const spec = "cypress/e2e/home.cy.js";
  await withProject("aw13", { ...cypressFiles, [spec]: 'it("home opens", () => cy.visit("/"));' }, async (fixture) => {
    const base = "/coverage/" + fixture.snapshot.id + "/system";
    const frameworks = "/projects/" + fixture.project.id + "/system-test/frameworks";
    await page.route(samePath(frameworks), (route) => route.fulfill(ok({
      totalFilesCount: 1, frameworks: [{ name: "cypress", testFileCount: 1, testFiles: [{ filePath: spec, fullStackCompatible: true }] }],
    })));
    await page.route(samePath(base + "/setup"), (route) => route.fulfill(ok({ ready: true, issues: [] })));
    await openTestWorkspace(page, fixture, "System Test");
    await click(page.getByRole("button", { name: /^Cypress(?:\s+\d+)?$/ }));
    await expect(page.getByRole("checkbox", { name: "Select " + spec, exact: true })).toBeEnabled(timeout);
    const button = page.locator('button[data-guide="sys-run"]');
    const request = await runRequest(page, base + "/run", button);
    expect(request.postDataJSON().framework).toBe("cypress");
  });
});

async function overview(page, tag, dashboard, run) {
  await withProject(tag, unitFiles, async ({ user, project, snapshot }) => {
    const path = "/coverage/" + snapshot.id + "/unified-dashboard";
    await page.route(samePath(path), (route) => route.fulfill(ok(dashboard)));
    await dismissTours(page);
    await uiLogin(page, user.email, user.password);
    await expect(page).toHaveURL(/\/projects(?:\?|$)/, timeout);
    await page.goto("/main-editor?projectId=" + project.id + "&snapshotId=" + snapshot.id + "&tab=overview");
    await run();
  });
}

test("TC_HD_04 shows one pass and one failure in Recent Test Executions", async ({ page }) => {
  await overview(page, "hd04", { history: { runs: [{
    id: "qa-jest-run", shortId: "#jest01", type: "unit", status: "failed",
    total: 2, passed: 1, failed: 1, durationMs: 150, startedAt: "2026-01-02T00:00:00Z",
  }] } }, async () => {
    await click(page.getByRole("button", { name: /^Execution History/ }));
    const table = page.getByRole("table").filter({ has: page.getByRole("columnheader", { name: "Pass / Fail", exact: true }) });
    const row = table.getByRole("row").filter({ hasText: "#jest01" });
    await expect(row.getByRole("cell", { name: "1 / 1", exact: true })).toBeVisible(timeout);
  });
});

test("TC_AW_14 displays the HIGH priority on the cart recommendation", async ({ page }) => {
  await overview(page, "aw14", { actions: { items: [{
    id: "cart-tests", pillar: "unit", title: "Fix failing cart tests", priority: "HIGH",
    targetName: "src/cart.test.js", description: "Review the failing cart assertions.",
  }] } }, async () => {
    const title = page.locator("#ud-action-alerts").getByTitle("Fix failing cart tests", { exact: true });
    const card = title.locator("..");
    await expect(card.getByText("HIGH", { exact: true })).toBeVisible(timeout);
  });
});

test("TC_AW_15 opens the Unit Test Version History drawer", async ({ page }) => {
  await unitWorkspace(page, "aw15", async () => {
    await click(page.locator('button[data-guide="unit-history"]'));
    await expect(page.getByText("Unit Test Version History (v1 / v2)", { exact: true })).toBeVisible(timeout);
  }, (base) => page.route(samePath(base + "/unit-test-versions"), (route) => route.fulfill(ok({
    files: { [fileFor("total")]: {
      v1: { content: baseline }, v2: { content: baseline + "\ntest('applied', () => expect(2).toBe(2));" },
    } },
  }))));
});
