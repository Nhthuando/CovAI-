import { expect } from "@playwright/test";
import { zipFiles } from "../../helpers/archive.mjs";
import { createTestUser } from "../../helpers/fixtures.mjs";
import { dismissTours, test, uiLogin } from "../../helpers/ui.mjs";
import { cleanupProject, withProject } from "../project-fixtures.mjs";

test.describe.configure({ timeout: 180_000 });

const parsePath = "src/parse.js";
const parseFiles = {
  "package.json": '{"name":"s2-parse","version":"1.0.0"}',
  [parsePath]: "function parse(x) { return x; }",
};
const levels = [["Integration Test", "integration"], ["System Test", "system"], ["Unit Test", "unit"]];
const samePath = (path) => (url) => url.pathname === `/api${path}`;
const ok = (data) => ({ json: { success: true, data } });

async function signIn(page, user) {
  await dismissTours(page);
  await uiLogin(page, user.email, user.password);
  await expect(page).toHaveURL(/\/projects(?:\?|$)/);
}

async function openEditor(page, user, project, snapshot) {
  await signIn(page, user);
  await page.goto(`/main-editor?projectId=${project.id}&snapshotId=${snapshot.id}&tab=explorer`);
}

function levelTab(page, name) {
  return page.getByRole("tablist", { name: "Coverage Test Levels" }).getByRole("tab", { name, exact: true });
}

function unitSummary(snapshot) {
  return (url) => samePath(`/coverage/${snapshot.id}/summary`)(url) && url.searchParams.get("type") === "unit";
}

const unitFixture = (lines = 78.5) => ({
  hasRun: true, coverage: { statements: 92.4, branches: 70.2, functions: 80.3, lines },
});

function coverageCard(page) {
  return page.getByText("Unit code coverage", { exact: true }).locator("../../..");
}

async function holdResponse(page, matcher, method, respond, forward = false) {
  let start;
  let release;
  const started = new Promise((resolve) => { start = resolve; });
  const released = new Promise((resolve) => { release = resolve; });
  await page.route(matcher, async (route) => {
    if (route.request().method() !== method) return route.fallback();
    start(route.request());
    const [, response] = await Promise.all([released, forward ? route.fetch() : null]);
    await respond(route, response);
  });
  return { started, release };
}

async function unitMatrixFixture(page, snapshot, files, functions = []) {
  await page.route(unitSummary(snapshot), (route) => route.fulfill(ok(unitFixture())));
  for (const [endpoint, data] of [
    ["files", { files }],
    ["functions", { functions }],
    ["test-suites", { testSuites: [] }],
  ]) {
    await page.route(
      (url) => samePath(`/coverage/${snapshot.id}/${endpoint}`)(url) && url.searchParams.get("type") === "unit",
      (route) => route.fulfill(ok(data)),
    );
  }
}

function sourceRow(page, path) {
  return page.locator('[data-guide="unit-matrix"]').getByRole("row").filter({
    has: page.getByRole("cell").getByText(path, { exact: true }),
  });
}

test("TC_CD_01 displays rounded Unit statement, branch, and function percentages and exact line percentage", async ({ page }) => {
  await withProject("cd01", parseFiles, async ({ user, project, snapshot }) => {
    await page.route(unitSummary(snapshot), (route) => route.fulfill(ok(unitFixture())));
    await openEditor(page, user, project, snapshot);
    await levelTab(page, "Unit Test").click();
    const card = coverageCard(page);
    await expect(card.getByText("S 92% · B 70% · F 80%", { exact: true })).toBeVisible();
    await expect(card.getByText("78.5%", { exact: true })).toBeVisible();
    await expect(card.getByText("lines", { exact: true })).toBeVisible();
  });
});

test("TC_CD_02 updates the URL for every coverage test level", async ({ page }) => {
  await withProject("cd02", parseFiles, async ({ user, project, snapshot }) => {
    await openEditor(page, user, project, snapshot);
    for (const [label, type] of levels) {
      await levelTab(page, label).click();
      await expect(page).toHaveURL((url) => url.pathname === "/main-editor" &&
        url.searchParams.get("tab") === "coverage" && url.searchParams.get("coverageType") === type);
    }
  });
});

test("TC_CD_03 applies line coverage colors and opacities in both themes", async ({ page }) => {
  test.setTimeout(300_000);
  await withProject("cd03", parseFiles, async ({ user, project, snapshot }) => {
    const cases = [
      [80, "--color-text", 80], [79.9, "--color-text-secondary", 70], [50, "--color-text-secondary", 70],
      [49.9, "--color-text-muted", 60], [0, "--color-text-muted", 60],
    ];
    const summary = unitSummary(snapshot);
    let lines = 80;
    await page.route(summary, (route) => route.fulfill(ok(unitFixture(lines))));
    await signIn(page, user);
    const editor = `/main-editor?projectId=${project.id}&snapshotId=${snapshot.id}&tab=coverage&coverageType=unit`;
    for (const colorScheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme });
      for (const [value, variable, opacity] of cases) {
        lines = value;
        await Promise.all([
          page.waitForResponse((response) => summary(new URL(response.url())) && response.ok()),
          page.goto(`${editor}&coverageFixture=${colorScheme}-${value}`),
        ]);
        const card = coverageCard(page);
    await expect(card.getByText(`${value.toFixed(1)}%`, { exact: true })).toBeVisible({ timeout: 20_000 });
        const fill = card.locator("div[style*='width:']");
        const expected = await fill.evaluate((node, { variable, opacity }) => {
          const reference = document.createElement("span");
          reference.style.backgroundColor = `color-mix(in oklab, var(${variable}) ${opacity}%, transparent)`;
          node.parentElement.append(reference);
          const color = getComputedStyle(reference).backgroundColor;
          reference.remove();
          return color;
        }, { variable, opacity });
    await expect(fill).toHaveCSS("background-color", expected, { timeout: 20_000 });
      }
    }
  });
});

test("TC_CD_04 disables Refresh while the Unit summary request is pending", async ({ page }) => {
  await withProject("cd04", parseFiles, async ({ user, project, snapshot }) => {
    await page.route(unitSummary(snapshot), (route) => route.fulfill(ok(unitFixture())));
    await openEditor(page, user, project, snapshot);
    await levelTab(page, "Unit Test").click();
    await expect(coverageCard(page)).toBeVisible();
    const heading = page.getByRole("heading", { name: "Unit Test Coverage", exact: true });
    const refresh = heading.locator("../..").getByRole("button", { name: "Refresh", exact: true });
    const gate = await holdResponse(page, unitSummary(snapshot), "GET", (route) => route.fulfill(ok(unitFixture())));
    try {
      await refresh.click();
      await gate.started;
      await expect(refresh).toBeDisabled();
    } finally {
      gate.release();
    }
    await expect(refresh).toBeEnabled();
  });
});

test("TC_CD_05 shows pulsing placeholders while the first Unit summary is pending", async ({ page }) => {
  await withProject("cd05", parseFiles, async ({ user, project, snapshot }) => {
    const gate = await holdResponse(page, unitSummary(snapshot), "GET", (route) => route.fulfill(ok(unitFixture())));
    try {
      await openEditor(page, user, project, snapshot);
      await levelTab(page, "Unit Test").click();
      await gate.started;
      await expect(page.locator(".animate-pulse.h-24")).toBeVisible();
      await expect(page.locator(".animate-pulse.h-64")).toBeVisible();
      await expect(coverageCard(page)).toHaveCount(0);
    } finally {
      gate.release();
    }
    await expect(coverageCard(page)).toBeVisible();
  });
});

test("TC_CD_06 filters source rows by function name and coverage status", async ({ page }) => {
  const paths = ["src/input.js", "src/value.js", "src/format.js"];
  const functions = ["parseInput", "parseValue", "format"];
  const source = Object.fromEntries(paths.map((path, index) => [path, `function ${functions[index]}(x) { return x; }`]));
  await withProject("cd06", { "package.json": parseFiles["package.json"], ...source }, async ({ user, project, snapshot }) => {
    await unitMatrixFixture(page, snapshot, paths.map((filePath, index) => ({
      filePath, linesPct: index === 1 ? 100 : 0,
    })), paths.map((filePath, index) => ({
      filePath, functionName: functions[index], hit: index === 1 ? 1 : 0,
    })));
    await openEditor(page, user, project, snapshot);
    await levelTab(page, "Unit Test").click();
    for (const path of paths) await expect(sourceRow(page, path)).toBeVisible();
    const matrix = page.locator('[data-guide="unit-matrix"]');
    await matrix.getByPlaceholder("Filter by source file, function, or test case...").fill("PARSE");
    await matrix.getByRole("button", { name: "Uncovered", exact: true }).click();
    await expect(sourceRow(page, paths[0])).toBeVisible();
    await expect(sourceRow(page, paths[1])).toHaveCount(0);
    await expect(sourceRow(page, paths[2])).toHaveCount(0);
  });
});

test("TC_CD_07 opens file analysis with the selected source path in the header", async ({ page }) => {
  await withProject("cd07", parseFiles, async ({ user, project, snapshot }) => {
    await unitMatrixFixture(page, snapshot, [{ filePath: parsePath, linesPct: 0 }]);
    await openEditor(page, user, project, snapshot);
    await levelTab(page, "Unit Test").click();
    await sourceRow(page, parsePath).getByRole("button", { name: "CFG", exact: true }).click();
    const header = page.getByRole("heading", { name: "Unit Logic & Control-Flow Analysis", exact: true }).locator("..");
    await expect(header.getByText(parsePath, { exact: true })).toBeVisible();
  });
});

test("TC_CD_08 opens the Project Job Queue from every test level", async ({ page }) => {
  await withProject("cd08", parseFiles, async ({ user, project, snapshot }) => {
    await openEditor(page, user, project, snapshot);
    for (const [name] of [levels[2], levels[0], levels[1]]) {
      await levelTab(page, name).click();
      await page.getByRole("button", { name: "Open unified project Job Queue", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Project Job Queue", exact: true });
      await expect(dialog.getByRole("heading", { name: "Project Job Queue", exact: true })).toBeVisible();
      await dialog.getByRole("button", { name: "Close Job Queue", exact: true }).click();
      await expect(dialog).toBeHidden();
    }
  });
});

test("TC_CD_09 renders the System Test job progress on the run button", async ({ page }) => {
  const specPath = "tests/e2e/parse.spec.js";
  const files = {
    ...parseFiles,
    "package.json": '{"name":"s2-parse","version":"1.0.0","devDependencies":{"@playwright/test":"1.48.0"}}',
    "playwright.config.js": 'module.exports = { testDir: "./tests/e2e" };',
    [specPath]: 'const { test, expect } = require("@playwright/test"); test("parse", () => expect(1).toBe(1));',
  };
  await withProject("cd09", files, async ({ user, project, snapshot }) => {
    const jobId = `system-fixture-${snapshot.id}`;
    const base = `/coverage/${snapshot.id}/system`;
    for (const [path, data] of [
      [`/projects/${project.id}/system-test/frameworks`, {
        totalFilesCount: 1,
        frameworks: [{
          name: "playwright",
          testFileCount: 1,
          testFiles: [{ filePath: specPath, fullStackCompatible: true }],
        }],
      }],
      [`${base}/setup`, { ready: true, issues: [] }],
      [`${base}/capabilities`, { enabled: false, coverageEnabled: false }],
      [`${base}/run`, { jobId }],
    ]) {
      await page.route(samePath(path), (route) => route.fulfill(ok(data)));
    }
    const jobPath = samePath(`/job/${jobId}`);
    await page.route(jobPath, (route) => route.fulfill({
      json: { job: { id: jobId, status: "RUNNING", progress: 42, logs: [] } },
    }));
    await openEditor(page, user, project, snapshot);
    await levelTab(page, "System Test").click();
    const run = page.locator('button[data-guide="sys-run"]');
    await Promise.all([
      page.waitForResponse((response) => jobPath(new URL(response.url())) && response.ok()),
      run.click(),
    ]);
    await expect(run).toHaveText("Running (42%)...");
  });
});

test("TC_CD_10 shows the pending import label during a local archive upload", async ({ page }) => {
  test.setTimeout(300_000);
  const user = await createTestUser("cd10");
  await signIn(page, user);
  await page.getByRole("button", { name: "Project", exact: true }).click();
  const chooseFile = page.locator("#browse-files-btn");
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), chooseFile.click()]);
  await chooser.setFiles({ name: "s2-parse.zip", mimeType: "application/zip", buffer: zipFiles(parseFiles) });
  const uploadPath = (url) => /^\/api\/projects\/[^/]+\/upload-zip$/.test(url.pathname);
  const gate = await holdResponse(page, uploadPath, "POST", (route, response) => route.fulfill({ response }), true);
  let projectId;
  let completed;
  try {
    const submit = page.getByRole("button", { name: "Import archive", exact: true });
    await submit.click();
    const request = await gate.started;
    projectId = new URL(request.url()).pathname.split("/")[3];
    completed = page.waitForResponse((response) => response.request() === request);
    await expect(page.getByRole("button", { name: "Extracting & ingesting...", exact: true })).toBeVisible();
  } finally {
    gate.release();
    if (completed) await completed.catch(() => {});
    if (projectId) await cleanupProject(user, projectId);
  }
});

// MANUAL: Set S2_PUBLIC_FIXTURE_REPO_URL to a dedicated public JavaScript GitHub fixture repository, or import that URL from Projects and verify the Import queued message.
test("TC_CD_11 shows Import queued for the configured public fixture repository", async ({ page }) => {
  test.setTimeout(300_000);
  const url = process.env.S2_PUBLIC_FIXTURE_REPO_URL;
  test.skip(!url, "A dedicated public JavaScript GitHub fixture URL is required");
  const user = await createTestUser("cd11");
  await signIn(page, user);
  await page.getByRole("button", { name: "Project", exact: true }).click();
  const input = page.getByPlaceholder("https://github.com/organization/repository", { exact: true });
  await input.fill(url);
  let projectId;
  page.on("response", async (response) => {
    if (response.status() === 201 && response.request().method() === "POST" &&
        samePath("/projects")(new URL(response.url()))) {
      projectId = (await response.json()).data.id;
    }
  });
  try {
    await page.getByRole("button", { name: "Import", exact: true }).click();
    await expect(page.getByText("Import queued", { exact: true })).toBeVisible({ timeout: 30_000 });
  } finally {
    if (projectId) await cleanupProject(user, projectId);
  }
});

test("TC_CD_17 shows the covered line count in the expanded source row", async ({ page }) => {
  const source = "function parse(x) {\n  const value = Number(x);\n  return value;\n}";
  await withProject("cd17", { ...parseFiles, [parsePath]: source }, async ({ user, project, snapshot }) => {
    await unitMatrixFixture(page, snapshot, [{ filePath: parsePath, linesPct: 75, linesCovered: 3, linesTotal: 4 }]);
    await openEditor(page, user, project, snapshot);
    await levelTab(page, "Unit Test").click();
    const row = sourceRow(page, parsePath);
    await row.getByRole("cell").first().getByRole("button").click();
    await expect(row.locator("xpath=following-sibling::tr[1]").getByText("3/4 (75.0%)", { exact: true })).toBeVisible();
  });
});

const funcsHeading = "Functions in file";

function cfgRecord(filePath, functionName, { startLine = 1, nodes, edges } = {}) {
  return {
    filePath, functionName, startLine, endLine: startLine,
    graphJson: JSON.stringify({
      nodes: nodes ?? [{ id: "start", type: "start", line: startLine }, { id: "return", type: "return", line: startLine }],
      edges: edges ?? [{ from: "start", to: "return", label: null }],
    }),
  };
}

const branching = cfgRecord(parsePath, "pick", {
  nodes: [
    { id: "start", type: "start", line: 1 }, { id: "condition", type: "condition", line: 1 },
    { id: "returnA", type: "return", line: 1 }, { id: "returnB", type: "return", line: 1 },
  ],
  edges: [
    { from: "start", to: "condition", label: null },
    { from: "condition", to: "returnA", label: "true" },
    { from: "condition", to: "returnB", label: "false" },
  ],
});

async function stubCfg(page, project, snapshot, graphs, complexities = []) {
  const base = `/projects/${project.id}`;
  for (const [endpoint, data] of [["cfg", graphs], ["cc", complexities]]) {
    await page.route(
      (url) => samePath(`${base}/${endpoint}`)(url) && url.searchParams.get("snapshotId") === snapshot.id,
      (route) => route.fulfill(ok(data)),
    );
  }
}

async function openLogicAnalysis(page, user, project, snapshot) {
  await openEditor(page, user, project, snapshot);
  await page.locator("#activity-logic-analysis").click();
  const cfg = page.locator('[data-guide="cfg-calculator"]');
  await expect(cfg).toBeVisible();
  return cfg;
}

async function selectGraphFunction(cfg, functionName) {
  await expect(cfg.getByText(funcsHeading, { exact: true })).toBeVisible();
  await cfg.locator('[data-no-pan="true"]').getByText(`${functionName}()`, { exact: true }).click();
}

test("TC_CFGUI_01 opens Logic Analysis at Functions in file", async ({ page }) => {
  await withProject("cfgui01", parseFiles, async ({ user, project, snapshot }) => {
    await stubCfg(page, project, snapshot, [cfgRecord(parsePath, "parse")]);
    const cfg = await openLogicAnalysis(page, user, project, snapshot);
    await expect(cfg.getByText(funcsHeading, { exact: true })).toBeVisible();
  });
});

test("TC_CFGUI_02 selects the file after building CFG and complexity", async ({ page }) => {
  test.setTimeout(300_000);
  await withProject("cfgui02", parseFiles, async ({ user, project, snapshot }) => {
    const cfg = await openLogicAnalysis(page, user, project, snapshot);
    await expect(cfg.getByText("No CFG data available", { exact: true })).toBeVisible();
    await cfg.getByRole("button", { name: "Build CFG & CC", exact: true }).click();
    await expect(cfg.getByRole("combobox")).toHaveValue(parsePath, { timeout: 180_000 });
  });
});

test("TC_CFGUI_03 rebuilds the current snapshot after an initial CFG request fails", async ({ page }) => {
  test.setTimeout(300_000);
  await withProject("cfgui03", parseFiles, async ({ user, project, snapshot }) => {
    await page.route(samePath(`/projects/${project.id}/cfg`), async (route) => {
      await route.fulfill({ status: 500, json: { message: "CFG unavailable" } });
    }, { times: 1 });
    const cfg = await openLogicAnalysis(page, user, project, snapshot);
    const [request] = await Promise.all([
      page.waitForRequest((request) => request.method() === "POST" &&
        samePath(`/projects/${project.id}/cfg/build`)(new URL(request.url()))),
      cfg.getByRole("button", { name: "Rebuild CFG", exact: true }).click(),
    ]);
    expect(request.postDataJSON()).toEqual({ snapshotId: snapshot.id });
  });
});

test("TC_CFGUI_04 switches from a selected function to the new file graph", async ({ page }) => {
  const formatPath = "src/format.js";
  await withProject("cfgui04", { ...parseFiles, [formatPath]: "function format(x) { return x; }" }, async ({ user, project, snapshot }) => {
    await stubCfg(page, project, snapshot, [cfgRecord(parsePath, "parse"), cfgRecord(formatPath, "format")]);
    const cfg = await openLogicAnalysis(page, user, project, snapshot);
    const selector = cfg.getByRole("combobox");
    await selector.selectOption(parsePath);
    await selectGraphFunction(cfg, "parse");
    await expect(cfg.getByText("Control flow graph", { exact: true })).toBeVisible();
    await selector.selectOption(formatPath);
    await expect(selector).toHaveValue(formatPath);
    await expect(cfg.getByText(funcsHeading, { exact: true })).toBeVisible();
    await expect(cfg.locator('[data-no-pan="true"]').getByText("format()", { exact: true })).toBeVisible();
  });
});

async function withComplexityFixture(page, tag, values, run) {
  const source = values.map((value) => `function cc${value}() { return ${value}; }`).join("\n");
  await withProject(tag, { ...parseFiles, [parsePath]: source }, async ({ user, project, snapshot }) => {
    const rows = values.map((value) => ({ filePath: parsePath, functionName: `cc${value}`, value }));
    await stubCfg(page, project, snapshot, rows.map(({ filePath, functionName }, index) =>
      cfgRecord(filePath, functionName, { startLine: index + 1 }),
    ), rows);
    await run(await openLogicAnalysis(page, user, project, snapshot));
  });
}

test("TC_CFGUI_05 shows the complexity status at each risk boundary", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const cases = [
    [4, "Low Complexity (Low Risk)"], [5, "Moderate Complexity (Moderate Risk)"],
    [10, "Moderate Complexity (Moderate Risk)"], [11, "High Complexity (High Risk)"],
    [20, "High Complexity (High Risk)"], [21, "Critical Complexity (Very High Risk)"],
  ];
  await withComplexityFixture(page, "cfgui05", cases.map(([value]) => value), async (cfg) => {
    for (const [index, [value, status]] of cases.entries()) {
      if (index > 0) await cfg.getByRole("button", { name: "Back", exact: true }).click();
      await selectGraphFunction(cfg, `cc${value}`);
      await expect(cfg.getByText(status, { exact: true })).toBeVisible();
    }
  });
});

test("TC_CFGUI_06 groups high and critical values in the file distribution", async ({ page }) => {
  await withComplexityFixture(page, "cfgui06", [4, 5, 11, 21], async (cfg) => {
    await cfg.getByRole("combobox").selectOption(parsePath);
    const distribution = cfg.getByText("Complexity distribution", { exact: true }).locator("../../..");
    for (const label of ["Low (1)", "Mod (1)", "High (2)"]) {
      await expect(distribution.getByText(label, { exact: true })).toBeVisible();
    }
  });
});

test("TC_CFGUI_07 updates and clamps the graph zoom readout", async ({ page }) => {
  await withProject("cfgui07", parseFiles, async ({ user, project, snapshot }) => {
    await stubCfg(page, project, snapshot, [cfgRecord(parsePath, "parse")]);
    const cfg = await openLogicAnalysis(page, user, project, snapshot);
    await selectGraphFunction(cfg, "parse");
    const zoomIn = cfg.getByTitle("Zoom In", { exact: true });
    const zoomOut = cfg.getByTitle("Zoom Out", { exact: true });
    const zoom = zoomIn.locator("..").locator("span").filter({ hasText: /^\d+%$/ });
    await expect(zoom).toHaveText("100%");
    await zoomIn.click();
    await expect(zoom).toHaveText("115%");
    for (let click = 0; click < 7; click++) await zoomOut.click();
    await expect(zoom).toHaveText("20%");
    for (let click = 0; click < 20; click++) await zoomIn.click();
    await expect(zoom).toHaveText("300%");
  });
});

async function withBranchingGraph(page, tag, run) {
  await withProject(tag, { ...parseFiles, [parsePath]: "function pick(ok) { if (ok) return 1; return 0; }" }, async ({ user, project, snapshot }) => {
    await stubCfg(page, project, snapshot, [branching], [{ filePath: parsePath, functionName: "pick", value: 2 }]);
    const cfg = await openLogicAnalysis(page, user, project, snapshot);
    await selectGraphFunction(cfg, "pick");
    await run(cfg);
  });
}

test("TC_CFGUI_08 describes the two execution branches of a decision node", async ({ page }) => {
  await withBranchingGraph(page, "cfgui08", async (cfg) => {
    await cfg.locator('[data-no-pan="true"]').getByText("condition", { exact: true }).click();
    await expect(cfg.getByText(
      "Branching node: Evaluates predicate condition and creates 2 alternative execution branches (+1 McCabe Complexity).",
      { exact: true },
    )).toBeVisible();
  });
});

test("TC_CFGUI_09 includes the virtual exit in the graph equation", async ({ page }) => {
  await withBranchingGraph(page, "cfgui09", async (cfg) => {
    const formula = cfg.getByText("Graph formula", { exact: true }).locator("../../..");
    const equation = formula.getByText("(E)", { exact: true }).locator("..");
    await expect(equation.locator(":scope > span")).toHaveText(["2", "=", "5", "(E)", "-", "5", "(N)", "+", "2", "(P)"]);
  });
});

test("TC_CFGUI_10 shows the empty canvas for a start-only graph", async ({ page }) => {
  await withProject("cfgui10", { ...parseFiles, [parsePath]: "function noop() {}" }, async ({ user, project, snapshot }) => {
    const noop = cfgRecord(parsePath, "noop", { nodes: [{ id: "start", type: "start", line: 1 }], edges: [] });
    await stubCfg(page, project, snapshot, [noop]);
    const cfg = await openLogicAnalysis(page, user, project, snapshot);
    await selectGraphFunction(cfg, "noop");
    await expect(cfg.getByText("No graph nodes found", { exact: true })).toBeVisible();
  });
});

test("TC_CFGUI_11 opens the selected source in Monaco at line 20", async ({ page }) => {
  const source = "\n".repeat(19) + parseFiles[parsePath];
  await withProject("cfgui11", { ...parseFiles, [parsePath]: source }, async ({ user, project, snapshot }) => {
    await stubCfg(page, project, snapshot, [cfgRecord(parsePath, "parse", { startLine: 20 })]);
    const cfg = await openLogicAnalysis(page, user, project, snapshot);
    await selectGraphFunction(cfg, "parse");
    await cfg.getByTitle("Open this function in Monaco Editor", { exact: true }).click();
    await expect(page).toHaveURL((url) => url.searchParams.get("tab") === "explorer");
    const editor = page.locator(".monaco-editor.focused");
    await expect(editor.locator(".view-lines")).toContainText("function parse");
    await expect(editor.locator(".line-numbers.active-line-number")).toHaveText("20");
  });
});
