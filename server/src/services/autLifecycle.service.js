import fs from "fs";
import crypto from "node:crypto";
import {parse as parseEnvironment} from "dotenv";
import {containedPath} from './fullSystemConfig.service.js';
import {resolveProjectPrismaCli} from '../utils/projectPrismaCli.js';
import path from "path";
import net from "net";
import http from "http";
import { spawn } from "child_process";
import { fileURLToPath } from "url";
import treeKill from "tree-kill";
import { isPsAvailable } from "./dockerRunner.service.js";
import { addJobLog } from "./job.service.js";
import { selectFrontendPackage } from './projectRuntimePlan.service.js';
import { prepareProjectDependencies, redactRuntimeOutput } from './projectDependencies.service.js';
import { redactSystemTestSecrets } from './systemTestSecrets.service.js';
import { dockerRunner } from './dockerRunner.service.js';
import { ServiceError } from '../utils/serviceError.js';
import { autStartupCommand, inferNodeEntryFile } from "../utils/autStartupCommand.js";
import { isolatedProcessEnvironment } from '../utils/isolatedProcessEnvironment.js';
import { isOwnedIsolatedDatabaseHost } from './systemRuntimeResources.service.js';

const safeAddJobLog = async (jobId, level, message) => {
  if (!jobId) return;
  try {
    await addJobLog(jobId, level, message);
  } catch {
    // Ignore logging failures
  }
};

/**
 * Checks whether a given TCP port is actively accepting connections.
 */
const checkSingleHost = (port, host, timeoutMs) => {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => {
      socket.destroy();
      resolve(false);
    });
    socket.connect(port, host);
  });
};

/**
 * Checks whether a given TCP port is actively accepting connections.
 * Checks 127.0.0.1 directly when requested, or races localhost and 127.0.0.1 in parallel
 * so IPv6/IPv4 fallback never adds sequential timeout delays.
 */
export const isPortInUse = async (port, host = "localhost", timeoutMs = 250) => {
  if (host === "127.0.0.1") {
    return checkSingleHost(port, "127.0.0.1", timeoutMs);
  }
  if (host === "localhost") {
    try {
      return await Promise.any([
        checkSingleHost(port, "127.0.0.1", timeoutMs).then((ok) => (ok ? true : Promise.reject())),
        checkSingleHost(port, "localhost", timeoutMs).then((ok) => (ok ? true : Promise.reject())),
      ]);
    } catch {
      return false;
    }
  }
  return checkSingleHost(port, host, timeoutMs);
};

/**
 * Tier 1: Socket Check.
 * Polls the port until it opens or times out.
 */
export const waitForPortOpen = async (port, timeoutMs = 45000, host = "localhost", intervalMs = 150, isExited = () => false) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (isExited()) throw new Error('AUT process exited before opening its port');
    const inUse = await isPortInUse(port, host);
    if (inUse) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`[AUT Healthcheck] Port ${port} did not open within ${timeoutMs / 1000}s`);
};

/**
 * Tier 2: HTTP Verification.
 * Sends a GET request to verify server responsiveness.
 */
export const verifyHttpHealth = (port, pathName = "/", host = "127.0.0.1", timeoutMs = 5000) => {
  return new Promise((resolve) => {
    let timer;
    const finish = result => { clearTimeout(timer); resolve(result); };
    const req = http.get(
      {
        host,
        port,
        path: pathName,
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        const status = res.statusCode || 200;
        if (status >= 200 && status < 500) {
          finish({ healthy: true, status });
        } else {
          finish({ healthy: false, status, warning: true });
        }
      }
    );

    // Bound wall-clock time even if the socket stays active without response headers.
    timer = setTimeout(() => {
      finish({ healthy: false, status: 0, error: "HTTP probe timeout" });
      req.destroy();
    }, timeoutMs);
    req.once("timeout", () => {
      req.destroy();
      finish({ healthy: false, status: 0, error: "HTTP probe timeout" });
    });

    req.once("error", (err) => {
      finish({ healthy: false, status: 0, error: err.message });
    });
  });
};

/** Wait for HTTP readiness after the port opens (dev servers may still be compiling). */
export const waitForHttpHealthy = async ({
  port, healthPath = "/", timeoutMs = 45000, intervalMs = 500,
  probeTimeoutMs = 5000, isExited = () => false, onRetry = async () => {}, allowHttpNotFound = false, allowHttpClientError = false,
}) => {
  const deadline = Date.now() + timeoutMs;
  let result = { healthy: false, status: 0, error: "HTTP readiness timeout" };
  let attempts = 0;
  while (Date.now() < deadline) {
    if (isExited()) throw new Error(`AUT process exited before HTTP readiness at http://127.0.0.1:${port}${healthPath}`);
    result = await verifyHttpHealth(port, healthPath, "127.0.0.1", Math.max(1, Math.min(probeTimeoutMs, deadline - Date.now())));
    if (isExited()) throw new Error(`AUT process exited before HTTP readiness at http://127.0.0.1:${port}${healthPath}`);
    if (result.healthy && (result.status < 400 || allowHttpNotFound && result.status===404 || allowHttpClientError && ![408,429].includes(result.status))) return result;
    if (result.status >= 400 && result.status < 500 && ![408, 429].includes(result.status)) break;
    if (attempts++ === 0) await onRetry(result);
    const remaining = deadline - Date.now();
    if (remaining > 0) await new Promise(resolve => setTimeout(resolve, Math.min(intervalMs, remaining)));
  }
  throw new Error(`AUT healthcheck ${healthPath} at http://127.0.0.1:${port} failed with status ${result.status}${result.error ? ` (${result.error})` : ""} within ${timeoutMs}ms`);
};

/**
 * Automatically detects the port configured in playwright.config or cypress.config,
 * falling back to the default port (4173).
 */
export const detectAutPort = (snapshotDir, defaultPort = 4173) => {
  const candidateDirs = [
    "",
    "client",
    "frontend",
    "web",
    "ui",
    "app",
    "apps/web",
    "apps/frontend",
    "apps/client",
  ];
  const playwrightConfigs = [
    "playwright.config.js",
    "playwright.config.ts",
    "playwright.config.mjs",
    "playwright.config.cjs",
  ];
  const cypressConfigs = [
    "cypress.config.js",
    "cypress.config.ts",
    "cypress.config.mjs",
    "cypress.config.cjs",
  ];

  for (const cand of candidateDirs) {
    const candidatePath = cand ? path.join(snapshotDir, cand) : snapshotDir;

    for (const cfg of playwrightConfigs) {
      const fullPath = path.join(candidatePath, cfg);
      if (fs.existsSync(fullPath)) {
        try {
          const text = fs.readFileSync(fullPath, "utf8");
          const portMatch = text.match(/port:\s*(\d{4,5})/);
          if (portMatch) return parseInt(portMatch[1], 10);
          const urlMatch = text.match(/baseURL:\s*['"]https?:\/\/[^:]+:(\d{4,5})/);
          if (urlMatch) return parseInt(urlMatch[1], 10);
        } catch {
          // Ignore read errors
        }
      }
    }

    for (const cfg of cypressConfigs) {
      const fullPath = path.join(candidatePath, cfg);
      if (fs.existsSync(fullPath)) {
        try {
          const text = fs.readFileSync(fullPath, "utf8");
          const urlMatch = text.match(/baseUrl:\s*['"]https?:\/\/[^:]+:(\d{4,5})/);
          if (urlMatch) return parseInt(urlMatch[1], 10);
        } catch {
          // Ignore read errors
        }
      }
    }

    const viteConfigs = ["vite.config.js", "vite.config.ts", "vite.config.mjs", "vite.config.cjs"];
    for (const vc of viteConfigs) {
      if (fs.existsSync(path.join(candidatePath, vc))) {
        return 5173;
      }
    }
  }

  return defaultPort;
};

const PORT_RESERVATION_TTL_MS = 90_000;
const reservedAutPorts = new Map();
let portAllocationChain = Promise.resolve();

const isPortReservedInProcess = (port, now = Date.now()) => {
  const expiresAt = reservedAutPorts.get(port);
  if (!expiresAt) return false;
  if (expiresAt <= now) {
    reservedAutPorts.delete(port);
    return false;
  }
  return true;
};

/**
 * Releases an in-process port reservation when an AUT server stops or aborts startup.
 */
export const releaseAutPort = (port) => {
  const numericPort = Number(port);
  if (Number.isInteger(numericPort) && numericPort > 0) {
    reservedAutPorts.delete(numericPort);
  }
};

/**
 * Finds an available TCP port starting from the detected or default port.
 * Avoids colliding with host processes (e.g. CovAI dev server on 5173) and
 * serializes concurrent allocations so parallel jobs never claim the same port.
 */
export const resolveAvailableAutPort = (snapshotDir, defaultPort = 4173) => {
  const next = portAllocationChain.then(async () => {
    let preferredPort = detectAutPort(snapshotDir, defaultPort);
    while (isPortReservedInProcess(preferredPort) || (await isPortInUse(preferredPort))) {
      preferredPort += 1;
    }
    reservedAutPorts.set(preferredPort, Date.now() + PORT_RESERVATION_TTL_MS);
    return preferredPort;
  });
  portAllocationChain = next.catch(() => {});
  return next;
};

/**
 * Prepares local development defaults without fabricating external credentials.
 */
export const prepareAutEnvironment = async (snapshotDir, port = 4173, jobId = null) => {
  const envPath = path.join(snapshotDir, ".env");
  if (fs.existsSync(envPath)) {
    return { created: false, path: envPath };
  }

  const finalVars={PORT:String(port),NODE_ENV:'development',JWT_SECRET:crypto.randomBytes(32).toString('hex')};
  const testFile=path.join(snapshotDir,'.env.test');
  if(fs.existsSync(testFile))Object.assign(finalVars,parseEnvironment(fs.readFileSync(testFile,'utf8')),{PORT:String(port)});
  else {
    const template=['.env.example','.env.sample'].map(name=>path.join(snapshotDir,name)).find(file=>fs.existsSync(file));
    if(template)for(const [key,value] of Object.entries(parseEnvironment(fs.readFileSync(template,'utf8')))) {
      if(!value || /PASSWORD|SECRET|TOKEN|KEY|DATABASE|(?:^|_)DB(?:_|$)/i.test(key) || /your[-_]|changeme|xxx|example\.com/i.test(value))continue;
      if(/URL|URI|HOST/i.test(key) && !/^(?:https?:\/\/)?(?:localhost|127\.0\.0\.1)(?::|\/|$)/.test(value))continue;
      if(!(key in finalVars))finalVars[key]=value;
    }
  }
  fs.writeFileSync(envPath,Object.entries(finalVars).map(([key,value])=>`${key}=${JSON.stringify(value)}`).join('\n')+'\n','utf8');
  await safeAddJobLog(jobId,'INFO',`[AUT Environment] Prepared local test configuration on port ${port}; external credentials and database connections are never fabricated.`);
  return {created:true,path:envPath,vars:finalVars};
};

/**
 * Runs seed data script if defined in package.json (seed or db:seed).
 */
const SEED_SCRIPT_NAMES = ["seed", "db:seed", "prisma:seed", "seed:dev", "database:seed", "data:seed"];

export const runSeedDataIfPresent = async ({ snapshotDir, repositoryRoot=snapshotDir, jobId = null, isolatedDatabase=false, env={}, signal, dependencies={} }) => {
  const candidateDirs = [
    "",
    "server",
    "backend",
    "api",
    "apps/api",
    "apps/server",
    "apps/backend",
    "packages/api",
    "client",
    "frontend",
  ];
  let chosenDir = null;
  let seedScript = null;

  for (const cand of candidateDirs) {
    const targetDir = cand ? path.join(snapshotDir, cand) : snapshotDir;
    const pkgPath = path.join(targetDir, "package.json");
    if (!fs.existsSync(pkgPath)) continue;

    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      const scripts = pkg.scripts || {};
      // Common seed script names first, then prisma's own seed config. Names such as
      // "prisma:seed" or "seed:dev" are as common as "seed" (Kanto uses prisma:seed).
      const named = SEED_SCRIPT_NAMES.find(name => typeof scripts[name] === "string")
        || Object.keys(scripts).find(name => /^(?:[\w-]+:)?seed(?::[\w-]+)?$/i.test(name) && !/test|prod|reset|undo|drop|clean/i.test(name));
      const script = named || (typeof pkg.prisma?.seed==='string'?'prisma db seed':null);
      if (script) {
        chosenDir = targetDir;
        seedScript = script;
        break;
      }
    } catch {
      continue;
    }
  }

  if (!seedScript || !chosenDir) return { executed: false };

  if (!isolatedDatabase) {
    await safeAddJobLog(jobId,'INFO','[AUT Seed] Database seed is reserved for the isolated Full Stack database; frontend execution does not run it.');
    return {executed:false,reason:'ISOLATED_DATABASE_REQUIRED'};
  }
  const isMockDb = env.COVAI_MOCK_DB === 'true';
  if (!isMockDb) {
    let database;
    try{database=new URL(env.DATABASE_URL);}catch{throw new ServiceError('Seed requires the isolated test database URL',422);}
    const sqlite=database.protocol==='file:' && env.SQLITE_DB_PATH && env.DATABASE_URL==='file:'+env.SQLITE_DB_PATH.replaceAll('\\','/') && path.basename(env.SQLITE_DB_PATH)==='covai_test.db';
    if(sqlite)containedPath(repositoryRoot,path.relative(repositoryRoot,env.SQLITE_DB_PATH));
    else if(!['mysql:','postgres:','postgresql:','mongodb:'].includes(database.protocol)||!isOwnedIsolatedDatabaseHost(database.hostname)||database.pathname!=='/covai_test')throw new ServiceError('Seed requires the isolated test database',422);
  }
  const runtime=await (dependencies.prepare || prepareProjectDependencies)({directory:chosenDir,repositoryRoot,jobId,signal,env});
  let command=`${runtime.command} run ${seedScript}`;
  if(seedScript==='prisma db seed') {
    const cli=resolveProjectPrismaCli(chosenDir,repositoryRoot);
    command=`"${process.execPath}" "${cli}" db seed`;
  }
  await safeAddJobLog(jobId,'INFO',`[AUT Seed] Running ${seedScript} against the isolated test database...`);
  const result=await (dependencies.run || dockerRunner.run)({snapshotPath:chosenDir,command,forceHost:true,isolatedEnv:true,timeoutMs:60000,jobId,signal,env:{...runtime.env,...env,NODE_ENV:'test'}});
    if(!result.success)throw new ServiceError(`Application seed failed. ${redactRuntimeOutput(redactSystemTestSecrets(result.stderr || result.stdout),env)}`,422);
  return {executed:true,success:true,script:seedScript};
};

/**
 * Starts the application under test (AUT) web server and performs 2-tier healthcheck.
 */
// Imported projects often pin tooling that no longer runs on the host's Node.js
// version. Name the cause up front instead of leaving users with a stack trace.
export const autRuntimeCompatibilityHint = (output = "") => {
  const text = String(output);
  const node = process.versions.node;
  if (/No such module: http_parser|process\.binding\(['"]http_parser/.test(text)) {
    return `Cause: the project's dev server uses a legacy package (for example an old react-scripts / webpack-dev-server) that does not run on Node.js ${node}. Upgrade the project's build tooling, or run CovAI's server on an older Node.js version supported by the project.`;
  }
  if (/ERR_OSSL_EVP_UNSUPPORTED|digital envelope routines::unsupported/.test(text)) {
    return `Cause: the project's build tooling (webpack 4 or older) is not compatible with the OpenSSL 3 used by Node.js ${node}. Upgrade the project's tooling or set NODE_OPTIONS=--openssl-legacy-provider in the System Test environment.`;
  }
  if (/The engine "node" is incompatible|Unsupported engine|requires Node\.?js? (?:version )?[<>=~^]/i.test(text)) {
    return `Cause: the project declares a Node.js engine range that excludes the host version ${node}.`;
  }
  return "";
};

export const startAutServer = async ({ snapshotDir, port = 4173, jobId = null, healthTimeoutMs = 120000, env = {}, healthPath = "/", requireHealthy = false, preferStart = false, allowNodeEntry = preferStart, signal, repositoryRoot = snapshotDir, dependencies = {}, allowHttpNotFound = false, allowHttpClientError = false }) => {
  if (signal?.aborted) throw new ServiceError('AUT startup canceled',409);
  const selected = !preferStart ? selectFrontendPackage({rootDir:snapshotDir}) : null;
  const candidateDirs = selected
    ? [path.relative(snapshotDir, selected)]
    : preferStart
      ? ["", "server", "backend", "api", "apps/api", "apps/server", "apps/backend", "client", "frontend", "web", "apps/web"]
      : ["", "client", "frontend", "web", "ui", "app", "apps/web", "apps/frontend", "apps/client"];
  let chosenScript, chosenMetadata;
  let chosenDir = null;
  let entryFallback;

  for (const cand of candidateDirs) {
    const targetDir = cand ? path.join(snapshotDir, cand) : snapshotDir;
    const pkgPath = path.join(targetDir, "package.json");
    if (!fs.existsSync(pkgPath)) continue;

    let pkg;
    try {
      pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    } catch {
      continue;
    }

    const scripts = pkg.scripts || {};
    const names=preferStart ? ['start','dev','serve','preview'] : ['dev','serve','start','preview'];
    const name=names.find(value=>typeof scripts[value]==='string');
    if (name) {chosenDir=targetDir;chosenScript=name;chosenMetadata=pkg;break;}
    if (allowNodeEntry && !entryFallback) {
      const entry=inferNodeEntryFile(targetDir,pkg);
      if (entry) entryFallback={directory:targetDir,entry};
    }
  }

  const entry=chosenScript?null:entryFallback?.entry;
  if (entry) chosenDir=entryFallback.directory;
  if (!chosenDir) {
    await safeAddJobLog(jobId, "INFO", allowNodeEntry ? "[AUT Lifecycle] No web server script or Node server entry file found." : "[AUT Lifecycle] No web server script found in package.json.");
    return { started: false, port, recentOutput: () => '' };
  }
  const dirLabel = chosenDir === snapshotDir ? "root" : path.relative(snapshotDir, chosenDir).replace(/\\/g, "/");
  const runtime=await (dependencies.prepare || prepareProjectDependencies)({directory:chosenDir,repositoryRoot,jobId,signal,env});
  const script=chosenMetadata?.scripts[chosenScript];
  const isReactScripts = Boolean(chosenMetadata?.dependencies?.['react-scripts'] || chosenMetadata?.devDependencies?.['react-scripts'] || /\breact-scripts\b/.test(String(script || '')));
  let command=entry?'node':autStartupCommand(chosenScript,script,port,runtime);
  const startupEnv={...runtime.env,...env};
  if (isReactScripts) {
    startupEnv.CI = startupEnv.CI || "true";
    // Linting does not change what the app serves and slows the first compile.
    startupEnv.DISABLE_ESLINT_PLUGIN = startupEnv.DISABLE_ESLINT_PLUGIN || "true";
    // Nor do maps of every library and hot reloading, which take most of that compile.
    startupEnv.GENERATE_SOURCEMAP = startupEnv.GENERATE_SOURCEMAP || "false";
    startupEnv.FAST_REFRESH = startupEnv.FAST_REFRESH || "false";
    startupEnv.SKIP_PREFLIGHT_CHECK = startupEnv.SKIP_PREFLIGHT_CHECK || "true";
    startupEnv.DANGEROUSLY_DISABLE_HOST_CHECK = startupEnv.DANGEROUSLY_DISABLE_HOST_CHECK || "true";
    const legacyShim = fileURLToPath(new URL('../utils/legacyNodeCompat.cjs', import.meta.url)).replaceAll('\\', '/');
    const existingOpts = String(startupEnv.NODE_OPTIONS || '').trim();
    const needsOpenSslLegacy = /--openssl-legacy-provider/.test(String(script || '')) || Number(process.versions.node.split('.')[0]) >= 17;
    const parts = [
      existingOpts,
      needsOpenSslLegacy && !existingOpts.includes('--openssl-legacy-provider') ? '--openssl-legacy-provider' : '',
      !existingOpts.includes('legacyNodeCompat.cjs') ? `--require="${legacyShim}"` : '',
    ].filter(Boolean);
    startupEnv.NODE_OPTIONS = parts.join(' ');
    // Bypass cross-env NODE_OPTIONS=... inside react-scripts start script so our merged NODE_OPTIONS stays intact
    if (!entry && /\breact-scripts\s+start\b/.test(String(script || ''))) {
      const craStart = path.join(chosenDir, 'node_modules', 'react-scripts', 'scripts', 'start.js');
      if (fs.existsSync(craStart)) {
        command = `"${process.execPath}" "${craStart}"`;
      }
    }
  }
  const needsBuild=chosenScript==='preview' || /\bnext\s+start\b|\bnode\s+["']?(?:\.\/)?(?:dist|build)[/\\]/.test(script);
  if(needsBuild) {
    if(typeof chosenMetadata.scripts.build!=='string')throw new ServiceError('The application starts from build output but has no build script. Include a build script or a development server script.',422);
    await safeAddJobLog(jobId,'INFO','[AUT Lifecycle] Building application before preview/production startup...');
    const built=await (dependencies.run || dockerRunner.run)({snapshotPath:chosenDir,command:`${runtime.command} run build`,jobId,forceHost:true,isolatedEnv:true,timeoutMs:600000,signal,env:{...startupEnv,NODE_ENV:'development'}});
    if(!built.success)throw new ServiceError(`Application build failed. ${redactRuntimeOutput(redactSystemTestSecrets(built.stderr || built.stdout),startupEnv)}`,422);
  }
  if(signal?.aborted)throw new ServiceError('AUT startup canceled',409);

  const args=entry?['./'+entry]:[];
  const commandLabel=[command,...args].join(' ');
  await safeAddJobLog(jobId, "INFO", `[AUT Lifecycle] Starting AUT server (Command: "${commandLabel}" in ${dirLabel}) on port ${port}...`);

  const ownerWatch = fileURLToPath(new URL('../utils/autOwnerWatch.cjs', import.meta.url)).replaceAll('\\', '/');
  const child = spawn(command, args, {
    shell: !entry,
    windowsHide: true,
    cwd: chosenDir,
    env: {
      ...isolatedProcessEnvironment(),
      PORT: String(port),
      HOST: "127.0.0.1",
      NODE_ENV: "development",
      BROWSER: "none",
      ...startupEnv,
      COVAI_OWNER_PID: String(process.pid),
      NODE_OPTIONS: [startupEnv.NODE_OPTIONS, `--require="${ownerWatch}"`].filter(Boolean).join(" "),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const abortAut = () => { stopAutServer(child.pid,port,jobId).catch(()=>{}); };
  signal?.addEventListener('abort',abortAut,{once:true});
  child.once('close',()=>signal?.removeEventListener('abort',abortAut));
  if(signal?.aborted) abortAut();

  let stderrBuffer = "";
  let stdoutBuffer = "";
  child.stdout?.on("data", chunk => { stdoutBuffer = (stdoutBuffer + chunk.toString()).slice(-16000); });
  child.once("error", (error) => {
    stderrBuffer += error.message;
    serverExited = true;
  });
  child.stderr?.on("data", (chunk) => {
    stderrBuffer = (stderrBuffer + chunk.toString()).slice(-16000);
  });

  let serverExited = false;
  let exitCode = null;
  child.once("exit", (code) => {
    serverExited = true;
    exitCode = code;
  });

  // Tier 1: Socket Check (polling waitForPortOpen)
  const readinessDeadline = Date.now() + healthTimeoutMs;
  try {
    await waitForPortOpen(port, healthTimeoutMs, "127.0.0.1", 500, () => serverExited);
  } catch (error) {
    await stopAutServer(child.pid, port, jobId);
    if (serverExited) {
      const details = formatAutStartupFailure(startupOutput(stderrBuffer, stdoutBuffer), env);
      const hint = autRuntimeCompatibilityHint(startupOutput(stderrBuffer, stdoutBuffer));
      const msg = `AUT server process exited prematurely with code ${exitCode}.${hint ? ` ${hint}` : ""}${details ? ` Details: ${details}` : ""}`;
      await safeAddJobLog(jobId, "ERROR", `[AUT Lifecycle] ${msg}`);
      throw new Error(msg);
    }
    throw error;
  }

  // Tier 2: HTTP Verification
  let httpResult;
  try {
    httpResult = requireHealthy
      ? await waitForHttpHealthy({
          port, healthPath, timeoutMs: Math.max(1, readinessDeadline - Date.now()), allowHttpNotFound, allowHttpClientError,
          isExited: () => serverExited,
          onRetry: result => safeAddJobLog(jobId, "INFO", `[AUT Healthcheck] Port ${port} is open; waiting for HTTP readiness (${result.error || `HTTP ${result.status}`})...`),
        })
      : await verifyHttpHealth(port, healthPath, "127.0.0.1", 5000);
  } catch (error) {
    await stopAutServer(child.pid, port, jobId);
    await safeAddJobLog(jobId, "ERROR", `[AUT Healthcheck] ${error.message}`);
    throw error;
  }
  if (httpResult.healthy && httpResult.status >= 200 && httpResult.status < 500) {
    await safeAddJobLog(jobId, "INFO", `[AUT Healthcheck] Successfully connected to http://localhost:${port} with status ${httpResult.status}`);
  } else if (httpResult.status >= 500 && httpResult.status <= 504) {
    await safeAddJobLog(jobId, "WARN", `WARN: AUT server responded with HTTP ${httpResult.status}. Backend dependencies or database might be uninitialized.`);
  } else {
    await safeAddJobLog(jobId, "WARN", `[AUT Healthcheck] HTTP verification completed with status ${httpResult.status || httpResult.error || "unknown"}`);
  }

  return {
    started: true,
    process: child,
    pid: child.pid,
    port,
    command,
    httpStatus: httpResult.status,
    recentOutput: (maxChars = 1200) => redactRuntimeOutput(redactSystemTestSecrets(`${stdoutBuffer}\n${stderrBuffer}`.trim()), env).slice(-maxChars),
  };
};

// npm warnings on stderr must not hide a failure the application printed to stdout.
export const startupOutput = (stderr, stdout) => {
  const errors = stderr.split(/\r?\n/).filter(line => !/^npm (?:warn|notice)\b/i.test(line.trim())).join('\n').trim();
  return errors || stdout || stderr;
};

export const formatAutStartupFailure = (output, env = {}) => {
  let clean = redactSystemTestSecrets(output.replace(/\x1b\[[0-9;]*m/g, '').trim());
  for (const [key, value] of Object.entries({...process.env, ...env})) {
    if (value && /PASSWORD|SECRET|TOKEN|KEY|URL/i.test(key)) clean = clean.replaceAll(value, '[redacted]');
  }
  clean = clean.replace(/(?:mysql|postgres(?:ql)?):\/\/[^\s'"`]+/gi, '[redacted database URL]');
  if (/Neither apiKey nor config.authenticator provided/.test(clean)) {
    return 'Stripe could not start because its test API key is missing. Set STRIPE_SECRET_KEY to a Stripe test key in the backend .env.test file and retry Full Stack. Configure this test-only credential before running Full Stack tests.';
  }
  const error = clean.search(/(?:^|\n)(?:Error|\w+Error)(?:\s*\[[^\]]+\])?:/);
  return (error >= 0 ? clean.slice(error).trim() : clean).slice(0, 2000);
};

/**
 * Shuts down the AUT web server process tree cleanly using tree-kill.
 */
export const stopAutServer = async (pid, port = null, jobId = null) => {
  if (!pid) {
    releaseAutPort(port);
    return;
  }

  await new Promise((resolve) => {
    // On Linux/Unix, tree-kill uses 'ps'. If ps is missing (e.g. node:20-slim Docker container),
    // tree-kill crashes with unhandled 'error' event on child process. Fallback to process.kill.
    if (process.platform !== "win32" && !isPsAvailable()) {
      try { process.kill(-pid, "SIGKILL"); } catch (_) { }
      try { process.kill(pid, "SIGKILL"); } catch (_) { }
      return resolve();
    }

    try {
      treeKill(pid, "SIGKILL", (err) => {
        if (err) {
          try { process.kill(pid, "SIGKILL"); } catch (_) { }
          console.warn(`[AUT Lifecycle] Process tree cleanup failed for PID ${pid}: ${err.message}`);
        }
        resolve();
      });
    } catch {
      try { process.kill(pid, "SIGKILL"); } catch (_) { }
      resolve();
    }
  });

  // Brief pause to allow OS socket cleanup
  await new Promise((resolve) => setTimeout(resolve, 500));
  releaseAutPort(port);

  await safeAddJobLog(jobId, "INFO", `[AUT Lifecycle] Stopped AUT server (PID ${pid}) on port ${port || "4173"}.`);
};
