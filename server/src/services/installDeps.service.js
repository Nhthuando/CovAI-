import { spawn } from "child_process";
import fs from "fs";
import path from "path";
import prisma from "../config/prisma.js";
import {
  markJobRunning,
  markJobSuccess,
  markJobFailed,
  updateJobProgress,
  getJobById,
  addJobLog,
} from "./job.service.js";
import { saveJobOutput, appendJobOutput } from "./jobOutput.service.js";
import { ServiceError } from "../utils/serviceError.js";
import { resolveProjectRoot } from "../utils/projectRootResolver.js";
import {
  ensureWorkspaceNodeModulesLinked,
  detachNodeModulesLinksForWrite,
  publishInstalledNodeModulesAtomically,
} from "./dependencyResolution.service.js";
import { currentProjectOperation } from "./projectOperationWorkspace.service.js";
import { dockerRunner } from "./dockerRunner.service.js";
import { prepareProjectDependencies } from "./projectDependencies.service.js";

const INSTALL_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes
const INTEGRATION_PACKAGE_DIRS = ["server", "backend", "api"];

const hasUsableNodeModules = (packageDir) => {
  const modulesDir = path.join(packageDir, "node_modules");
  try {
    return fs.existsSync(modulesDir) && fs.readdirSync(modulesDir).length > 2;
  } catch (error) {
    console.warn(
      `[InstallDeps] Unable to inspect node_modules at ${packageDir}:`,
      error?.message || error,
    );
    return false;
  }
};

/**
 * Install backend package dependencies while the dependency job is already
 * running. Integration coverage executes from server/backend/api packages,
 * so leaving these installs to the later coverage worker creates a hidden
 * second install and makes the runner appear stuck before Jest starts.
 */
const installIntegrationPackageDependencies = async ({
  jobId,
  rootDir,
  originalRootDir,
  alreadyInstalledDirs = new Set(),
}) => {
  const installedPackages = [];

  for (const relativeDir of INTEGRATION_PACKAGE_DIRS) {
    const packageDir = path.join(rootDir, relativeDir);
    const packageJsonPath = path.join(packageDir, "package.json");
    if (!fs.existsSync(packageJsonPath) || alreadyInstalledDirs.has(relativeDir)) {
      continue;
    }
    if (hasUsableNodeModules(packageDir)) {
      installedPackages.push(relativeDir);
      continue;
    }

    detachNodeModulesLinksForWrite(packageDir);
    await addJobLog(
      jobId,
      "INFO",
      `[InstallDeps] Installing integration dependencies for ${relativeDir}...`,
    );

    // Use the shared dependency preparation path so Integration benefits from
    // the persistent, lockfile/platform/Node-version keyed cache used by
    // System tests. The first project still installs normally; later matching
    // projects restore the complete dependency tree without downloading it.
    await prepareProjectDependencies({
      directory: packageDir,
      repositoryRoot: rootDir,
      jobId,
      env: { NODE_ENV: "development" },
    });

    if (originalRootDir && path.resolve(originalRootDir) !== path.resolve(rootDir)) {
      publishInstalledNodeModulesAtomically(
        path.join(packageDir, "node_modules"),
        path.join(originalRootDir, relativeDir, "node_modules"),
      );
    }
    installedPackages.push(relativeDir);
  }

  return installedPackages;
};

const assertStringField = (value, fieldName) => {
  if (!value || typeof value !== "string" || value.trim().length === 0) {
    throw new ServiceError(`${fieldName} is required`, 400);
  }
};

/**
 * INSTALL_DEPS pipeline:
 *  - Execute `npm install --prefer-offline` in snapshot rootDir
 *  - Capture stdout/stderr into JobOutput
 *  - Timeout 15 minutes
 */
export const processInstallDepsJob = async (jobId) => {
  assertStringField(jobId, "jobId");
  console.log(`[InstallDeps ${jobId}] Starting dependency installation`);

  try {
    const currentJob = await getJobById(jobId);
    console.log(
      `[InstallDeps ${jobId}] Prisma status before execution: ${currentJob?.status ?? "UNKNOWN"}`,
    );
    if (currentJob.status === "RUNNING") {
      console.log(
        `[InstallDeps ${jobId}] Job is RUNNING, skipping duplicate handling.`,
      );
      return;
    }
    if (["SUCCESS", "FAILED", "CANCELED"].includes(currentJob.status)) {
      console.log(
        `[InstallDeps ${jobId}] Job is already in status ${currentJob.status}, skipping.`,
      );
      return;
    }
  } catch (error) {
    console.warn(
      `[InstallDeps ${jobId}] Unable to read job status before execution:`,
      error.message || error,
    );
  }

  // ── Transition to RUNNING ──────────────────────────────────────────────
  try {
    console.log(`[InstallDeps ${jobId}] markJobRunning`);
    await markJobRunning(jobId);
    console.log(`[InstallDeps ${jobId}] State transitioned to RUNNING`);
  } catch (error) {
    const message = error?.message || "";
    const ignorable = [
      "Job not found",
      "Only queued jobs can start",
      "Only queued jobs can be started",
      "Cannot start a canceled job",
    ].includes(message);

    if (ignorable) {
      console.log(
        `[InstallDeps ${jobId}] Skipped transitioning to RUNNING: ${message}`,
      );
      return;
    }
    console.error(
      `[InstallDeps ${jobId}] Error transitioning to RUNNING:`,
      error,
    );
    return;
  }

  // ── Fetch Job and Snapshot info ───────────────────────────────────────
  let job;
  try {
    job = await getJobById(jobId);
  } catch (error) {
    console.error(`[InstallDeps ${jobId}] Unable to fetch Job:`, error);
    return;
  }

  if (!job.snapshot?.rootDir) {
    const msg = "Snapshot has no rootDir — INGEST job pending.";
    console.error(`[InstallDeps ${jobId}] ${msg}`);
    await markJobFailed(jobId, new Error(msg));
    return;
  }

  const rootDir = job.snapshot.rootDir;
  const resolvedRootDir = resolveProjectRoot(rootDir);
  console.log(`[InstallDeps ${jobId}] rootDir=${rootDir}`);
  console.log(`[InstallDeps ${jobId}] resolvedRootDir=${resolvedRootDir}`);

  if (
    !fs.existsSync(resolvedRootDir) ||
    !fs.statSync(resolvedRootDir).isDirectory()
  ) {
    const msg = `Snapshot rootDir is invalid or missing: ${resolvedRootDir}`;
    console.error(`[InstallDeps ${jobId}] ${msg}`);
    await markJobFailed(jobId, new Error(msg));
    return;
  }

  const subPkgCandidateDirs = ["", "server", "backend", "api", "client"];
  let installTargetDir = resolvedRootDir;
  let packageJsonPath = path.join(resolvedRootDir, "package.json");
  let packageJsonExists = fs.existsSync(packageJsonPath);
  if (!packageJsonExists) {
    for (const sub of subPkgCandidateDirs.slice(1)) {
      const subPkg = path.join(resolvedRootDir, sub, "package.json");
      if (fs.existsSync(subPkg)) {
        installTargetDir = path.join(resolvedRootDir, sub);
        packageJsonPath = subPkg;
        packageJsonExists = true;
        break;
      }
    }
  }
  console.log(`[InstallDeps ${jobId}] packageJson=${packageJsonPath}`);
  console.log(
    `[InstallDeps ${jobId}] package.json exists=${packageJsonExists}`,
  );
  if (!packageJsonExists) {
    const msg = `Snapshot rootDir does not contain package.json: ${packageJsonPath}`;
    console.error(`[InstallDeps ${jobId}] ${msg}`);
    await markJobFailed(jobId, new Error(msg));
    return;
  }

  // Never persist ephemeral collaboration-operations workspace paths into DB snapshots
  const isEphemeralWorkspace =
    Boolean(currentProjectOperation()) ||
    /[\\/]\.?covai-temp[\\/]/i.test(resolvedRootDir);
  if (resolvedRootDir !== rootDir && !isEphemeralWorkspace) {
    await prisma.projectSnapshot
      .update({
        where: { id: job.snapshotId },
        data: { rootDir: resolvedRootDir },
      })
      .catch(() => {});
  }

  const operation = currentProjectOperation();
  const canonicalOrigBase =
    job.snapshot?.originalRootDir ||
    operation?.originalRootDir ||
    job.snapshot?.rootDir;
  const origRootDir =
    resolveProjectRoot(canonicalOrigBase) || canonicalOrigBase;
  if (origRootDir && path.resolve(origRootDir) !== path.resolve(resolvedRootDir)) {
    try {
      ensureWorkspaceNodeModulesLinked(origRootDir, resolvedRootDir);
    } catch (_) {}
    for (const sub of ["", "server", "backend", "api"]) {
      const srcNm = sub
        ? path.join(origRootDir, sub, "node_modules")
        : path.join(origRootDir, "node_modules");
      const dstNm = sub
        ? path.join(resolvedRootDir, sub, "node_modules")
        : path.join(resolvedRootDir, "node_modules");
      if (fs.existsSync(srcNm) && !fs.existsSync(dstNm)) {
        try {
          if (dockerRunner.containerEnabled) {
            fs.cpSync(srcNm, dstNm, { recursive: true, dereference: true });
          } else {
            fs.symlinkSync(
              srcNm,
              dstNm,
              process.platform === "win32" ? "junction" : "dir",
            );
          }
        } catch (_) {
          try {
            fs.cpSync(srcNm, dstNm, { recursive: true, dereference: true });
          } catch (_) {}
        }
      }
    }
  }

  try {
    const pkgStr = fs.readFileSync(packageJsonPath, "utf-8");
    const pkg = JSON.parse(pkgStr);
    const allDeps = {
      ...(pkg.dependencies || {}),
      ...(pkg.devDependencies || {}),
    };

    const hasJest = !!allDeps.jest;
    const hasSupertest = !!allDeps.supertest;
    const hasNodeModules = fs.existsSync(
      path.join(resolvedRootDir, "node_modules"),
    );
    const hasInstalledJestAndSupertest =
      (hasNodeModules &&
        fs.existsSync(path.join(resolvedRootDir, "node_modules", "jest")) &&
        fs.existsSync(path.join(resolvedRootDir, "node_modules", "supertest"))) ||
      ["server", "backend", "api"].some(
        (sub) =>
          fs.existsSync(path.join(resolvedRootDir, sub, "node_modules", "jest")) &&
          fs.existsSync(path.join(resolvedRootDir, sub, "node_modules", "supertest")),
      );
    const declaredRuntimeDeps = Object.keys(pkg.dependencies || {});
    const declaredDepsAlreadyInstalled =
      hasNodeModules &&
      declaredRuntimeDeps.length > 0 &&
      declaredRuntimeDeps.every((dep) =>
        fs.existsSync(path.join(resolvedRootDir, "node_modules", dep)),
      ) &&
      (!hasJest || fs.existsSync(path.join(resolvedRootDir, "node_modules", "jest"))) &&
      (!hasSupertest || fs.existsSync(path.join(resolvedRootDir, "node_modules", "supertest")));

    if ((hasJest && hasSupertest && hasNodeModules) || hasInstalledJestAndSupertest || declaredDepsAlreadyInstalled) {
      const subCandidates = ["server", "backend", "api"];
      let hasUninstalledSub = false;
      for (const sub of subCandidates) {
        const subPkg = path.join(resolvedRootDir, sub, "package.json");
        const subMods = path.join(resolvedRootDir, sub, "node_modules");
        if (
          fs.existsSync(subPkg) &&
          (!fs.existsSync(subMods) || fs.readdirSync(subMods).length <= 2)
        ) {
          hasUninstalledSub = true;
          break;
        }
      }

      if (!hasUninstalledSub) {
        console.log(
          `[InstallDeps ${jobId}] Dependencies jest and supertest found in package.json and node_modules exists. Skipping npm install.`,
        );
        await saveJobOutput(jobId, {
          stdout:
            "Skipped npm install because jest and supertest are already installed.",
          stderr: "",
        }).catch(() => {});
        await updateJobProgress(jobId, 100);
        await addJobLog(
          jobId,
          "INFO",
          "Dependencies already exist. Skipping npm install.",
        );
        await markJobSuccess(jobId, { installExitCode: 0, skipped: true });
        return;
      }
    }
  } catch (err) {
    console.warn(
      `[InstallDeps ${jobId}] Failed to parse package.json, proceeding with npm install:`,
      err.message,
    );
  }

  // Detach any borrowed junctions before running npm install so parallel jobs never mutate canonical node_modules in-place
  for (const sub of ["", "server", "backend", "api", "client"]) {
    detachNodeModulesLinksForWrite(sub ? path.join(resolvedRootDir, sub) : resolvedRootDir);
  }
  detachNodeModulesLinksForWrite(installTargetDir);

  // ── Initialize output ─────────────────────────────────────────────────
  await saveJobOutput(jobId, { stdout: "", stderr: "" }).catch(() => {});
  await updateJobProgress(jobId, 10);
  await addJobLog(jobId, "INFO", `Starting npm install at: ${resolvedRootDir}`);

  const alreadyInstalledDirs = new Set(
    installTargetDir === resolvedRootDir
      ? [""]
      : [path.relative(resolvedRootDir, installTargetDir).replace(/\\/g, "/")],
  );

  // ── Spawn npm install ─────────────────────────────────────────────────
  return new Promise((resolve) => {
    let stdoutBuf = "";
    let stderrBuf = "";
    let timedOut = false;
    let settled = false;

    const command = process.platform === "win32" ? "npm.cmd" : "npm";
    const hasLockfile = fs.existsSync(path.join(installTargetDir, "package-lock.json"));
    const args = [
      hasLockfile ? "ci" : "install",
      "--include=dev",
      "--prefer-offline",
      "--ignore-scripts",
      "--legacy-peer-deps",
      "--no-audit",
      "--no-fund",
      "--progress=false",
    ];
    console.log(
      `[InstallDeps ${jobId}] Running command: ${command} ${args.join(" ")} at ${installTargetDir}`,
    );

    const child = spawn(command, args, {
      cwd: installTargetDir,
      shell: process.platform === "win32",
      // Override container NODE_ENV=production so project devDependencies (jest, supertest, vitest) are installed.
      env: { ...process.env, CI: "true", NODE_ENV: "development" },
      stdio: ["ignore", "pipe", "pipe"],
    });

    console.log(
      `[InstallDeps ${jobId}] npm install started: command=${command} ${args.join(" ")}, cwd=${resolvedRootDir}, pid=${child.pid}`,
    );

    const finalize = async (kind, payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      try {
        if (kind === "success") {
          try {
            await installIntegrationPackageDependencies({
              jobId,
              rootDir: resolvedRootDir,
              originalRootDir: origRootDir,
              alreadyInstalledDirs,
            });
          } catch (dependencyError) {
            const message = dependencyError?.message || String(dependencyError);
            await addJobLog(
              jobId,
              "ERROR",
              `[InstallDeps] ${message}`,
            );
            await markJobFailed(jobId, dependencyError);
            return;
          }
          try {
            const { detectAndRunPrismaGenerate } =
              await import("./runTestsJob.service.js");
            await detectAndRunPrismaGenerate(jobId, resolvedRootDir);
          } catch (prismaError) {
            console.warn(
              `[InstallDeps ${jobId}] Prisma preparation warning:`,
              prismaError?.message || prismaError,
            );
            await addJobLog(
              jobId,
              "WARN",
              `[InstallDeps] Prisma client preparation was skipped: ${prismaError?.message || prismaError}`,
            ).catch(() => {});
          }
          if (
            origRootDir &&
            path.resolve(origRootDir) !== path.resolve(resolvedRootDir)
          ) {
            publishInstalledNodeModulesAtomically(
              path.join(resolvedRootDir, "node_modules"),
              path.join(origRootDir, "node_modules"),
            );
          }
          await updateJobProgress(jobId, 100);
          await addJobLog(jobId, "INFO", "npm install completed successfully.");
          await markJobSuccess(jobId, { installExitCode: 0, ...payload });
          console.log(
            `[InstallDeps ${jobId}] markJobSuccess: npm install completed. exitCode=0`,
          );
        } else {
          await addJobLog(
            jobId,
            "ERROR",
            payload.message || payload.error || "npm install failed",
          );
          await markJobFailed(
            jobId,
            payload.error || new Error(payload.message),
          );
          console.error(
            `[InstallDeps ${jobId}] markJobFailed: ${payload.message}`,
          );
        }
      } catch (error) {
        console.error(
          `[InstallDeps ${jobId}] Failed to finalize install status:`,
          error,
        );
        console.error(
          `[InstallDeps ${jobId}] Finalization context kind=${kind}, payload=`,
          payload,
        );
      }
      resolve();
    };

    const timer = setTimeout(async () => {
      timedOut = true;
      try {
        if (child.exitCode === null && child.pid) {
          child.kill("SIGKILL");
        }
      } catch (killErr) {
        console.error(
          `[InstallDeps ${jobId}] Unable to kill hung npm install:`,
          killErr,
        );
      }

      const msg = `npm install exceeded timeout ${INSTALL_TIMEOUT_MS / 1000}s`;
      console.error(`[InstallDeps ${jobId}] TIMEOUT: ${msg}`);
      console.error(
        `[InstallDeps ${jobId}] stdout tail: ${stdoutBuf.slice(-2000)}`,
      );
      console.error(
        `[InstallDeps ${jobId}] stderr tail: ${stderrBuf.slice(-2000)}`,
      );
      await finalize("failure", { message: msg, error: new Error(msg) });
    }, INSTALL_TIMEOUT_MS);

    child.stdout.on("data", async (chunk) => {
      const text = chunk.toString();
      stdoutBuf += text;
      console.log(`[InstallDeps ${jobId}] [stdout] ${text.trim()}`);
      await appendJobOutput(jobId, { stdout: text }).catch(() => {});
    });

    child.stderr.on("data", async (chunk) => {
      const text = chunk.toString();
      stderrBuf += text;
      console.log(`[InstallDeps ${jobId}] [stderr] ${text.trim()}`);
      await appendJobOutput(jobId, { stderr: text }).catch(() => {});
    });

    child.on("close", async (code, signal) => {
      console.log(
        `[InstallDeps ${jobId}] npm process close: code=${code}, signal=${signal}`,
      );
      if (timedOut) return;

      if (code === 0) {
        if (origRootDir && path.resolve(origRootDir) !== path.resolve(resolvedRootDir) && fs.existsSync(origRootDir)) {
          try {
            const origNm = path.join(origRootDir, "node_modules");
            const workNm = path.join(resolvedRootDir, "node_modules");
            if (!fs.existsSync(origNm) && fs.existsSync(workNm)) {
              fs.cpSync(workNm, origNm, { recursive: true });
            }
          } catch (_) {}
        }
        await finalize("success", { installExitCode: 0 });
      } else {
        const errSnippet =
          stderrBuf.trim().slice(-500) || stdoutBuf.trim().slice(-500);
        const msg = `npm install failed with exit code ${code ?? "unknown"}. ${errSnippet}`;
        console.error(`[InstallDeps ${jobId}] FAIL: ${msg}`);
        console.error(
          `[InstallDeps ${jobId}] stdout tail: ${stdoutBuf.slice(-2000)}`,
        );
        console.error(
          `[InstallDeps ${jobId}] stderr tail: ${stderrBuf.slice(-2000)}`,
        );
        await finalize("failure", { message: msg, error: new Error(msg) });
      }
    });

    child.on("error", async (err) => {
      console.error(`[InstallDeps ${jobId}] npm process error:`, err);
      if (timedOut) return;
      await finalize("failure", {
        message: err.message || "npm install process error",
        error: err,
      });
    });
  });
};
