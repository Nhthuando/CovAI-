import { expect } from "@playwright/test";
import { createTestProject, createTestUser, deleteTestProject } from "../../helpers/fixtures.mjs";
import { projectApi } from "../../helpers/project.mjs";
import { dismissTours, test, uiLogin } from "../../helpers/ui.mjs";

const title = "Projects Portfolio";
const checkout = "checkout-service";
const heading = (page) => page.getByRole("heading", { level: 1, name: title, exact: true });
const directory = (page) => page.locator("#project-directory-workspace-zone");
const card = (page, project) => directory(page).locator(`#project-card-${project.id}`);
const cards = (page) => directory(page).locator('article[id^="project-card-"]');

async function openPortfolio(page, user) {
  await dismissTours(page);
  await uiLogin(page, user.email, user.password);
  await page.waitForURL((url) => url.pathname === "/projects");
  await heading(page).waitFor({ state: "visible" });
}

async function withProjects(tag, names, exercise) {
  const user = await createTestUser(tag);
  const projects = [];
  try {
    for (const name of names) projects.push(await createTestProject(user, tag, name));
    await exercise(user, projects);
  } finally {
    const exactNames = projects.filter(({ name }) => !name.startsWith("qa-auto-"));
    await Promise.all(exactNames.map(({ id }) => deleteTestProject(user, id)));
  }
}

async function lifecycle(user, project, lifecycleStatus) {
  const response = await projectApi(user).patch(`/projects/${project.id}/status`).send({ lifecycleStatus });
  expect(response.status).toBe(200);
}

async function openAction(page, project, name) {
  const target = card(page, project);
  await target.getByRole("button", { name: "Project actions", exact: true }).click();
  await target.getByRole("button", { name, exact: true }).click();
}

async function openImport(page) {
  await page.getByRole("button", { name: "Project", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Add repository", exact: true });
  await dialog.waitFor({ state: "visible" });
  return dialog;
}

const deleteDialog = (page) => page.getByRole("dialog", { name: "Delete Project Workspace", exact: true });
const repoField = (dialog) => dialog.getByPlaceholder("https://github.com/organization/repository");
const importButton = (dialog) => dialog.locator("#url-import-btn");

async function overviewFixture(page, projects, extra = {}) {
  const origin = new URL(process.env.CLIENT_URL).origin;
  await page.route("**/api/portfolio/overview*", async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    await route.fulfill({
      status: 200,
      headers: {
        "access-control-allow-origin": origin,
        "access-control-allow-credentials": "true",
      },
      json: { data: { projects, ...extra } },
    });
  });
}

function ownerOverview(project, extra = {}) {
  return { id: project.id, name: project.name, currentUserRole: "OWNER", ...extra };
}

test("TC_PM_01 the projects page displays its portfolio heading", async ({ page }) => {
  await withProjects("pm01", [undefined], async (owner) => {
    await openPortfolio(page, owner);
    await expect(heading(page)).toHaveText(title);
  });
});

test("TC_PM_02 importing express shows the processing notification", async ({ page }) => {
  const owner = await createTestUser("pm02");
  let id;
  try {
    await openPortfolio(page, owner);
    const dialog = await openImport(page);
    await repoField(dialog).fill("https://github.com/expressjs/express");
    const [created] = await Promise.all([
      page.waitForResponse((response) => response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/api/projects"),
      importButton(dialog).click(),
    ]);
    id = (await created.json()).data?.id;
    await expect(page.getByText('"express" is being imported. Track progress in Job Queue.', {
      exact: true,
    })).toBeVisible({ timeout: 45_000 });
  } finally {
    if (id) await deleteTestProject(owner, id);
  }
});

test("TC_PM_03 a non-GitHub URL disables Import", async ({ page }) => {
  const user = await createTestUser("pm03");
  await openPortfolio(page, user);
  const dialog = await openImport(page);
  await repoField(dialog).fill("https://example.com/acme/checkout-service");
  await expect(importButton(dialog)).toBeDisabled();
});

test("TC_PM_06 saving Doing displays the project badge", async ({ page }) => {
  await withProjects("pm06", [checkout], async (owner, [project]) => {
    await openPortfolio(page, owner);
    await openAction(page, project, "Project settings");
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("radio", { name: /^Doing\b/ }).click();
    await dialog.getByRole("button", { name: "Save changes", exact: true }).click();

    await expect(card(page, project).getByText("Doing", { exact: true })).toBeVisible();
  });
});

test("TC_PM_07 pinning a project persists after reload", async ({ page }) => {
  await withProjects("pm07", [checkout], async (owner, [project]) => {
    await openPortfolio(page, owner);
    const [response] = await Promise.all([
      page.waitForResponse((result) => result.request().method() === "PATCH" &&
        new URL(result.url()).pathname === `/api/projects/${project.id}/status`),
      card(page, project).getByRole("button", { name: "Pin project", exact: true }).click(),
    ]);
    expect(response.ok()).toBe(true);
    await page.reload();

    await expect(card(page, project).getByRole("button", { name: "Unpin project", exact: true })).toBeVisible();
  });
});

test("TC_PM_08 deleting a project removes the card from the directory", async ({ page }) => {
  await withProjects("pm08", [checkout], async (owner, [project]) => {
    await openPortfolio(page, owner);
    await openAction(page, project, "Delete workspace");
    await deleteDialog(page).getByRole("button", { name: "Delete Permanently", exact: true }).click();

    await expect(card(page, project)).toHaveCount(0);
  });
});

test("TC_PM_09 cancelling deletion closes the confirmation dialog", async ({ page }) => {
  await withProjects("pm09", [undefined], async (owner, [project]) => {
    await openPortfolio(page, owner);
    await openAction(page, project, "Delete workspace");
    const dialog = deleteDialog(page);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();

    await expect(dialog).toBeHidden();
  });
});

test("TC_PM_10 directory search matches name, branch, snapshot ID, and framework", async ({ page }) => {
  await withProjects("pm10", [checkout, "billing-worker"], async (owner, [cart, billing]) => {
    await overviewFixture(page, [
      ownerOverview(cart, { branch: "release/cart", snapshotId: "snap-cart-001", frameworks: ["Jest"] }),
      ownerOverview(billing, { branch: "main", snapshotId: "snap-bill-001", frameworks: ["Vitest"] }),
    ]);
    await openPortfolio(page, owner);
    await expect(cards(page)).toHaveCount(2);
    const field = directory(page).getByPlaceholder("Search projects...");
    for (const query of ["CHECKOUT", "release/cart", "snap-cart", "Jest"]) {
      await field.fill(query);
      await expect(cards(page)).toHaveCount(1);
      await expect(card(page, cart)).toBeVisible();
    }
  });
});

test("TC_PM_11 Doing lifecycle filter displays only the matching project", async ({ page }) => {
  await withProjects("pm11", [checkout, undefined], async (owner, [project]) => {
    await lifecycle(owner, project, "DOING");
    await openPortfolio(page, owner);
    await expect(cards(page)).toHaveCount(2);
    await directory(page).getByRole("combobox", { name: "Filter by lifecycle state" })
      .selectOption({ label: "Doing (KPI Scope) (1)" });

    await expect(cards(page)).toHaveCount(1);
    await expect(card(page, project)).toBeVisible();
  });
});

test("TC_PM_12 sorting by ascending name reorders the project cards", async ({ page }) => {
  await withProjects("pm12", ["Zebra API", "Alpha API"], async (owner, [zebra, alpha]) => {
    await openPortfolio(page, owner);
    await expect(cards(page)).toHaveCount(2);
    await directory(page).getByRole("combobox", { name: "Sort projects" }).selectOption("name-asc");

    await expect(cards(page).nth(0)).toHaveAttribute("id", `project-card-${alpha.id}`);
    await expect(cards(page).nth(1)).toHaveAttribute("id", `project-card-${zebra.id}`);
  });
});

test("TC_PM_13 CSV and JSON portfolio downloads have the selected extension", async ({ page }) => {
  await withProjects("pm13", [undefined], async (owner, [project]) => {
    await lifecycle(owner, project, "DOING");
    await openPortfolio(page, owner);

    for (const [format, label, ext] of [
      ["CSV Spreadsheet", "Download CSV", ".csv"],
      ["JSON Data", "Download JSON", ".json"],
    ]) {
      await page.getByRole("button", { name: "Export PDF", exact: true }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("radio", { name: /Active KPI Scope \(Doing only\)/ }).click();
      await dialog.getByRole("button", { name: new RegExp(format) }).click();
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        dialog.getByRole("button", { name: label, exact: true }).click(),
      ]);
      expect(download.suggestedFilename().endsWith(ext)).toBe(true);
      await dialog.waitFor({ state: "hidden" });
    }
  });
});

test("TC_PM_14 refreshing portfolio metrics displays the success notification", async ({ page }) => {
  await withProjects("pm14", [undefined], async (owner) => {
    await openPortfolio(page, owner);
    await Promise.all([
      page.waitForRequest((request) => {
        const url = new URL(request.url());
        return request.method() === "GET" && url.pathname === "/api/portfolio/overview" &&
          url.searchParams.get("refresh") === "true";
      }),
      page.getByRole("button", { name: "Refresh portfolio metrics", exact: true }).click(),
    ]);

    await expect(page.getByText("Portfolio metrics updated.", { exact: true })).toBeVisible();
  });
});

test("TC_PM_15 selecting the risk point highlights the corresponding card", async ({ page }) => {
  await withProjects("pm15", [checkout], async (owner, [project]) => {
    await lifecycle(owner, project, "DOING");
    await overviewFixture(page, [ownerOverview(project, {
      lifecycleStatus: "DOING",
      gateStatus: "HEALTHY",
      healthScore: 90,
      unifiedCoveragePct: 85,
      passRatePct: 94,
      pillars: { unit: { coveragePct: 85, totalTests: 18, passedTests: 17 } },
    })]);
    await openPortfolio(page, owner);
    const chart = page.getByRole("heading", { name: "Risk Quadrant", exact: true }).locator("xpath=../..");
    const point = chart.locator("svg").getByText(checkout, { exact: true }).locator("xpath=..");
    await point.locator('circle[r="5"]').click();

    await expect(card(page, project)).toHaveClass(/(?:^|\s)ring-2(?:\s|$)/);
  });
});

test("TC_PM_16 fixing a zero-test issue opens the project's unit coverage", async ({ page }) => {
  await withProjects("pm16", [checkout], async (owner, [project]) => {
    await lifecycle(owner, project, "DOING");
    const issue = `Zero test suites executed for ${project.name}`;
    await overviewFixture(page, [ownerOverview(project, { lifecycleStatus: "DOING", gateStatus: "UNTESTED" })], {
      attentionQueue: [{
        id: `issue-${project.id}`, projectId: project.id, projectName: project.name, title: issue,
        severity: "MEDIUM", category: "zero-test", pillar: "unit", targetPillar: "unit", targetFocus: {},
      }],
    });
    await openPortfolio(page, owner);
    await page.getByRole("combobox", { name: "Filter attention queue" }).selectOption({ label: "Zero-Test Gaps" });
    await page.getByText(issue, { exact: true }).locator("xpath=../..")
      .getByRole("button", { name: /^Fix/ }).click();

    await expect(page).toHaveURL((url) => url.pathname + url.search ===
      `/main-editor?projectId=${project.id}&tab=coverage&coverageType=unit`);
  });
});

test("TC_PM_17 inspecting a test run opens its project and event heading", async ({ page }) => {
  await withProjects("pm17", [checkout], async (owner, [project]) => {
    await overviewFixture(page, [ownerOverview(project)], {
      activityFeed: [{
        id: "run-pm17",
        runId: "run-pm17",
        projectId: project.id,
        projectName: project.name,
        snapshotId: "snapshot-pm17",
        type: "TEST_EXECUTION",
        pillar: "unit",
        outcome: "SUCCESS",
        duration: "1.2s",
        durationMs: 1200,
        coverageDelta: "84%",
        timestamp: new Date().toISOString(),
        summary: "Project test execution completed.",
      }],
    });
    await openPortfolio(page, owner);
    await page.locator("#portfolio-activity-and-infra-zone")
      .getByRole("button", { name: "Inspect", exact: true })
      .click();

    const drawer = page.getByRole("dialog");
    await expect(drawer).toBeVisible();
    await expect(drawer.getByRole("heading", {
      name: `${project.name} • TEST_EXECUTION`,
      exact: true,
    })).toBeVisible();
  });
});

test("TC_PM_18 Analyze with AI selects the target project in the assistant", async ({ page }) => {
  await withProjects("pm18", [checkout, undefined], async (owner, [project]) => {
    await openPortfolio(page, owner);
    await openAction(page, project, "Analyze with AI");

    const select = page.getByRole("combobox", { name: "Select project for AI Assistant", exact: true });
    await expect(select).toBeVisible();
    await expect(select).toHaveValue(project.id);
  });
});

test("TC_PM_19 clicking a project name opens its dashboard overview", async ({ page }) => {
  await withProjects("pm19", [undefined], async (owner, [project]) => {
    await openPortfolio(page, owner);
    await card(page, project).getByRole("button", { name: project.name, exact: true }).click();

    await expect(page).toHaveURL((url) => url.pathname + url.search ===
      `/main-editor?projectId=${project.id}&tab=overview`);
  });
});
