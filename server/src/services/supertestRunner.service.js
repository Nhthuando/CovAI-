import fs from "fs";
import net from "net";
import path from "path";
import { createRequire } from "module";
import { dockerRunner } from "./dockerRunner.service.js";
import { addJobLog } from "./job.service.js";
import { ServiceError } from "../utils/serviceError.js";
import { resolveProjectRoot } from "../utils/projectRootResolver.js";
import {
  ensureSupertestDatabaseSetupFile,
  ensureSystemDatabaseMockPreload,
} from "./databaseMockTemplate.service.js";
import { prepareIntegrationDatabase } from "./integrationRuntimeDatabase.service.js";
import { getJobAbortSignal } from "./jobCancellation.service.js";
import { buildAutomaticTestEnvironment } from "./fullSystemEnvironment.service.js";

const covaiRequire = createRequire(import.meta.url);

/**
 * Lists dependencies that ship ESM only (e.g. uuid >= 12). Node 22+ can
 * require() them natively, but Jest's module runtime cannot, so a CommonJS app
 * that requires one crashes every suite with "Must use import to load ES Module".
 */
export const findEsmOnlyDependencies = (rootDir) => {
  const found = new Set();
  for (const sub of ["", "server", "backend", "api"]) {
    const pkgDir = path.join(rootDir, sub);
    let pkg;
    try {
      pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
    } catch (_) {
      continue;
    }
    const names = Object.keys({ ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) });
    for (const name of names) {
      for (const base of [pkgDir, rootDir]) {
        const depPkgPath = path.join(base, "node_modules", name, "package.json");
        if (!fs.existsSync(depPkgPath)) continue;
        try {
          const dep = JSON.parse(fs.readFileSync(depPkgPath, "utf8"));
          const exportsText = JSON.stringify(dep.exports || {});
          const hasCjsEntry =
            /"require"/.test(exportsText) ||
            /\.cjs"/.test(exportsText) ||
            String(dep.main || "").endsWith(".cjs");
          if (dep.type === "module" && !hasCjsEntry) found.add(name);
        } catch (err) {
          console.warn(`[SupertestRunner] Could not read ${depPkgPath}: ${err.message}`);
        }
        break;
      }
    }
  }
  return [...found];
};

/**
 * Writes a temporary Jest config that lets babel-jest turn the given ESM-only
 * packages into CommonJS. Returns the config path, or null when not possible.
 */
export const writeEsmInteropJestConfig = (rootDir, packages) => {
  if (!packages.length) return null;
  let babelJestPath;
  let modulesCjsPath;
  try {
    babelJestPath = covaiRequire.resolve("babel-jest");
    modulesCjsPath = covaiRequire.resolve("@babel/plugin-transform-modules-commonjs");
  } catch (err) {
    console.warn(`[SupertestRunner] ESM interop unavailable: ${err.message}`);
    return null;
  }
  const escaped = packages.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const config = {
    rootDir,
    transform: {
      "^.+\\.[cm]?js$": [
        babelJestPath,
        { babelrc: false, configFile: false, plugins: [modulesCjsPath] },
      ],
    },
    transformIgnorePatterns: [`/node_modules/(?!(${escaped.join("|")})/)`],
  };
  const dir = path.join(rootDir, ".covai-temp");
  fs.mkdirSync(dir, { recursive: true });
  const configPath = path.join(dir, "covai.jest.esm-interop.config.json");
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2), "utf8");
  return configPath;
};

const SUPERTEST_TIMEOUT_MS = 10 * 60 * 1000;

const quoteForShell = (value) => {
  if (!value) return '""';
  const str = String(value);
  // Safe alphanumeric path with no spaces doesn't need quotes
  if (/^[a-zA-Z0-9_\-./\\]+$/.test(str)) {
    return str;
  }
  // On Windows cmd.exe, single quotes are NOT stripped and get passed as literal characters into filename.
  // Use double quotes on Windows.
  if (process.platform === "win32") {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return `'${str.replaceAll("'", "'\\''")}'`;
};

const readPkg = (dir) => {
  const packageJsonPath = path.join(dir, "package.json");
  if (!fs.existsSync(packageJsonPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
  } catch (_) {
    return null;
  }
};

const shouldUseNodeJestDirect = (rootDir, testFiles = []) => {
  const pkgDirs = [
    rootDir,
    path.join(rootDir, "server"),
    path.join(rootDir, "backend"),
    path.join(rootDir, "api"),
  ];
  for (const dir of pkgDirs) {
    const pkg = readPkg(dir);
    if (pkg?.type === "module") return true;
    if (
      [
        "jest.config.mjs",
        "jest.config.js",
        "jest.config.cjs",
        "jest.config.ts",
      ].some(
        (name) => fs.existsSync(path.join(dir, name)) && name.endsWith(".mjs"),
      )
    ) {
      return true;
    }
  }

  for (const rel of testFiles) {
    try {
      const abs = path.isAbsolute(rel) ? rel : path.join(rootDir, rel);
      if (fs.existsSync(abs)) {
        const content = fs.readFileSync(abs, "utf8");
        if (/^\s*import\s+.+\s+from\s+['"]/m.test(content)) {
          return true;
        }
      }
    } catch (_) {}
  }

  return false;
};

const resolveJestBinPath = (rootDir) => {
  const candidates = [
    path.join(rootDir, "node_modules", "jest", "bin", "jest.js"),
    path.join(rootDir, "server", "node_modules", "jest", "bin", "jest.js"),
    path.join(rootDir, "backend", "node_modules", "jest", "bin", "jest.js"),
    path.join(rootDir, "api", "node_modules", "jest", "bin", "jest.js"),
    ...(process.platform !== "win32"
      ? ["/app/node_modules/jest/bin/jest.js"]
      : []),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
};

const formatJestBinArg = (resolvedRoot, jestBinPath) => {
  const rel = path.relative(resolvedRoot, jestBinPath).replace(/\\/g, "/");
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return jestBinPath.replace(/\\/g, "/");
  }
  return rel;
};

const findBackendJestConfig = (rootDir) => {
  const configNames = ["jest.config.js", "jest.config.mjs", "jest.config.cjs"];
  for (const sub of ["server", "backend", "api"]) {
    for (const name of configNames) {
      const cand = path.join(rootDir, sub, name);
      if (fs.existsSync(cand)) return cand;
    }
  }
  return null;
};

const assertValidRootDir = (rootDir) => {
  if (!rootDir || typeof rootDir !== "string" || rootDir.trim().length === 0) {
    throw new ServiceError("Project root directory is required", 400);
  }

  const resolvedRoot = path.resolve(rootDir);
  if (
    !fs.existsSync(resolvedRoot) ||
    !fs.statSync(resolvedRoot).isDirectory()
  ) {
    throw new ServiceError(
      "Project root directory does not exist or is not a directory",
      400,
    );
  }

  return resolvedRoot;
};

const allocateFreeLoopbackPort = () =>
  new Promise((resolve) => {
    try {
      const srv = net.createServer();
      srv.unref();
      srv.on("error", () => resolve(4591));
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        const port = typeof addr === "object" && addr?.port ? addr.port : 4591;
        srv.close(() => resolve(port));
      });
    } catch (_) {
      resolve(4591);
    }
  });

/** Execute only Supertest test files in an isolated test environment. */
export const runSupertest = async (
  jobId,
  rootDir,
  jestConfigPath,
  supertestFiles = [],
  options = {},
) => {
  if (!Array.isArray(supertestFiles)) {
    throw new ServiceError("supertestFiles must be an array", 400);
  }

  const resolvedRoot = assertValidRootDir(resolveProjectRoot(rootDir));
  if (supertestFiles.length === 0) {
    throw new ServiceError("No Supertest test files were supplied", 422);
  }

  const normalizedFiles = supertestFiles
    .map((file) => {
      if (!file || typeof file !== "string") {
        throw new ServiceError(
          "Supertest file paths must be valid strings",
          400,
        );
      }
      const resolvedFile = path.resolve(file);
      const relativePath = path.relative(resolvedRoot, resolvedFile);
      if (relativePath.startsWith("..") || path.isAbsolute(relativePath)) {
        throw new ServiceError(
          `Supertest file is outside the project root: ${file}`,
          400,
        );
      }
      return path.relative(resolvedRoot, resolvedFile).replace(/\\/g, "/");
    })
    .filter(
      (file) => file && !file.startsWith("../") && !path.isAbsolute(file),
    );

  if (normalizedFiles.length === 0) {
    throw new ServiceError(
      "Supertest files must be inside the project root",
      400,
    );
  }

  const candidateSubdirs = [
    "",
    "server",
    "backend",
    "api",
    "apps/api",
    "apps/server",
    "apps/backend",
    "packages/api",
  ];
  const resolveVitestBinPath = (baseRoot) => {
    for (const sub of candidateSubdirs) {
      const cand = path.join(baseRoot, sub, "node_modules", "vitest", "vitest.mjs");
      if (fs.existsSync(cand)) return cand;
    }
    return null;
  };
  const isVitestIntegrationFile = (rel) => {
    try {
      const abs = path.resolve(resolvedRoot, rel);
      if (!fs.existsSync(abs)) return false;
      const head = fs.readFileSync(abs, "utf8").slice(0, 8192);
      return /\bfrom\s+['"]vitest['"]|\bimport\s*\(\s*['"]vitest['"]|\bvi\s*\.\s*(?:fn|mock|spyOn|hoisted|stubGlobal|useFakeTimers)\b/.test(
        head,
      );
    } catch (_) {
      return false;
    }
  };
  const vitestNormalizedFiles = normalizedFiles.filter(isVitestIntegrationFile);
  const jestNormalizedFiles = normalizedFiles.filter((f) => !isVitestIntegrationFile(f));
  const vitestBinPath = resolveVitestBinPath(resolvedRoot);

  const testArgs = (jestNormalizedFiles.length > 0 ? jestNormalizedFiles : normalizedFiles)
    .map(quoteForShell)
    .join(" ");
  const usesEsm = shouldUseNodeJestDirect(resolvedRoot, normalizedFiles);
  const jestBinPath = resolveJestBinPath(resolvedRoot);
  const covaiServerNodeModules = path.resolve(
    path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")),
    "../../node_modules",
  );
  const nodePathCandidates = [
    ...(process.platform !== "win32" ? ["/app/node_modules"] : []),
    ...candidateSubdirs.map((sub) => path.join(resolvedRoot, sub, "node_modules")),
    ...(process.env.NODE_ENV !== "test" && fs.existsSync(covaiServerNodeModules)
      ? [covaiServerNodeModules]
      : []),
  ].filter((p) => fs.existsSync(p));

  const hasExplicitStripeMock = normalizedFiles.some((rel) => {
    try {
      const abs = path.resolve(resolvedRoot, rel);
      if (!fs.existsSync(abs)) return false;
      const src = fs.readFileSync(abs, "utf8");
      return /(?:unstable_mockModule|mock)\s*\(\s*['"]stripe['"]/.test(src);
    } catch (_) {
      return false;
    }
  });
  const hasExplicitGenAiMock = normalizedFiles.some((rel) => {
    try {
      const abs = path.resolve(resolvedRoot, rel);
      if (!fs.existsSync(abs)) return false;
      const src = fs.readFileSync(abs, "utf8");
      return /(?:unstable_mockModule|mock)\s*\(\s*['"]@google\/generative-ai['"]/.test(
        src,
      );
    } catch (_) {
      return false;
    }
  });

  const allocatedDefaultPort = options?.port
    ? String(options.port)
    : String(await allocateFreeLoopbackPort());

  const env = {
    CI: "true",
    NODE_ENV: "test",
    COVAI_JOB_ID: jobId || "",
    COVAI_EVIDENCE_SHARD_MODE: "jsonl",
    ...(options?.databaseUrl || process.env.TEST_DATABASE_URL
      ? { DATABASE_URL: options?.databaseUrl || process.env.TEST_DATABASE_URL }
      : {}),
    PORT: allocatedDefaultPort,
    STRIPE_SECRET_KEY:
      process.env.STRIPE_SECRET_KEY || "sk_test_covai_mock_secret_key_12345",
    STRIPE_API_KEY:
      process.env.STRIPE_API_KEY || "sk_test_covai_mock_api_key_12345",
    GEMINI_API_KEY:
      process.env.GEMINI_API_KEY || "covai_mock_gemini_api_key_12345",
    GOOGLE_API_KEY:
      process.env.GOOGLE_API_KEY || "covai_mock_google_api_key_12345",
    ...(hasExplicitStripeMock ? { COVAI_SKIP_STRIPE_MOCK: "true" } : {}),
    ...(hasExplicitGenAiMock ? { COVAI_SKIP_GENAI_MOCK: "true" } : {}),
    ...(nodePathCandidates.length > 0
      ? { NODE_PATH: nodePathCandidates.join(path.delimiter) }
      : {}),
    ...(usesEsm ? { NODE_OPTIONS: "--experimental-vm-modules" } : {}),
  };
  if (
    process.env.NODE_ENV !== "test" &&
    fs.existsSync(path.join(covaiServerNodeModules, ".bin"))
  ) {
    const basePath = process.env.PATH || "";
    const hostBin = path.join(covaiServerNodeModules, ".bin");
    env.PATH = basePath ? `${basePath}${path.delimiter}${hostBin}` : hostBin;
  }
  // NODE_OPTIONS already carries --experimental-vm-modules when usesEsm is true,
  // so npx --no-install jest inherits it without passing `npx` as a script to `node`.
  const jestBinary = jestBinPath
    ? `${quoteForShell(process.execPath)} ${usesEsm ? "--experimental-vm-modules " : ""}${quoteForShell(formatJestBinArg(resolvedRoot, jestBinPath))}`
    : "npx --no-install jest";

  const coverageDir = path.join(resolvedRoot, "coverage", "integration");
  if (!fs.existsSync(coverageDir)) {
    fs.mkdirSync(coverageDir, { recursive: true });
  }
  const resultsPath = path.join(coverageDir, "test-results.json");
  // Remove stale results and evidence files from previous runs so a failed run does not report false success
  if (fs.existsSync(resultsPath)) {
    try {
      fs.unlinkSync(resultsPath);
    } catch (_) {}
  }
  const evidencePath = path.join(coverageDir, "runtime-evidence.json");
  if (fs.existsSync(evidencePath)) {
    try {
      fs.unlinkSync(evidencePath);
    } catch (_) {}
  }
  const tempEvidencePath = path.join(
    resolvedRoot,
    ".covai-temp",
    "runtime-evidence.json",
  );
  if (fs.existsSync(tempEvidencePath)) {
    try {
      fs.unlinkSync(tempEvidencePath);
    } catch (_) {}
  }
  const relativeResultsPath = path
    .relative(resolvedRoot, resultsPath)
    .replace(/\\/g, "/");

  const abortSignal = options?.signal || getJobAbortSignal(jobId);
  let dbSession = null;
  let esmPreloadSession = null;
  const tempEsmPkgMarkers = [];
  let esmInteropConfigPath = null;
  let filterWrapperConfigPath = null;
  // Clean up any stale per-PID JSONL evidence shards from previous runs.
  for (const shardDir of [coverageDir, path.join(resolvedRoot, ".covai-temp")]) {
    try {
      if (fs.existsSync(shardDir)) {
        for (const f of fs.readdirSync(shardDir)) {
          if (/^runtime-evidence\.\d+\.jsonl$/.test(f)) {
            fs.unlinkSync(path.join(shardDir, f));
          }
        }
      }
    } catch (_) {}
  }
  try {
    if (!options?.databaseUrl && options?.useLiveDatabase !== false) {
      const databaseStageStartedAt = Date.now();
      dbSession = await prepareIntegrationDatabase({
        jobId,
        rootDir: resolvedRoot,
        signal: abortSignal,
      });
      await addJobLog(
        jobId,
        "INFO",
        `[SUPERTEST] Integration database preparation completed in ${Date.now() - databaseStageStartedAt}ms (${dbSession?.mode || "none"}).`,
      ).catch(() => {});
      if (dbSession?.active && dbSession.environment) {
        Object.assign(env, dbSession.environment);
      }
    }

    // Auto-synthesize deterministic JWT/pepper/cookie secrets and loopback CORS/API URLs
    // for projects with strict startup env validation (e.g. Zod/Envalid/Joi env schemas).
    try {
      const envSourceFiles = [];
      for (const sub of candidateSubdirs) {
        const subSrc = path.join(resolvedRoot, sub, "src");
        if (!fs.existsSync(subSrc)) continue;
        const walkEnvSrc = (dir, depth = 0) => {
          if (depth > 3 || envSourceFiles.length >= 60) return;
          for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
            if (ent.name === "node_modules" || ent.name.startsWith(".")) continue;
            const full = path.join(dir, ent.name);
            if (ent.isDirectory()) walkEnvSrc(full, depth + 1);
            else if (/\.(?:[cm]?[jt]s)$/.test(ent.name) && fs.statSync(full).size <= 48_000) {
              envSourceFiles.push({
                path: path.relative(resolvedRoot, full).replace(/\\/g, "/"),
                content: fs.readFileSync(full, "utf8"),
              });
            }
          }
        };
        walkEnvSrc(subSrc, 0);
      }
      if (envSourceFiles.length > 0) {
        const synthesized = buildAutomaticTestEnvironment({
          files: envSourceFiles,
          env,
          backendUrl: `http://localhost:${allocatedDefaultPort}`,
          frontendUrl: "http://localhost:3000",
        });
        for (const [k, v] of Object.entries(synthesized)) {
          if (k === "NODE_ENV" || k === "PORT") continue;
          if (!env[k] && typeof v === "string" && v) env[k] = v;
        }
        if (!env.REDIS_URL && envSourceFiles.some((f) => /\bREDIS_URL\b/.test(f.content))) {
          env.REDIS_URL = process.env.REDIS_URL || "redis://127.0.0.1:6379";
        }
      }
    } catch (_) {}

    if (usesEsm && !dbSession?.useLiveDatabase) {
      try {
        esmPreloadSession = ensureSystemDatabaseMockPreload(resolvedRoot, {
          tempSubdir: ".covai-temp/supertest-esm-mock",
        });
        env.NODE_OPTIONS =
          `${env.NODE_OPTIONS || "--experimental-vm-modules"} ${esmPreloadSession.requireFlag}`.trim();
      } catch (_) {}

      // If any ESM test file (.js) sits outside the backend subpackage (e.g. repo/tests/integration/*.test.js
      // where root package.json lacks "type": "module"), place a temporary {"type": "module"} marker in its dir
      // so Node's ESM VM module loader executes `import` without SyntaxError, and clean it in finally.
      for (const relTest of normalizedFiles) {
        try {
          const absTest = path.resolve(resolvedRoot, relTest);
          const testDir = path.dirname(absTest);
          const pkgMarker = path.join(testDir, "package.json");
          if (fs.existsSync(absTest) && !fs.existsSync(pkgMarker)) {
            const content = fs.readFileSync(absTest, "utf8");
            if (/^\s*import\s+.+\s+from\s+['"]/m.test(content)) {
              fs.writeFileSync(
                pkgMarker,
                JSON.stringify({ type: "module" }, null, 2) + "\n",
                "utf8",
              );
              tempEsmPkgMarkers.push(pkgMarker);
            }
          }
        } catch (_) {}
      }
    }

    let setupArgs = "";
    try {
      const useLiveDb = Boolean(dbSession?.useLiveDatabase);
      const setupFileInfo = ensureSupertestDatabaseSetupFile(resolvedRoot, {
        disableDatabaseMock: useLiveDb,
      });
      if (setupFileInfo?.absolutePath) {
        const cleanAbs = setupFileInfo.absolutePath.replace(/\\/g, "/");
        setupArgs = ` --setupFilesAfterEnv=${quoteForShell(cleanAbs)}`;
        const dbModeLabel = useLiveDb
          ? `live ephemeral ${dbSession.engine || "service"} (DB mocks disabled)`
          : `schema-aware mock DB (${setupFileInfo.dbInfo?.primaryType || dbSession?.engine || "in-memory"})`;
        await addJobLog(
          jobId,
          "INFO",
          `[SUPERTEST] Injected runtime setup: ${setupFileInfo.relativePath} (${dbModeLabel})`,
        ).catch(() => {});
      }
    } catch (setupErr) {
      console.warn(
        "[SupertestRunner] Could not create setup file:",
        setupErr.message,
      );
    }

    const relCovDir =
      path.relative(resolvedRoot, coverageDir).replace(/\\/g, "/") ||
      "coverage/integration";
    // Use parallel Jest workers across multiple files when running against in-memory mocks;
    // keep --runInBand for single-file runs or live shared DB containers.
    const workerFlag =
      normalizedFiles.length > 1 && !dbSession?.useLiveDatabase
        ? "--maxWorkers=50%"
        : "--runInBand";
    let jestCmd = `${jestBinary} ${workerFlag} --testEnvironment=node --coverage --coverageDirectory=${quoteForShell(path.resolve(coverageDir).replace(/\\/g, "/"))} --coverageReporters=json-summary --coverageReporters=json --coverageReporters=lcov --json --outputFile=${quoteForShell(resultsPath.replace(/\\/g, "/"))} --forceExit --testTimeout=30000${setupArgs}`;
    const requestedTestNamePattern =
      typeof options?.testNamePattern === "string"
        ? options.testNamePattern.trim()
        : "";
    let deferredLongTestNamePattern = null;
    if (requestedTestNamePattern && requestedTestNamePattern.length <= 1500) {
      jestCmd += ` --testNamePattern=${quoteForShell(requestedTestNamePattern)}`;
    } else if (requestedTestNamePattern) {
      // Avoid Windows cmd.exe 8191-char limit by writing testNamePattern into a temp Jest config file.
      deferredLongTestNamePattern = requestedTestNamePattern;
    }
    if (nodePathCandidates.length > 0) {
      for (const modDir of nodePathCandidates) {
        jestCmd += ` --modulePaths=${quoteForShell(modDir.replace(/\\/g, "/"))}`;
      }
    }
    jestCmd += ` --runTestsByPath ${testArgs}`;

    const effectiveConfigPath =
      // Framework detection reports the Playwright config once System tests are applied; Jest cannot load it.
      (/(?:^|[\\/])(?:playwright|vitest|cypress)[^\\/]*\.config\./i.test(jestConfigPath || "")
        ? null
        : jestConfigPath) || findBackendJestConfig(resolvedRoot);
    if (effectiveConfigPath) {
      const resolvedConfig = path.isAbsolute(effectiveConfigPath)
        ? effectiveConfigPath
        : path.resolve(resolvedRoot, effectiveConfigPath);
      const relativeConfig = path
        .relative(resolvedRoot, resolvedConfig)
        .replace(/\\/g, "/");
      const lowerConfig = relativeConfig.toLowerCase();

      let isFrontendConfig =
        lowerConfig.startsWith("client/") ||
        lowerConfig.startsWith("frontend/") ||
        lowerConfig.startsWith("ui/") ||
        lowerConfig.startsWith("web/");
      if (!isFrontendConfig && fs.existsSync(resolvedConfig)) {
        try {
          const configContent = fs.readFileSync(resolvedConfig, "utf8");
          if (
            configContent.includes("jsdom") ||
            configContent.includes("jest-environment-jsdom")
          ) {
            isFrontendConfig = true;
          }
        } catch (_) {}
      }

      if (isFrontendConfig) {
        await addJobLog(
          jobId,
          "WARN",
          `[SUPERTEST] Ignored client-side Jest config (${relativeConfig}) for server integration tests. Running with default Node test environment.`,
        ).catch(() => {});
      } else if (
        relativeConfig &&
        !relativeConfig.startsWith("../") &&
        !path.isAbsolute(relativeConfig)
      ) {
        jestCmd += ` --config=${quoteForShell(relativeConfig)}`;
        // If Jest config lives in a subpackage (e.g. server/jest.config.js), Jest sets default
        // roots to [dirname(config)] and silently drops test files outside it (e.g. root tests/integration/*).
        // Explicitly expand --roots when any test file lies outside the config directory.
        const configDir = path.dirname(resolvedConfig);
        const hasTestsOutsideConfigDir = normalizedFiles.some((relTest) => {
          const relToCfg = path.relative(
            configDir,
            path.resolve(resolvedRoot, relTest),
          );
          return relToCfg.startsWith("..") || path.isAbsolute(relToCfg);
        });
        if (hasTestsOutsideConfigDir) {
          jestCmd += ` --roots=${quoteForShell(resolvedRoot.replace(/\\/g, "/"))}`;
          if (path.resolve(configDir) !== path.resolve(resolvedRoot)) {
            jestCmd += ` --roots=${quoteForShell(configDir.replace(/\\/g, "/"))}`;
          }
        }
      }
    }

    // CommonJS app without its own Jest config that requires an ESM-only
    // package (uuid >= 12, nanoid, ...): let babel-jest convert just those.
    if (!effectiveConfigPath && !usesEsm) {
      const esmOnly = findEsmOnlyDependencies(resolvedRoot);
      if (esmOnly.length > 0) {
        esmInteropConfigPath = writeEsmInteropJestConfig(resolvedRoot, esmOnly);
        if (esmInteropConfigPath) {
          jestCmd += ` --config=${quoteForShell(esmInteropConfigPath.replace(/\\/g, "/"))}`;
          // dockerRunner defaults NODE_OPTIONS to --experimental-vm-modules; with
          // it Jest refuses require() of a "type": "module" package before
          // babel-jest can transform it. A CommonJS run does not need it.
          env.NODE_OPTIONS = "";
          await addJobLog(
            jobId,
            "INFO",
            `[SUPERTEST] Transforming ESM-only dependencies for Jest: ${esmOnly.join(", ")}`,
          ).catch(() => {});
        }
      }
    }

    // If testNamePattern exceeded CLI length limits, write a wrapper Jest config file
    // that preserves any selected base config and applies testNamePattern cleanly.
    if (deferredLongTestNamePattern) {
      try {
        const existingConfigMatch = jestCmd.match(/ --config=("[^"]+"|\S+)/);
        let baseConfigFile = null;
        if (existingConfigMatch) {
          baseConfigFile = existingConfigMatch[1].replace(/^"|"$/g, "");
          jestCmd = jestCmd.replace(existingConfigMatch[0], "");
        }
        filterWrapperConfigPath = path.join(resolvedRoot, ".covai-jest-filter.config.cjs");
        const baseLoader = baseConfigFile
          ? `const rawBase = require(${JSON.stringify(path.resolve(resolvedRoot, baseConfigFile))});\nconst base = (rawBase && rawBase.default) ? rawBase.default : (rawBase || {});`
          : `const base = {};`;
        const wrapperSource = `${baseLoader}\nmodule.exports = { ...base, testNamePattern: ${JSON.stringify(deferredLongTestNamePattern)} };\n`;
        fs.writeFileSync(filterWrapperConfigPath, wrapperSource, "utf8");
        jestCmd += ` --config=${quoteForShell(".covai-jest-filter.config.cjs")}`;
      } catch (filterCfgErr) {
        console.warn("[SupertestRunner] Could not write filter Jest config:", filterCfgErr?.message || filterCfgErr);
      }
    }

    await addJobLog(
      jobId,
      "INFO",
      "[SUPERTEST] Starting isolated integration tests.",
    ).catch(() => {});

    // Dependency preparation already runs Prisma generate for this pipeline.
    // Keep this fallback for direct callers, but do not generate a second time
    // during the normal coverage job.
    if (!options?.skipPrismaGenerate && !dbSession?.prismaSynced) {
      try {
        const { detectAndRunPrismaGenerate } =
          await import("./runTestsJob.service.js");
        await detectAndRunPrismaGenerate(jobId, resolvedRoot);
      } catch (_) {}
    }

    const startedAt = Date.now();
    let result;
    const timeoutBudgetMs = Number.isFinite(options?.timeoutMs)
      ? Math.max(30_000, Math.min(SUPERTEST_TIMEOUT_MS, options.timeoutMs))
      : SUPERTEST_TIMEOUT_MS;
    try {
      if (vitestNormalizedFiles.length > 0 && vitestBinPath && jestNormalizedFiles.length === 0) {
        const owningSub =
          candidateSubdirs
            .filter(Boolean)
            .find((sub) =>
              vitestNormalizedFiles.every((f) => f.startsWith(`${sub}/`)),
            ) || "";
        const vitestWorkDir = owningSub
          ? path.join(resolvedRoot, owningSub)
          : resolvedRoot;
        const vitestConfigCand = [
          "vitest.integration.config.mjs",
          "vitest.integration.config.js",
          "vitest.integration.config.ts",
          "vitest.config.mjs",
          "vitest.config.js",
          "vitest.config.ts",
        ].find((cfg) => fs.existsSync(path.join(vitestWorkDir, cfg)));
        const relVitestFiles = vitestNormalizedFiles.map((f) =>
          owningSub && f.startsWith(`${owningSub}/`)
            ? f.slice(owningSub.length + 1)
            : f,
        );
        const vitestEnv = { ...env };
        if (vitestEnv.NODE_OPTIONS) {
          vitestEnv.NODE_OPTIONS = vitestEnv.NODE_OPTIONS
            .replace(/--experimental-vm-modules/g, "")
            .trim();
          if (!vitestEnv.NODE_OPTIONS) delete vitestEnv.NODE_OPTIONS;
        }
        const vitestCmdParts = [
          quoteForShell(process.execPath),
          quoteForShell(vitestBinPath.replace(/\\/g, "/")),
          "run",
          ...(vitestConfigCand ? ["--config", quoteForShell(vitestConfigCand)] : []),
          "--passWithNoTests",
          "--reporter=default",
          "--reporter=json",
          `--outputFile=${quoteForShell(resultsPath.replace(/\\/g, "/"))}`,
          "--coverage.enabled=true",
          "--coverage.provider=v8",
          `--coverage.reportsDirectory=${quoteForShell(path.resolve(coverageDir).replace(/\\/g, "/"))}`,
          "--coverage.reporter=json-summary",
          "--coverage.reporter=json",
          "--coverage.reporter=lcov",
          "--coverage.reportOnFailure=true",
          ...(requestedTestNamePattern
            ? ["-t", quoteForShell(requestedTestNamePattern)]
            : []),
          ...relVitestFiles.map(quoteForShell),
        ];
        result = await dockerRunner.run({
          snapshotPath: vitestWorkDir,
          command: vitestCmdParts.join(" "),
          timeoutMs: timeoutBudgetMs,
          jobId,
          env: vitestEnv,
          signal: abortSignal,
        });
      } else {
        result = await dockerRunner.run({
          snapshotPath: resolvedRoot,
          command: jestCmd,
          timeoutMs: timeoutBudgetMs,
          jobId,
          env,
          signal: abortSignal,
        });
      }
    } catch (error) {
      await addJobLog(
        jobId,
        "ERROR",
        `[SUPERTEST] Runner error: ${error.message}`,
      ).catch(() => {});
      throw error;
    }

    // Merge per-PID JSONL runtime evidence shards into runtime-evidence.json.
    for (const [shardDir, targetJson] of [
      [coverageDir, evidencePath],
      [path.join(resolvedRoot, ".covai-temp"), tempEvidencePath],
    ]) {
      try {
        if (!fs.existsSync(shardDir)) continue;
        const shards = fs
          .readdirSync(shardDir)
          .filter((f) => /^runtime-evidence\.\d+\.jsonl$/.test(f))
          .sort();
        if (shards.length === 0) continue;
        const merged = [];
        for (const shard of shards) {
          const shardPath = path.join(shardDir, shard);
          const raw = fs.readFileSync(shardPath, "utf8");
          for (const line of raw.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
              merged.push(JSON.parse(trimmed));
            } catch (_) {}
          }
          try {
            fs.unlinkSync(shardPath);
          } catch (_) {}
        }
        fs.writeFileSync(targetJson, JSON.stringify(merged, null, 2), "utf8");
      } catch (mergeErr) {
        console.warn("[SupertestRunner] Evidence shard merge warning:", mergeErr?.message || mergeErr);
      }
    }

    if (!result.success && result.exitCode === null) {
      const message = `[SUPERTEST] Integration tests failed (process terminated unexpectedly).`;
      await addJobLog(jobId, "ERROR", message).catch(() => {});
      throw new ServiceError(message, 422);
    }

    if (result.exitCode !== 0) {
      await addJobLog(
        jobId,
        "WARN",
        `[SUPERTEST] Integration tests failed with exit code ${result.exitCode}. Proceeding to parse results.`,
      ).catch(() => {});
    } else {
      await addJobLog(
        jobId,
        "INFO",
        "[SUPERTEST] Integration tests completed successfully.",
      ).catch(() => {});
    }

    return {
      exitCode: result.exitCode,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      executionTimeMs: Date.now() - startedAt,
      coverageDir,
    };
  } finally {
    if (filterWrapperConfigPath) {
      try {
        fs.rmSync(filterWrapperConfigPath, { force: true });
      } catch (err) {
        console.warn(`[SupertestRunner] Could not remove ${filterWrapperConfigPath}: ${err.message}`);
      }
    }
    if (esmInteropConfigPath) {
      try {
        fs.rmSync(esmInteropConfigPath, { force: true });
      } catch (err) {
        console.warn(`[SupertestRunner] Could not remove ${esmInteropConfigPath}: ${err.message}`);
      }
    }
    for (const marker of tempEsmPkgMarkers) {
      try {
        if (fs.existsSync(marker)) fs.unlinkSync(marker);
      } catch (_) {}
    }
    if (esmPreloadSession?.cleanup) {
      await esmPreloadSession.cleanup().catch(() => {});
    }
    if (dbSession?.cleanup) {
      try {
        await dbSession.cleanup();
        if (dbSession.active) {
          await addJobLog(
            jobId,
            "INFO",
            "[SUPERTEST] Cleaned up isolated ephemeral test service(s).",
          ).catch(() => {});
        }
      } catch (cleanupErr) {
        console.warn(
          "[SupertestRunner] Ephemeral DB cleanup warning:",
          cleanupErr.message,
        );
      }
    }
  }
};

export const runSupertestTests = runSupertest;
