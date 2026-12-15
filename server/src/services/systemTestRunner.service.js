import fs from "fs";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { dockerRunner } from "./dockerRunner.service.js";
import crypto from "node:crypto";
import { startFullSystem } from "./fullSystemLifecycle.service.js";
import { prepareSystemPlaywright } from "./systemTestEvidence.service.js";
import { ServiceError } from "../utils/serviceError.js";
import { selectFrontendPackage } from "./projectRuntimePlan.service.js";
import { prepareProjectDependencies } from "./projectDependencies.service.js";
import {
  prepareAutEnvironment,
  runSeedDataIfPresent,
  detectAutPort,
  resolveAvailableAutPort,
  startAutServer,
  stopAutServer,
} from "./autLifecycle.service.js";

const SYSTEM_TEST_TIMEOUT_MS = 10 * 60 * 1000;
const RUNNER_IMAGES = Object.freeze({
  playwright:
    process.env.PLAYWRIGHT_DOCKER_IMAGE ||
    "mcr.microsoft.com/playwright:v1.52.0-jammy",
  cypress:
    process.env.CYPRESS_DOCKER_IMAGE ||
    "cypress/browsers:node-22.14.0-chrome-131.0.6778.264-1-ff-133.0.3-edge-131.0.2903.86-1",
});

export const prepareWebServerDependencies = async (
  rootDir,
  jobId,
  { repositoryRoot = rootDir, signal } = {},
) => {
  if (!fs.existsSync(path.join(rootDir, "package.json"))) return;
  return prepareProjectDependencies({
    directory: rootDir,
    repositoryRoot,
    jobId,
    signal,
  });
};

const resolveLocalPlaywrightCli = (rootDir) => {
  const candidates = [
    path.join(rootDir, "node_modules", "@playwright", "test", "cli.js"),
    path.join(rootDir, "node_modules", "playwright", "cli.js"),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
};

export const resolvePlaywrightCommand = (rootDir, command) => {
  const localCli = resolveLocalPlaywrightCli(rootDir);
  const serverCli = fileURLToPath(
    new URL("../../node_modules/playwright/cli.js", import.meta.url),
  );
  const cli = localCli || (fs.existsSync(serverCli) ? serverCli : null);
  if (!cli) return command;
  return command.replace(
    /\bnpx(?: --yes)? playwright\b/g,
    `"${process.execPath}" "${cli}"`,
  );
};

const findPnpmPlaywrightCoreBrowsersJson = (rootDir) => {
  if (!rootDir) return null;
  const pnpmDir = path.join(rootDir, "node_modules", ".pnpm");
  if (!fs.existsSync(pnpmDir)) return null;
  try {
    for (const ent of fs.readdirSync(pnpmDir, { withFileTypes: true })) {
      if (!ent.isDirectory() || !ent.name.startsWith("playwright-core@")) continue;
      const cand = path.join(
        pnpmDir,
        ent.name,
        "node_modules",
        "playwright-core",
        "browsers.json",
      );
      if (fs.existsSync(cand)) return cand;
    }
  } catch (_) {}
  return null;
};

const readRequiredChromiumRevisions = (cliPath, rootDir) => {
  let realCliDir = null;
  if (cliPath && fs.existsSync(cliPath)) {
    try {
      realCliDir = path.dirname(fs.realpathSync(cliPath));
    } catch (_) {
      realCliDir = path.dirname(cliPath);
    }
  }
  const cliDirs = [
    cliPath ? path.dirname(cliPath) : null,
    realCliDir,
  ].filter((d, i, a) => d && a.indexOf(d) === i);

  const candidates = [
    ...cliDirs.flatMap((dir) => [
      path.resolve(dir, "node_modules", "playwright-core", "browsers.json"),
      path.resolve(dir, "..", "playwright-core", "browsers.json"),
      path.resolve(dir, "..", "..", "playwright-core", "browsers.json"),
      path.resolve(dir, "..", "playwright", "node_modules", "playwright-core", "browsers.json"),
      path.resolve(dir, "..", "..", "playwright", "node_modules", "playwright-core", "browsers.json"),
    ]),
    rootDir
      ? path.join(rootDir, "node_modules", "playwright-core", "browsers.json")
      : null,
    findPnpmPlaywrightCoreBrowsersJson(rootDir),
  ].filter(Boolean);
  for (const file of candidates) {
    try {
      if (!fs.existsSync(file)) continue;
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      const revisions = (data?.browsers || [])
        .filter(
          (b) =>
            b?.name === "chromium" || b?.name === "chromium-headless-shell",
        )
        .map(
          (b) =>
            `${b.name === "chromium-headless-shell" ? "chromium_headless_shell" : "chromium"}-${b.revision}`,
        )
        .filter(Boolean);
      if (revisions.length > 0) return revisions;
    } catch (_) {}
  }
  return null;
};

const hasInstalledChromiumInDir = (browsersDir, requiredFolders = null) => {
  if (!browsersDir || !fs.existsSync(browsersDir)) return false;
  try {
    const entries = fs.readdirSync(browsersDir, { withFileTypes: true });
    if (Array.isArray(requiredFolders) && requiredFolders.length > 0) {
      const dirNames = new Set(
        entries.filter((e) => e.isDirectory()).map((e) => e.name.toLowerCase()),
      );
      return requiredFolders.every((req) => {
        if (!dirNames.has(req.toLowerCase())) return false;
        try {
          return fs.readdirSync(path.join(browsersDir, req)).length > 0;
        } catch (_) {
          return false;
        }
      });
    }
    return entries.some(
      (e) =>
        e.isDirectory() &&
        /^(?:chromium|chromium_headless_shell)-\d+/i.test(e.name) &&
        fs.readdirSync(path.join(browsersDir, e.name)).length > 0,
    );
  } catch (_) {
    return false;
  }
};

const resolveDefaultOsPlaywrightCache = () => {
  if (process.platform === "win32") {
    return path.join(
      process.env.LOCALAPPDATA ||
        path.join(process.env.USERPROFILE || "", "AppData", "Local"),
      "ms-playwright",
    );
  }
  if (process.platform === "darwin") {
    return path.join(
      process.env.HOME || "",
      "Library",
      "Caches",
      "ms-playwright",
    );
  }
  return path.join(process.env.HOME || "", ".cache", "ms-playwright");
};

const findSystemChromiumExecutable = () => {
  const candidates =
    process.platform === "win32"
      ? [
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
        ]
      : process.platform === "darwin"
        ? [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
          ]
        : [
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/usr/bin/google-chrome",
          ];
  return candidates.find((p) => fs.existsSync(p)) || null;
};

export const preparePlaywrightBrowsers = async (
  rootDir,
  jobId,
  { signal } = {},
) => {
  const localCli = resolveLocalPlaywrightCli(rootDir);
  const cli =
    localCli ||
    fileURLToPath(
      new URL("../../node_modules/playwright/cli.js", import.meta.url),
    );
  const tempBrowsersDir =
    process.env.PLAYWRIGHT_BROWSERS_PATH ||
    fileURLToPath(
      new URL("../../.covai-temp/playwright-browsers", import.meta.url),
    );
  const osCacheDir = resolveDefaultOsPlaywrightCache();

  const requiredFolders = readRequiredChromiumRevisions(cli, rootDir);

  // Reuse an already-downloaded Playwright browser cache matching the project's exact Chromium revision
  if (hasInstalledChromiumInDir(tempBrowsersDir, requiredFolders)) {
    return { PLAYWRIGHT_BROWSERS_PATH: tempBrowsersDir };
  }
  if (
    !process.env.PLAYWRIGHT_BROWSERS_PATH &&
    hasInstalledChromiumInDir(osCacheDir, requiredFolders)
  ) {
    return { PLAYWRIGHT_BROWSERS_PATH: osCacheDir };
  }

  const env = { PLAYWRIGHT_BROWSERS_PATH: tempBrowsersDir };
  const result = await dockerRunner.run({
    snapshotPath: rootDir,
    command: `"${process.execPath}" "${cli}" install chromium`,
    timeoutMs: SYSTEM_TEST_TIMEOUT_MS,
    jobId,
    forceHost: true,
    isolatedEnv: true,
    signal,
    env,
  });
  if (!result.success) {
    // Offline/CDN timeout fallback: check if any Chromium or system Edge/Chrome binary is available locally
    if (hasInstalledChromiumInDir(osCacheDir)) {
      return { PLAYWRIGHT_BROWSERS_PATH: osCacheDir };
    }
    const sysBrowser = findSystemChromiumExecutable();
    if (sysBrowser) {
      return {
        PLAYWRIGHT_BROWSERS_PATH: tempBrowsersDir,
        PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: sysBrowser,
      };
    }
    const detail = (result.stderr || result.stdout || "No installation output")
      .trim()
      .slice(-2000);
    throw new ServiceError(
      `Playwright browser installation failed (exit ${result.exitCode}): ${detail}`,
      422,
    );
  }
  return env;
};

export const ensurePlaywrightPrerequisites = (
  rootDir,
  autPort,
  { dependencyRoot } = {},
) => {
  // 1. Ensure playwright config exists so page.goto('/') and baseURL work out of the box
  const configCandidates = [
    "playwright.config.js",
    "playwright.config.ts",
    "playwright.config.mjs",
    "playwright.config.cjs",
  ];
  const hasConfig = configCandidates.some((cfg) =>
    fs.existsSync(path.join(rootDir, cfg)),
  );
  if (!hasConfig) {
    const fallbackConfig = `import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: ['**/e2e/**/*.spec.*', '**/e2e/**/*.test.*', '**/system/**/*.spec.*', '**/system/**/*.test.*'],
  timeout: 30000,
  use: {
    baseURL: process.env.PLAYWRIGHT_BASE_URL || 'http://localhost:${autPort}',
    headless: true,
    screenshot: 'on',
  },
});
`;
    try {
      fs.writeFileSync(
        path.join(rootDir, "playwright.config.mjs"),
        fallbackConfig,
        "utf8",
      );
    } catch (err) {
      console.warn(
        `[SystemTestRunner] Could not write fallback playwright.config.js: ${err.message}`,
      );
    }
  }

  // 2. Ensure @playwright/test and playwright can be resolved in rootDir/node_modules
  // CRITICAL: When a project (especially pnpm/yarn workspaces) already provides its own
  // @playwright/test, NEVER link CovAI's server/node_modules/playwright or playwright-core
  // alongside it — mixing two Playwright versions causes "Playwright Test did not expect
  // test.describe() to be called here". Instead, only link siblings from the project's own
  // @playwright/test virtual-store parent if present, or borrow all 3 from serverNodeModules
  // only when the project has no @playwright/test of its own.
  const rootNodeModules = path.join(rootDir, "node_modules");
  const serverNodeModules = fileURLToPath(
    new URL("../../node_modules/", import.meta.url),
  );
  const existingLocalPwTest = [
    path.join(rootNodeModules, "@playwright", "test"),
    ...(dependencyRoot ? [path.join(dependencyRoot, "node_modules", "@playwright", "test")] : []),
  ].find((p) => fs.existsSync(p));
  let siblingStoreModules = null;
  if (existingLocalPwTest) {
    try {
      // e.g. .../.pnpm/@playwright+test@x.y.z/node_modules/@playwright/test -> .../.pnpm/@playwright+test@x.y.z/node_modules
      siblingStoreModules = path.resolve(fs.realpathSync(existingLocalPwTest), "..", "..");
    } catch {}
  }

  const packagesToLink = ["@playwright/test", "playwright", "playwright-core"];
  for (const pkg of packagesToLink) {
    const preferred =
      (dependencyRoot && path.join(dependencyRoot, "node_modules", pkg)) || null;
    const siblingCandidate =
      siblingStoreModules && path.join(siblingStoreModules, pkg);
    const sourcePkgDir =
      preferred && fs.existsSync(preferred)
        ? preferred
        : siblingCandidate && fs.existsSync(siblingCandidate)
          ? siblingCandidate
          : existingLocalPwTest
            ? null
            : path.join(serverNodeModules, pkg);
    const destInRoot = path.join(rootNodeModules, pkg);

    if (sourcePkgDir && fs.existsSync(sourcePkgDir) && !fs.existsSync(destInRoot)) {
      try {
        fs.mkdirSync(path.dirname(destInRoot), { recursive: true });
        fs.symlinkSync(sourcePkgDir, destInRoot, "junction");
      } catch {
        try {
          if (typeof fs.rmSync === "function")
            fs.rmSync(destInRoot, { recursive: true, force: true });
          if (typeof fs.cpSync === "function")
            fs.cpSync(sourcePkgDir, destInRoot, { recursive: true });
        } catch {}
      }
    }
  }
};

export const resolveCypressCommand = (rootDir, command) => {
  const cli = path.join(rootDir, "node_modules", "cypress", "bin", "cypress");
  if (!fs.existsSync(cli)) return command;
  return command.replace(
    /\bnpx(?: --yes)? cypress\b/g,
    `"${process.execPath}" "${cli}"`,
  );
};

export const ensureCypressPrerequisites = (rootDir, autPort) => {
  const configCandidates = [
    "cypress.config.js",
    "cypress.config.ts",
    "cypress.config.mjs",
    "cypress.config.cjs",
  ];
  const hasConfig = configCandidates.some((cfg) =>
    fs.existsSync(path.join(rootDir, cfg)),
  );
  if (!hasConfig) {
    const fallbackConfig = `const { defineConfig } = require('cypress');

module.exports = defineConfig({
  e2e: {
    baseUrl: process.env.CYPRESS_BASE_URL || 'http://localhost:${autPort}',
    specPattern: 'cypress/e2e/**/*.{cy,spec}.{js,jsx,ts,tsx}',
    supportFile: false,
    video: false,
    screenshotOnRunFailure: true,
  },
});
`;
    try {
      fs.writeFileSync(
        path.join(rootDir, "cypress.config.js"),
        fallbackConfig,
        "utf8",
      );
      fs.mkdirSync(path.join(rootDir, "cypress", "e2e"), { recursive: true });
    } catch (err) {
      console.warn(
        `[SystemTestRunner] Could not write fallback cypress.config.js: ${err.message}`,
      );
    }
  }

  const rootNodeModules = path.join(rootDir, "node_modules");
  const serverNodeModules = fileURLToPath(
    new URL("../../node_modules/", import.meta.url),
  );
  const packagesToLink = ["cypress"];
  for (const pkg of packagesToLink) {
    const targetInServer = path.join(serverNodeModules, pkg);
    const destInRoot = path.join(rootNodeModules, pkg);

    if (fs.existsSync(targetInServer) && !fs.existsSync(destInRoot)) {
      try {
        fs.mkdirSync(path.dirname(destInRoot), { recursive: true });
        fs.symlinkSync(targetInServer, destInRoot, "junction");
      } catch {
        // Fallback or ignore
      }
    }
  }
};

export const resolveFrontendAutDirectory = (rootDir) => {
  const discovered = selectFrontendPackage({ rootDir });
  if (discovered && path.resolve(discovered) !== path.resolve(rootDir))
    return discovered;
  const candidates = ["client", "frontend", "web"].map((name) =>
    path.join(rootDir, name),
  );
  // Some imported monorepos select the backend package as their snapshot root.
  const parent = path.dirname(rootDir);
  if (
    ["server", "backend", "api"].includes(path.basename(rootDir)) &&
    fs.existsSync(path.join(parent, ".git"))
  ) {
    candidates.push(
      ...["client", "frontend", "web"].map((name) => path.join(parent, name)),
    );
  }
  for (const directory of candidates) {
    const file = path.join(directory, "package.json");
    if (!fs.existsSync(file)) continue;
    try {
      const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
      const scripts = Object.values(pkg.scripts || {})
        .filter((value) => typeof value === "string")
        .join(" ");
      if (
        /\b(vite|next|react-scripts|vue-cli-service|astro|nuxt)\b/.test(scripts)
      ) {
        const real = fs.realpathSync(directory);
        const boundary = fs.realpathSync(
          directory.startsWith(rootDir + path.sep) ? rootDir : parent,
        );
        const relative = path.relative(boundary, real);
        if (
          relative === ".." ||
          relative.startsWith(`..${path.sep}`) ||
          path.isAbsolute(relative)
        ) {
          throw new ServiceError(
            "Frontend directory must remain inside the imported repository",
            422,
          );
        }
        return directory;
      }
    } catch (error) {
      if (error instanceof ServiceError) throw error;
      // Ignore malformed package metadata while searching other app directories.
    }
  }
  return selectFrontendPackage({ rootDir }) || rootDir;
};

export const resolveProjectPlaywrightConfig = (rootDir, execution) => {
  if (execution.configPath) {
    const file = path.resolve(rootDir, execution.configPath),
      relative = path.relative(path.resolve(rootDir), file);
    if (
      relative === ".." ||
      relative.startsWith(".." + path.sep) ||
      path.isAbsolute(relative)
    )
      throw new ServiceError(
        "Playwright configuration must remain inside the imported repository",
        422,
      );
    return file;
  }
  const found = new Set(),
    names = [
      "playwright.config.ts",
      "playwright.config.js",
      "playwright.config.mjs",
      "playwright.config.cjs",
      "playwright.config.mts",
      "playwright.config.cts",
    ];
  for (const file of execution.selectedFiles ||
    (execution.testFile ? [execution.testFile] : [])) {
    let current = path.dirname(path.resolve(rootDir, file));
    while (true) {
      const relative = path.relative(path.resolve(rootDir), current);
      if (
        relative === ".." ||
        relative.startsWith(".." + path.sep) ||
        path.isAbsolute(relative)
      )
        break;
      const config = names
        .map((name) => path.join(current, name))
        .find((name) => fs.existsSync(name));
      if (config) {
        found.add(config);
        break;
      }
      if (current === path.resolve(rootDir)) break;
      current = path.dirname(current);
    }
  }
  if (found.size > 1)
    throw new ServiceError(
      "Selected tests span different Playwright configurations. Select tests from one application configuration.",
      422,
    );
  return [...found][0] || null;
};

export const streamPlaywrightEvents = async (managed, onEvent, run) => {
  if (!managed?.eventPath || !onEvent) return run();
  let offset = 0,
    pending = "",
    reading = false;
  let lastFrameStat, lastMetaStat, url;
  const frameFile = path.join(managed.directory, "live-frame.b64");
  const metaFile = path.join(managed.directory, "live-meta.json");
  const sourceMap = JSON.parse(
    fs.readFileSync(path.join(managed.directory, "source-map.json"), "utf8"),
  );

  const checkLiveFrame = () => {
    try {
      const stat = fs.statSync(frameFile, { throwIfNoEntry: false });
      if (!stat || (stat.mtimeMs === lastFrameStat?.mtimeMs && stat.size === lastFrameStat.size)) return;
      if (stat.size <= 50 || stat.size >= 1500000) return;
      const b64 = fs.readFileSync(frameFile, "utf8");
      if (b64.length !== stat.size) return;
      lastFrameStat = stat;

      try {
        const metaStat = fs.statSync(metaFile, { throwIfNoEntry: false });
        if (metaStat && (metaStat.mtimeMs !== lastMetaStat?.mtimeMs || metaStat.size !== lastMetaStat.size)) {
          ({ url } = JSON.parse(fs.readFileSync(metaFile, "utf8")));
          lastMetaStat = metaStat;
        }
      } catch {}
      Promise.resolve(onEvent({ type: "LIVE_FRAME", frame: b64, url })).catch(
        () => {},
      );
    } catch {}
  };

  const drain = async () => {
    if (reading || !fs.existsSync(managed.eventPath)) return;
    reading = true;
    try {
      checkLiveFrame();
      const stat = fs.statSync(managed.eventPath);
      if (stat.size > 1024 * 1024)
        throw new ServiceError("Live event stream exceeded 1 MiB", 422);
      if (stat.size < offset) {
        offset = 0;
        pending = "";
      }
      if (stat.size === offset) return;
      const handle = fs.openSync(managed.eventPath, "r");
      const bytes = Buffer.alloc(stat.size - offset);
      try {
        fs.readSync(handle, bytes, 0, bytes.length, offset);
      } finally {
        fs.closeSync(handle);
      }
      offset = stat.size;
      const lines = (pending + bytes.toString("utf8")).split("\n");
      pending = lines.pop();
      for (const line of lines) {
        if (!line || line.length > 4000) continue;
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        const filePath = sourceMap[path.basename(event.filePath || "")] || null;
        let screenshotBody;
        if (
          event.type === "SCENARIO_ENDED" &&
          typeof event.screenshotPath === "string"
        ) {
          try {
            const absolute = fs.realpathSync(event.screenshotPath),
              boundary = fs.realpathSync(managed.directory);
            const relative = path.relative(boundary, absolute);
            if (
              relative &&
              relative !== ".." &&
              !relative.startsWith(`..${path.sep}`) &&
              !path.isAbsolute(relative) &&
              fs.statSync(absolute).size <= 15 * 1024 * 1024
            ) {
              const bytes = fs.readFileSync(absolute);
              if (
                bytes
                  .subarray(0, 8)
                  .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
              )
                screenshotBody = bytes.toString("base64");
            }
          } catch {
            /* Missing checkpoint must not alter the test result. */
          }
        }
        const { screenshotPath, ...safeEvent } = event;
        await onEvent({ ...safeEvent, filePath, screenshotBody });
      }
    } finally {
      reading = false;
    }
  };
  const drainTimer = setInterval(() => {
    drain().catch(() => {});
  }, 50);
  const frameTimer = setInterval(checkLiveFrame, 40);
  try {
    return await run();
  } finally {
    clearInterval(drainTimer);
    clearInterval(frameTimer);
    try {
      while (reading) await new Promise((resolve) => setTimeout(resolve, 20));
      await drain();
      checkLiveFrame();
    } finally {
      for (const file of [frameFile, frameFile + ".tmp", metaFile, metaFile + ".tmp"]) {
        try { fs.unlinkSync(file); } catch {}
      }
    }
  }
};

export const runSystemTests = async ({ jobId, rootDir, execution, onReady, onPreparing, onEvent, executionMode = "frontend", measurementPreparation, assertionBindings = [], signal, environmentRoot, stack, warmPoolKey }) => {
  if (executionMode === "full") {
    if (execution.runner === "playwright") {
      const ownsStack = !stack;
      const activeStack = stack || await startFullSystem({rootDir,jobId,onProgress:onPreparing,measurementPreparation,signal,environmentRoot,warmPoolKey});
      try {
        if (!ownsStack && activeStack.egressLogPath) fs.writeFileSync(activeStack.egressLogPath, "");
        const runnerRoot=execution.rootDir || rootDir;
        const config=resolveProjectPlaywrightConfig(runnerRoot,execution);
        ensurePlaywrightPrerequisites(runnerRoot,activeStack.frontendPort,{dependencyRoot:config ? path.dirname(config) : runnerRoot});
        await onPreparing?.(30, "Preparing Playwright browsers...");
        const browserEnv = await preparePlaywrightBrowsers(runnerRoot, jobId, {signal});
        const managed=prepareSystemPlaywright({rootDir:runnerRoot,execution,executionMode,backendUrl:activeStack.backendUrl,frontendRoot:activeStack.frontendRoot || rootDir,frontendPort:activeStack.frontendPort,runKey:crypto.randomUUID(),testFile:execution.testFile,configPath:config,managedServer:true,measurementPreparation,assertionBindings,headed:Boolean(execution.headed)});
        const serverNodeModules = fileURLToPath(new URL("../../node_modules/", import.meta.url));
        const hasLocalPlaywright =
          fs.existsSync(path.join(runnerRoot, "node_modules", "@playwright", "test")) ||
          fs.existsSync(path.join(runnerRoot, "node_modules", "playwright", "cli.js"));
        const nodePath = [
          path.join(runnerRoot, "node_modules"),
          path.join(runnerRoot, "client", "node_modules"),
          path.join(runnerRoot, "server", "node_modules"),
          path.join(runnerRoot, "apps", "web", "node_modules"),
          path.join(runnerRoot, "apps", "api", "node_modules"),
          ...(hasLocalPlaywright ? [] : [serverNodeModules]),
        ]
          .filter((p) => fs.existsSync(p))
          .join(path.delimiter);
        await onReady?.();
        const result=await streamPlaywrightEvents(managed,onEvent,()=>dockerRunner.run({snapshotPath:runnerRoot,command:resolvePlaywrightCommand(runnerRoot,managed.command),timeoutMs:SYSTEM_TEST_TIMEOUT_MS,jobId,forceHost:true,isolatedEnv:true,signal,env:{...browserEnv,NODE_PATH:nodePath,PLAYWRIGHT_BASE_URL:`http://127.0.0.1:${activeStack.frontendPort}`}}));
        return {...result,reportPath:managed.reportPath,autPort:activeStack.frontendPort,executionMode,egressLogPath:activeStack.egressLogPath};
      } finally {if (ownsStack) await activeStack.cleanup();}
    } else if (execution.runner === "cypress") {
      const stack = await startFullSystem({
        rootDir,
        jobId,
        onProgress: onPreparing,
        signal,
        environmentRoot,
      });
      try {
        const runnerRoot = execution.rootDir || rootDir;
        ensureCypressPrerequisites(runnerRoot, stack.frontendPort);
        await onReady?.();
        const cmd = execution.command;
        const result = await dockerRunner.run({
          snapshotPath: runnerRoot,
          command: resolveCypressCommand(runnerRoot, cmd),
          timeoutMs: SYSTEM_TEST_TIMEOUT_MS,
          jobId,
          image: RUNNER_IMAGES.cypress,
          forceHost: true,
          isolatedEnv: true,
          signal,
          env: {
            CYPRESS_BASE_URL: `http://127.0.0.1:${stack.frontendPort}`,
          },
        });
        return {
          ...result,
          reportPath: execution.reportPath,
          autPort: stack.frontendPort,
          executionMode,
        };
      } finally {
        await stack.cleanup();
      }
    } else {
      throw new Error(`Unsupported full-system runner: ${execution.runner}`);
    }
  }
  rootDir = execution.rootDir || rootDir;
  fs.mkdirSync(execution.reportDirectory, { recursive: true });
  if (execution.reportPath && fs.existsSync(execution.reportPath)) {
    fs.unlinkSync(execution.reportPath);
  }

  const configFile = resolveProjectPlaywrightConfig(rootDir, execution);
  const ownsWebServer =
    !measurementPreparation &&
    execution.configPath &&
    execution.runner === "playwright" &&
    configFile &&
    /\bwebServer\s*:/.test(fs.readFileSync(configFile, "utf8"));
  const autRoot = resolveFrontendAutDirectory(rootDir);
  const autPort = ownsWebServer
    ? detectAutPort(autRoot, 4173)
    : await resolveAvailableAutPort(autRoot, 4173);

  if (ownsWebServer) {
    await onPreparing?.(
      20,
      "Installing application dependencies for the Playwright web server...",
    );
    await prepareWebServerDependencies(autRoot, jobId, {
      repositoryRoot: rootDir,
      signal,
    });
  }

  // 1. Prepare minimal mock .env if needed
  await prepareAutEnvironment(autRoot, autPort, jobId);

  // 2. Execute seed data if configured
  await runSeedDataIfPresent({ snapshotDir: autRoot, jobId });

  // 4. Start AUT server & 2-tier healthcheck
  let autHandle = null;
  try {
    if (!ownsWebServer) {
      autHandle = await startAutServer({
        snapshotDir: autRoot,
        repositoryRoot: rootDir,
        port: autPort,
        jobId,
        requireHealthy: true,
        signal,
      });
      if (!autHandle?.started)
        throw new ServiceError(
          "No browser application startup script was found. Use Unit/API tests for a library or API-only project, or include a dev, serve, start or preview script for its web application.",
          422,
        );
    }

    let browserEnv = {};
    if (execution.runner === "playwright") {
      ensurePlaywrightPrerequisites(rootDir, autPort, {
        dependencyRoot: configFile ? path.dirname(configFile) : autRoot,
      });
      await onPreparing?.(30, "Preparing Playwright browsers...");
      browserEnv = await preparePlaywrightBrowsers(rootDir, jobId, { signal });
    } else if (execution.runner === "cypress") {
      ensureCypressPrerequisites(rootDir, autPort);
    }

    let command = execution.command;
    if (configFile && execution.runner === "playwright") {
      const wrapperPath = path.join(
        execution.reportDirectory,
        "playwright.config.mjs",
      );
      const baseURL = `http://localhost:${autPort}`;
      fs.writeFileSync(
        wrapperPath,
        `import config from ${JSON.stringify(pathToFileURL(configFile).href)};
import path from 'node:path';
const root = ${JSON.stringify(path.dirname(configFile))};
const managedServer = ${Boolean(autHandle?.started)};
const isChromiumUse = (u, projName = '') => { const bn = u?.browserName || u?.defaultBrowserType; return bn ? bn === 'chromium' : !/firefox|webkit|safari/i.test(String(projName || '')); };
const withPerms = (u, projName = '') => isChromiumUse(u, projName) ? { ...u, permissions: Array.from(new Set([...(u?.permissions || []), 'clipboard-read', 'clipboard-write'])) } : u;
const rawUse = {...config.use, ...(managedServer ? {baseURL: ${JSON.stringify(baseURL)}} : {}), screenshot: 'on'};
const use = config.projects?.length ? rawUse : withPerms(rawUse);
const server = item => ({...item, cwd: path.resolve(root, item.cwd || '.')});
const webServer = managedServer ? undefined : (Array.isArray(config.webServer) ? config.webServer.map(server) : config.webServer ? server(config.webServer) : undefined);
export default {...config, testDir: path.resolve(root, config.testDir || '.'), outputDir: path.resolve(root, config.outputDir || 'test-results'), webServer, use,
  projects: config.projects?.map(project => ({...project, testDir: path.resolve(root, project.testDir || config.testDir || '.'), outputDir: path.resolve(root, project.outputDir || config.outputDir || 'test-results'), use: withPerms({...rawUse, ...project.use, ...(managedServer ? {baseURL: ${JSON.stringify(baseURL)}} : {}), screenshot: 'on'}, project.name)}))};`,
        "utf8",
      );
      command = command.replace(/ --config(?:=|\s+)(?:"[^"]*"|\S+)/g, "");
      const redirection = command.indexOf(" > ");
      const configArg = ` --config="${path.relative(rootDir, wrapperPath).replace(/\\/g, "/")}"`;
      command =
        redirection < 0
          ? command + configArg
          : command.slice(0, redirection) +
            configArg +
            command.slice(redirection);
    }

    const serverNodeModules = fileURLToPath(
      new URL("../../node_modules/", import.meta.url),
    );
    const hasLocalPlaywright =
      fs.existsSync(path.join(rootDir, "node_modules", "@playwright", "test")) ||
      fs.existsSync(path.join(rootDir, "node_modules", "playwright", "cli.js"));
    const nodePath = [
      path.join(rootDir, "node_modules"),
      path.join(rootDir, "client", "node_modules"),
      path.join(rootDir, "server", "node_modules"),
      path.join(rootDir, "apps", "web", "node_modules"),
      path.join(rootDir, "apps", "api", "node_modules"),
      ...(hasLocalPlaywright ? [] : [serverNodeModules]),
    ]
      .filter((p) => fs.existsSync(p))
      .join(path.delimiter);

    await onReady?.();

    let managed = null;
    if (execution.runner === "playwright" && execution.testDirectory) {
      managed = prepareSystemPlaywright({
        rootDir,
        execution,
        executionMode,
        frontendPort: autPort,
        runKey: crypto.randomUUID(),
        testFile: execution.testFile,
        configPath: configFile,
        managedServer: Boolean(autHandle?.started),
        measurementPreparation,
        assertionBindings,
        headed: Boolean(execution.headed),
      });
      command = managed.command;
    }
    if (execution.runner === "playwright" && execution.testFile && !managed) {
      const selectedFile = path
        .relative(rootDir, execution.testFile)
        .replace(/\\/g, "/")
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const redirection = command.indexOf(" > ");
      const fileArg = ` "${selectedFile}"`;
      command =
        redirection < 0
          ? command + fileArg
          : command.slice(0, redirection) +
            fileArg +
            command.slice(redirection);
    }

    const finalCommand =
      execution.runner === "playwright"
        ? resolvePlaywrightCommand(rootDir, command)
        : resolveCypressCommand(rootDir, command);

    const result = await streamPlaywrightEvents(managed, onEvent, () =>
      dockerRunner.run({
        snapshotPath: rootDir,
        command: finalCommand,
        timeoutMs: SYSTEM_TEST_TIMEOUT_MS,
        signal,
        jobId,
        image: RUNNER_IMAGES[execution.runner],
        forceHost: true,
        isolatedEnv: true,
        env: {
          ...browserEnv,
          NODE_PATH: nodePath,
          PLAYWRIGHT_BASE_URL: `http://localhost:${autPort}`,
          CYPRESS_BASE_URL: `http://localhost:${autPort}`,
        },
      }),
    );
    return {
      ...result,
      autPort,
      ...(managed ? { reportPath: managed.reportPath } : {}),
      executionMode,
    };
  } finally {
    // 4. Safely terminate AUT server and release port
    if (autHandle?.started && autHandle?.pid) {
      await stopAutServer(autHandle.pid, autHandle.port, jobId);
    }
  }
};
