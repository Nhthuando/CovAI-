import { afterEach, beforeEach, expect, jest, test } from "@jest/globals";
import fs from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { mockGemini, withWorkspace } from "../../helpers/sprint3-jest.mjs";

mockGemini();
const run = jest.fn();
const log = jest.fn().mockResolvedValue(undefined);
const startStack = jest.fn();
const startAut = jest.fn();
const databaseSetup = await import("../../../server/src/services/databaseMockTemplate.service.js");
const setupFile = jest.fn(databaseSetup.ensureSupertestDatabaseSetupFile);
jest.unstable_mockModule("../../../server/src/services/databaseMockTemplate.service.js", () => ({
  ...databaseSetup, ensureSupertestDatabaseSetupFile: setupFile,
}));
jest.unstable_mockModule("../../../server/src/services/dockerRunner.service.js", () => ({
  dockerRunner: { run }, isPsAvailable: jest.fn(),
}));
jest.unstable_mockModule("../../../server/src/services/job.service.js", () => ({ addJobLog: log }));
const { containedPath } = await import("../../../server/src/services/fullSystemConfig.service.js");
jest.unstable_mockModule("../../../server/src/services/fullSystemLifecycle.service.js", () => ({
  startFullSystem: startStack, containedPath,
}));
const autLifecycle = await import("../../../server/src/services/autLifecycle.service.js");
jest.unstable_mockModule("../../../server/src/services/autLifecycle.service.js", () => ({
  ...autLifecycle,
  prepareAutEnvironment: jest.fn(),
  resolveAvailableAutPort: jest.fn().mockResolvedValue(4173),
  runSeedDataIfPresent: jest.fn(),
  startAutServer: startAut,
}));
const { runSupertest } = await import("../../../server/src/services/supertestRunner.service.js");
const {
  ensureCypressPrerequisites, ensurePlaywrightPrerequisites, resolveProjectPlaywrightConfig,
  runSystemTests, streamPlaywrightEvents,
} = await import("../../../server/src/services/systemTestRunner.service.js");

const successfulRun = { success: true, exitCode: 0 };
const spec = "tests/api/auth.test.js";
const projectFiles = {
  "package.json": '{"name":"qa-runner","version":"1.0.0"}',
  [spec]: "test('auth', () => expect(true).toBe(true));",
};
const stalePaths = [
  "coverage/integration/test-results.json",
  "coverage/integration/runtime-evidence.json",
  ".covai-temp/runtime-evidence.json",
];
const runSpec = (root, options = {}, config = null) =>
  runSupertest("qa-supertest", root, config, [join(root, spec)], { useLiveDatabase: false, ...options });

beforeEach(() => {
  run.mockReset().mockResolvedValue(successfulRun);
  log.mockClear();
  startAut.mockReset();
  startStack.mockReset();
  setupFile.mockReset().mockImplementation(databaseSetup.ensureSupertestDatabaseSetupFile);
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

test("TC_RUN_01 returns the integration coverage directory", () =>
  withWorkspace(projectFiles, async (root) => {
    const result = await runSpec(root);
    expect(result.coverageDir).toBe(join(root, "coverage", "integration"));
  }));

test("TC_RUN_02 rejects empty and non-array Supertest file lists", () =>
  withWorkspace({}, async (root) => {
    for (const [files, statusCode, message] of [
      [[], 422, "No Supertest test files were supplied"],
      ["not-an-array", 400, "supertestFiles must be an array"],
    ]) {
      await expect(runSupertest("qa-supertest", root, null, files))
        .rejects.toMatchObject({ name: "ServiceError", statusCode, message });
    }
  }));

test("TC_RUN_03 rejects a Supertest path outside the project", () =>
  withWorkspace({ "app/package.json": "{}", "fixtures/sample.test.js": "" }, async (parent) => {
    const fixturePath = join(parent, "fixtures", "sample.test.js");
    await expect(runSupertest("qa-supertest", join(parent, "app"), null, [fixturePath])).rejects.toMatchObject({
      name: "ServiceError", statusCode: 400, message: "Supertest file is outside the project root: " + fixturePath,
    });
  }));

test("TC_RUN_04 removes all stale result and evidence files before running", () =>
  withWorkspace({ ...projectFiles, ...Object.fromEntries(stalePaths.map((file) => [file, "{}"])) }, async (root) => {
    let observed;
    run.mockImplementationOnce(async () => {
      observed = stalePaths.filter((file) => fs.existsSync(join(root, file)));
      return successfulRun;
    });
    await runSpec(root);
    expect(observed).toEqual([]);
  }));

test("TC_RUN_05 passes the normalized setup file path to Jest", () =>
  withWorkspace({ ...projectFiles, ".covai-temp/setup.cjs": "" }, async (root) => {
    const absolutePath = join(root, ".covai-temp", "setup.cjs");
    setupFile.mockReturnValue({ absolutePath, relativePath: ".covai-temp/setup.cjs" });
    await runSpec(root);
    const quote = process.platform === "win32" ? '"' : "'";
    expect(run.mock.lastCall[0].command)
      .toContain("--setupFilesAfterEnv=" + quote + absolutePath.replaceAll("\\", "/") + quote);
  }));

test("TC_RUN_06 logs that the client Jest config was ignored", () =>
  withWorkspace({
    ...projectFiles, "client/jest.config.js": 'module.exports = { testEnvironment: "jsdom" };',
  }, async (root) => {
    await runSpec(root, {}, join(root, "client", "jest.config.js"));
    expect(log.mock.calls.map(([, , message]) => message)).toContain(
      "[SUPERTEST] Ignored client-side Jest config (client/jest.config.js) for server integration tests. Running with default Node test environment.",
    );
  }));

test("TC_RUN_07 quotes the requested test name for the current shell", () =>
  withWorkspace(projectFiles, async (root) => {
    const testNamePattern = "POST /api/orders returns 201";
    await runSpec(root, { testNamePattern });
    const quote = process.platform === "win32" ? '"' : "'";
    expect(run.mock.lastCall[0].command).toContain("--testNamePattern=" + quote + testNamePattern + quote);
  }));

test("TC_RUN_08 enables VM modules for an ESM project", () =>
  withWorkspace({ ...projectFiles, "package.json": '{"type":"module"}' }, async (root) => {
    await runSpec(root);
    expect(run.mock.lastCall[0].env.NODE_OPTIONS).toContain("--experimental-vm-modules");
  }));

test("TC_RUN_09 rejects an unexpectedly terminated process", () =>
  withWorkspace(projectFiles, async (root) => {
    run.mockResolvedValueOnce({ success: false, exitCode: null });
    await expect(runSpec(root)).rejects.toMatchObject({
      name: "ServiceError", statusCode: 422,
      message: "[SUPERTEST] Integration tests failed (process terminated unexpectedly).",
    });
  }));

test("TC_RUN_12 cleans up the full stack started by Playwright", () =>
  withWorkspace({
    "e2e/health.spec.js": 'const { test } = require("@playwright/test"); test("health", async () => {});',
  }, async (rootDir) => {
    const cleanup = jest.fn().mockResolvedValue(undefined);
    startStack.mockResolvedValue({ frontendPort: 4173, frontendRoot: rootDir, backendUrl: "http://localhost:3000", cleanup });
    await runSystemTests({
      rootDir, jobId: "qa-playwright", executionMode: "full",
      execution: { runner: "playwright", testFile: join(rootDir, "e2e/health.spec.js") },
    });
    expect(cleanup).toHaveBeenCalledTimes(1);
  }));

test("TC_RUN_13 runs full-system Cypress on the host", () =>
  withWorkspace({ "cypress/e2e/health.cy.js": 'it("health", () => {});' }, async (rootDir) => {
    startStack.mockResolvedValue({ frontendPort: 4173, cleanup: jest.fn() });
    await runSystemTests({
      rootDir, jobId: "qa-cypress", executionMode: "full",
      execution: { runner: "cypress", command: "npx cypress run" },
    });
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ forceHost: true }));
  }));

test("TC_RUN_14 writes each runner's configured localhost fallback", async () => {
  const playwrightUrl = process.env.PLAYWRIGHT_BASE_URL;
  const cypressUrl = process.env.CYPRESS_BASE_URL;
  delete process.env.PLAYWRIGHT_BASE_URL;
  delete process.env.CYPRESS_BASE_URL;
  try {
    await withWorkspace({}, (root) => {
      ensurePlaywrightPrerequisites(root, 4173);
      expect(fs.readFileSync(join(root, "playwright.config.mjs"), "utf8"))
        .toMatch(/use:\s*\{\s*baseURL:\s*process\.env\.PLAYWRIGHT_BASE_URL\s*\|\|\s*['"]http:\/\/localhost:4173['"]/);
    });
    await withWorkspace({}, (root) => {
      ensureCypressPrerequisites(root, 4173);
      expect(fs.readFileSync(join(root, "cypress.config.js"), "utf8"))
        .toMatch(/e2e:\s*\{\s*baseUrl:\s*process\.env\.CYPRESS_BASE_URL\s*\|\|\s*['"]http:\/\/localhost:4173['"]/);
    });
  } finally {
    if (playwrightUrl !== undefined) process.env.PLAYWRIGHT_BASE_URL = playwrightUrl;
    if (cypressUrl !== undefined) process.env.CYPRESS_BASE_URL = cypressUrl;
  }
});

test("TC_RUN_15 links both runner dependencies with junctions", () =>
  withWorkspace({}, (root) => {
    const modules = fileURLToPath(new URL("../../../server/node_modules/", import.meta.url));
    const packages = ["@playwright/test", "cypress"];
    const sources = new Set(packages.map((pkg) => join(modules, pkg)));
    const existsSync = fs.existsSync.bind(fs);
    jest.spyOn(fs, "existsSync").mockImplementation((path) => sources.has(path) || existsSync(path));
    const link = jest.spyOn(fs, "symlinkSync").mockImplementation(() => {});
    try {
      ensurePlaywrightPrerequisites(root, 4173);
      ensureCypressPrerequisites(root, 4173);
      for (const pkg of packages) {
        expect(link).toHaveBeenCalledWith(join(modules, pkg), join(root, "node_modules", pkg), "junction");
      }
    } finally {
      jest.restoreAllMocks();
    }
  }));

test("TC_RUN_16 rejects a Playwright config outside the repository", () =>
  withWorkspace({ "app/package.json": "{}", "fixtures/playwright.config.js": "" }, (parent) => {
    expect(() => resolveProjectPlaywrightConfig(join(parent, "app"), {
      configPath: join(parent, "fixtures", "playwright.config.js"),
    })).toThrow(expect.objectContaining({
      name: "ServiceError", statusCode: 422,
      message: "Playwright configuration must remain inside the imported repository",
    }));
  }));

test("TC_RUN_17 rejects selected tests across different Playwright configs", () =>
  withWorkspace({ "apps/web/playwright.config.js": "", "apps/admin/playwright.config.js": "" }, (root) => {
    expect(() => resolveProjectPlaywrightConfig(root, {
      selectedFiles: ["apps/web/e2e/a.spec.js", "apps/admin/e2e/b.spec.js"],
    })).toThrow(expect.objectContaining({
      name: "ServiceError", statusCode: 422,
      message: "Selected tests span different Playwright configurations. Select tests from one application configuration.",
    }));
  }));

test("TC_RUN_18 rejects an API project without a browser startup script", () =>
  withWorkspace({ "package.json": "{}" }, async (rootDir) => {
    startAut.mockResolvedValue({ started: false });
    await expect(runSystemTests({
      rootDir, jobId: "qa-api-only", executionMode: "frontend",
      execution: { runner: "playwright", reportDirectory: join(rootDir, "reports") },
    })).rejects.toMatchObject({
      name: "ServiceError", statusCode: 422,
      message: "No browser application startup script was found. Use Unit/API tests for a library or API-only project, or include a dev, serve, start or preview script for its web application.",
    });
  }));

test("TC_RUN_19 emits the pending run's live frame", () =>
  withWorkspace({ "source-map.json": "{}" }, async (directory) => {
    jest.useFakeTimers();
    const onEvent = jest.fn();
    let finish;
    const pending = new Promise((resolve) => { finish = resolve; });
    const result = streamPlaywrightEvents({ directory, eventPath: join(directory, "events.ndjson") }, onEvent, () => pending);
    const frame = "QUFB".repeat(16);
    try {
      fs.writeFileSync(join(directory, "live-frame.b64"), frame);
      await jest.advanceTimersByTimeAsync(40);
    } finally {
      finish();
      await result;
    }
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ type: "LIVE_FRAME", frame }));
  }));

test("TC_RUN_20 rejects an event stream one byte over 1 MiB", () =>
  withWorkspace({ "source-map.json": "{}", "events.ndjson": "x".repeat(1_048_577) }, async (directory) => {
    await expect(streamPlaywrightEvents(
      { directory, eventPath: join(directory, "events.ndjson") }, jest.fn(), async () => successfulRun,
    )).rejects.toMatchObject({ name: "ServiceError", statusCode: 422, message: "Live event stream exceeded 1 MiB" });
  }));

test("TC_RUN_21 rejects an unsupported full-system runner", async () => {
  await expect(runSystemTests({ executionMode: "full", execution: { runner: "puppeteer" } }))
    .rejects.toThrow(new Error("Unsupported full-system runner: puppeteer"));
});
