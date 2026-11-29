import { jest, describe, beforeEach, afterEach, test, expect } from "@jest/globals";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dockerRun = jest.fn();
const startFullSystem = jest.fn();
const prepareAutEnvironment = jest.fn();
const runSeedDataIfPresent = jest.fn();
const detectAutPort = jest.fn().mockReturnValue(4173);
const resolveAvailableAutPort = jest.fn().mockResolvedValue(4173);
const startAutServer = jest.fn();
const stopAutServer = jest.fn();
const prepareProjectDependencies = jest.fn();

await jest.unstable_mockModule("../services/dockerRunner.service.js", () => ({
  dockerRunner: { run: dockerRun },
  isPsAvailable: jest.fn(() => false),
}));
const { containedPath, readFullSystemConfig } = await import(
  "../services/fullSystemConfig.service.js"
);
await jest.unstable_mockModule("../services/fullSystemLifecycle.service.js", () => ({
  containedPath,
  readFullSystemConfig,
  startFullSystem,
}));
await jest.unstable_mockModule("../services/autLifecycle.service.js", () => ({
  prepareAutEnvironment,
  runSeedDataIfPresent,
  detectAutPort,
  resolveAvailableAutPort,
  startAutServer,
  stopAutServer,
}));
await jest.unstable_mockModule("../services/projectDependencies.service.js", () => ({
  prepareProjectDependencies,
}));

const {
  runSystemTests,
  ensurePlaywrightPrerequisites,
  ensureCypressPrerequisites,
  resolveProjectPlaywrightConfig,
  resolveFrontendAutDirectory,
  streamPlaywrightEvents,
} = await import("../services/systemTestRunner.service.js");

const VALID_PNG_BYTES = Buffer.from([
  137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82,
]);

describe("E2E System Test Runner Verification (TC_RUN_12 - TC_RUN_21)", () => {
  const tempRoots = [];

  const createTempDir = (prefix = "covai-tc-e2e-") => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempRoots.push(dir);
    return dir;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    dockerRun.mockResolvedValue({ success: true, exitCode: 0, stdout: "{}", stderr: "" });
    prepareAutEnvironment.mockResolvedValue({ created: true });
    runSeedDataIfPresent.mockResolvedValue({ executed: false });
    resolveAvailableAutPort.mockResolvedValue(4173);
    startAutServer.mockResolvedValue({ started: true, pid: 54321, port: 4173 });
    stopAutServer.mockResolvedValue();
    prepareProjectDependencies.mockResolvedValue({ manager: "npm" });
  });

  afterEach(() => {
    for (const dir of tempRoots.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  test("TC_RUN_12: executes Playwright E2E in Full-Stack mode via startFullSystem and guarantees stack.cleanup()", async () => {
    const rootDir = createTempDir("covai-tc-run12-");
    fs.mkdirSync(path.join(rootDir, "tests", "e2e"), { recursive: true });
    fs.writeFileSync(
      path.join(rootDir, "tests", "e2e", "home.spec.js"),
      "import { test } from '@playwright/test'; test('home', async () => {});",
      "utf8",
    );

    const cleanup = jest.fn().mockResolvedValue();
    startFullSystem.mockResolvedValue({
      frontendPort: 45123,
      backendUrl: "http://127.0.0.1:45124",
      egressLogPath: path.join(rootDir, ".covai-egress.log"),
      cleanup,
    });

    const result = await runSystemTests({
      jobId: "tc-run-12",
      rootDir,
      executionMode: "full",
      execution: {
        runner: "playwright",
        testDirectory: "tests/e2e",
        command: "npx playwright test",
        reportDirectory: path.join(rootDir, ".covai-system-test"),
      },
    });

    expect(startFullSystem).toHaveBeenCalledTimes(1);
    const pwRunCall = dockerRun.mock.calls.at(-1)[0];
    expect(pwRunCall.env.PLAYWRIGHT_BASE_URL).toBe("http://127.0.0.1:45123");
    expect(result).toEqual(
      expect.objectContaining({
        exitCode: 0,
        reportPath: expect.any(String),
        autPort: 45123,
        executionMode: "full",
      }),
    );
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  test("TC_RUN_13: executes Cypress E2E in Cypress browser image with CYPRESS_BASE_URL and cleans up stack/AUT", async () => {
    const rootDir = createTempDir("covai-tc-run13-");
    const cleanup = jest.fn().mockResolvedValue();
    startFullSystem.mockResolvedValue({
      frontendPort: 46123,
      backendUrl: "http://127.0.0.1:46124",
      cleanup,
    });

    const result = await runSystemTests({
      jobId: "tc-run-13",
      rootDir,
      executionMode: "full",
      execution: {
        runner: "cypress",
        command: "npx cypress run",
        reportPath: path.join(rootDir, ".covai-system-test", "cypress-results.json"),
        reportDirectory: path.join(rootDir, ".covai-system-test"),
      },
    });

    expect(fs.existsSync(path.join(rootDir, "cypress.config.js"))).toBe(true);
    expect(dockerRun).toHaveBeenCalledWith(
      expect.objectContaining({
        image: expect.stringContaining("cypress/browsers"),
        env: expect.objectContaining({
          CYPRESS_BASE_URL: "http://127.0.0.1:46123",
        }),
      }),
    );
    expect(result.autPort).toBe(46123);
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  test("TC_RUN_14: auto-generates fallback playwright.config.mjs and cypress.config.js when missing", () => {
    const pwDir = createTempDir("covai-tc-run14-pw-");
    ensurePlaywrightPrerequisites(pwDir, 4173);
    const pwCfgPath = path.join(pwDir, "playwright.config.mjs");
    expect(fs.existsSync(pwCfgPath)).toBe(true);
    const pwCfg = fs.readFileSync(pwCfgPath, "utf8");
    expect(pwCfg).toContain("http://localhost:4173");
    expect(pwCfg).toContain("headless: true");
    expect(pwCfg).toContain("screenshot: 'on'");
    expect(pwCfg).toContain("**/e2e/**/*.spec.*");
    expect(pwCfg).toContain("**/system/**/*.spec.*");

    const cyDir = createTempDir("covai-tc-run14-cy-");
    ensureCypressPrerequisites(cyDir, 4173);
    const cyCfgPath = path.join(cyDir, "cypress.config.js");
    expect(fs.existsSync(cyCfgPath)).toBe(true);
    const cyCfg = fs.readFileSync(cyCfgPath, "utf8");
    expect(cyCfg).toContain("http://localhost:4173");
    expect(cyCfg).toContain("cypress/e2e/");
  });

  test("TC_RUN_15: symlinks @playwright/test and playwright into snapshot node_modules when missing", () => {
    const snapDir = createTempDir("covai-tc-run15-");
    expect(fs.existsSync(path.join(snapDir, "node_modules", "@playwright", "test"))).toBe(false);

    ensurePlaywrightPrerequisites(snapDir, 4173);

    expect(fs.existsSync(path.join(snapDir, "node_modules", "@playwright", "test"))).toBe(true);
    expect(fs.existsSync(path.join(snapDir, "node_modules", "playwright"))).toBe(true);
    expect(
      fs.lstatSync(path.join(snapDir, "node_modules", "@playwright", "test")).isSymbolicLink() ||
        fs.existsSync(path.join(snapDir, "node_modules", "@playwright", "test", "package.json")),
    ).toBe(true);
  });

  test("TC_RUN_16: rejects Playwright config path or frontend symlink escaping repository boundary (422)", () => {
    const rootDir = createTempDir("covai-tc-run16-");
    expect(() =>
      resolveProjectPlaywrightConfig(rootDir, { configPath: "../../evil.config.js" }),
    ).toThrow(
      expect.objectContaining({
        statusCode: 422,
        message: "Playwright configuration must remain inside the imported repository",
      }),
    );

    const outsideFrontend = createTempDir("covai-tc-run16-outside-");
    fs.writeFileSync(
      path.join(outsideFrontend, "package.json"),
      JSON.stringify({ scripts: { dev: "vite" } }),
      "utf8",
    );
    fs.symlinkSync(outsideFrontend, path.join(rootDir, "client"), "junction");

    expect(() => resolveFrontendAutDirectory(rootDir)).toThrow(
      expect.objectContaining({
        statusCode: 422,
        message: "Frontend directory must remain inside the imported repository",
      }),
    );
  });

  test("TC_RUN_17: rejects E2E selection spanning multiple different Playwright configs (422)", () => {
    const rootDir = createTempDir("covai-tc-run17-");
    fs.mkdirSync(path.join(rootDir, "apps", "web", "e2e"), { recursive: true });
    fs.mkdirSync(path.join(rootDir, "apps", "admin", "e2e"), { recursive: true });
    fs.writeFileSync(path.join(rootDir, "apps", "web", "playwright.config.ts"), "export default {};");
    fs.writeFileSync(path.join(rootDir, "apps", "admin", "playwright.config.ts"), "export default {};");
    fs.writeFileSync(path.join(rootDir, "apps", "web", "e2e", "a.spec.js"), "");
    fs.writeFileSync(path.join(rootDir, "apps", "admin", "e2e", "b.spec.js"), "");

    expect(() =>
      resolveProjectPlaywrightConfig(rootDir, {
        selectedFiles: ["apps/web/e2e/a.spec.js", "apps/admin/e2e/b.spec.js"],
      }),
    ).toThrow(
      expect.objectContaining({
        statusCode: 422,
        message:
          "Selected tests span different Playwright configurations. Select tests from one application configuration.",
      }),
    );
  });

  test("TC_RUN_18: rejects E2E execution for library/API-only project lacking web startup script (422)", async () => {
    const rootDir = createTempDir("covai-tc-run18-");
    fs.writeFileSync(
      path.join(rootDir, "package.json"),
      JSON.stringify({ name: "pure-lib", scripts: { test: "jest" } }),
      "utf8",
    );
    startAutServer.mockResolvedValue({ started: false });

    await expect(
      runSystemTests({
        jobId: "tc-run-18",
        rootDir,
        executionMode: "frontend",
        execution: {
          runner: "playwright",
          command: "npx playwright test",
          reportDirectory: path.join(rootDir, ".covai-system-test"),
        },
      }),
    ).rejects.toMatchObject({
      statusCode: 422,
      message:
        "No browser application startup script was found. Use Unit/API tests for a library or API-only project, or include a dev, serve, start or preview script for its web application.",
    });
  });

  test("TC_RUN_19: streams LIVE_FRAME and valid PNG checkpoint evidence and cleans up live-frame.b64", async () => {
    const managedDir = createTempDir("covai-tc-run19-");
    const eventPath = path.join(managedDir, "events.ndjson");
    const framePath = path.join(managedDir, "live-frame.b64");
    const shotPath = path.join(managedDir, "checkpoint.png");
    fs.writeFileSync(
      path.join(managedDir, "source-map.json"),
      JSON.stringify({ "gen-1.spec.mjs": "tests/e2e/checkout.spec.js" }),
      "utf8",
    );
    fs.writeFileSync(shotPath, VALID_PNG_BYTES);

    const received = [];
    const fakeFrame = "A".repeat(120);

    await streamPlaywrightEvents(
      { directory: managedDir, eventPath },
      (evt) => {
        received.push(evt);
      },
      async () => {
        fs.writeFileSync(framePath, fakeFrame, "utf8");
        fs.appendFileSync(
          eventPath,
          `${JSON.stringify({
            type: "SCENARIO_ENDED",
            title: "checkout works",
            filePath: "gen-1.spec.mjs",
            screenshotPath: shotPath,
          })}\n`,
          "utf8",
        );
        await new Promise((r) => setTimeout(r, 250));
        return { exitCode: 0 };
      },
    );

    expect(received).toContainEqual({ type: "LIVE_FRAME", frame: fakeFrame });
    const scenarioEvt = received.find((e) => e.type === "SCENARIO_ENDED");
    expect(scenarioEvt).toBeDefined();
    expect(scenarioEvt.filePath).toBe("tests/e2e/checkout.spec.js");
    expect(scenarioEvt.screenshotBody).toBe(VALID_PNG_BYTES.toString("base64"));
    expect(scenarioEvt.screenshotPath).toBeUndefined();
    expect(fs.existsSync(framePath)).toBe(false);
  });

  test("TC_RUN_20: enforces 1 MiB NDJSON stream limit (422) and omits non-PNG screenshot without failing verdict", async () => {
    // 1. > 1 MiB event file throws 422
    const bigDir = createTempDir("covai-tc-run20-big-");
    const bigEventPath = path.join(bigDir, "events.ndjson");
    fs.writeFileSync(path.join(bigDir, "source-map.json"), "{}", "utf8");

    await expect(
      streamPlaywrightEvents(
        { directory: bigDir, eventPath: bigEventPath },
        () => {},
        async () => {
          fs.writeFileSync(bigEventPath, Buffer.alloc(1024 * 1024 + 64, 65));
          return { exitCode: 0 };
        },
      ),
    ).rejects.toMatchObject({
      statusCode: 422,
      message: "Live event stream exceeded 1 MiB",
    });

    // 2. Non-PNG file silently omits screenshotBody without failing
    const fakePngDir = createTempDir("covai-tc-run20-png-");
    const fakeEventPath = path.join(fakePngDir, "events.ndjson");
    const fakePngPath = path.join(fakePngDir, "not-a-png.png");
    fs.writeFileSync(path.join(fakePngDir, "source-map.json"), "{}", "utf8");
    fs.writeFileSync(fakePngPath, "plain text pretending to be png", "utf8");

    const received = [];
    const runRes = await streamPlaywrightEvents(
      { directory: fakePngDir, eventPath: fakeEventPath },
      (evt) => {
        received.push(evt);
      },
      async () => {
        fs.appendFileSync(
          fakeEventPath,
          `${JSON.stringify({
            type: "SCENARIO_ENDED",
            status: "passed",
            screenshotPath: fakePngPath,
          })}\n`,
          "utf8",
        );
        return { exitCode: 0 };
      },
    );

    expect(runRes.exitCode).toBe(0);
    expect(received).toHaveLength(1);
    expect(received[0].status).toBe("passed");
    expect(received[0].screenshotBody).toBeUndefined();
  });

  test("TC_RUN_21: rejects unsupported full-system runner and guarantees stopAutServer on frontend failure", async () => {
    const rootDir = createTempDir("covai-tc-run21-");

    await expect(
      runSystemTests({
        jobId: "tc-run-21a",
        rootDir,
        executionMode: "full",
        execution: {
          runner: "puppeteer",
          command: "npx puppeteer",
          reportDirectory: path.join(rootDir, ".covai-system-test"),
        },
      }),
    ).rejects.toThrow("Unsupported full-system runner: puppeteer");

    dockerRun.mockRejectedValueOnce(new Error("Mid-flight Playwright crash"));
    await expect(
      runSystemTests({
        jobId: "tc-run-21b",
        rootDir,
        executionMode: "frontend",
        execution: {
          runner: "playwright",
          command: "npx playwright test",
          reportDirectory: path.join(rootDir, ".covai-system-test"),
        },
      }),
    ).rejects.toThrow("Mid-flight Playwright crash");

    expect(stopAutServer).toHaveBeenCalledWith(54321, 4173, "tc-run-21b");
  });
});
