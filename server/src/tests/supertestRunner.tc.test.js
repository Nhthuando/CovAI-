import { jest, describe, beforeEach, afterEach, test, expect } from "@jest/globals";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const addJobLog = jest.fn().mockResolvedValue({});
const detectAndRunPrismaGenerate = jest.fn().mockResolvedValue({});
const prepareIntegrationDatabase = jest.fn().mockResolvedValue(null);

await jest.unstable_mockModule("../services/job.service.js", () => ({
  addJobLog,
}));
await jest.unstable_mockModule("../services/runTestsJob.service.js", () => ({
  detectAndRunPrismaGenerate,
}));
await jest.unstable_mockModule("../services/integrationRuntimeDatabase.service.js", () => ({
  prepareIntegrationDatabase,
}));

const { runSupertest } = await import("../services/supertestRunner.service.js");
const { dockerRunner } = await import("../services/dockerRunner.service.js");
const {
  registerJobAbortController,
  abortJob,
  resetJobCancellation,
} = await import("../services/jobCancellation.service.js");

describe("Supertest Runner Verification (TC_RUN_01 - TC_RUN_10)", () => {
  let tempDir;
  const originalRun = dockerRunner.run;

  beforeEach(() => {
    jest.clearAllMocks();
    resetJobCancellation();
    prepareIntegrationDatabase.mockResolvedValue(null);
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "covai-tc-supertest-"));
    fs.writeFileSync(
      path.join(tempDir, "package.json"),
      JSON.stringify({ name: "sample-api", version: "1.0.0" }),
      "utf8",
    );
    fs.mkdirSync(path.join(tempDir, "tests", "api"), { recursive: true });
    fs.writeFileSync(
      path.join(tempDir, "tests", "api", "auth.test.js"),
      "const request = require('supertest');\nmodule.exports = {};\n",
      "utf8",
    );
  });

  afterEach(() => {
    dockerRunner.run = originalRun;
    resetJobCancellation();
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  test("TC_RUN_01: executes valid Supertest files in isolated Node environment with coverage and mock env", async () => {
    dockerRunner.run = jest.fn().mockResolvedValue({
      success: true,
      exitCode: 0,
      stdout: "PASS tests/api/auth.test.js",
      stderr: "",
    });

    const specFile = path.join(tempDir, "tests", "api", "auth.test.js");
    const result = await runSupertest("tc-run-01", tempDir, null, [specFile]);

    expect(dockerRunner.run).toHaveBeenCalledTimes(1);
    const call = dockerRunner.run.mock.calls[0][0];
    expect(call.timeoutMs).toBe(600000);
    expect(call.command).toContain("npx --no-install jest");
    expect(call.command).toContain("--runInBand");
    expect(call.command).toContain("--testEnvironment=node");
    expect(call.command).toContain("--coverage");
    expect(call.command).toContain("tests/api/auth.test.js");
    expect(call.env).toEqual(
      expect.objectContaining({
        CI: "true",
        NODE_ENV: "test",
        PORT: "0",
        STRIPE_SECRET_KEY: expect.any(String),
        STRIPE_API_KEY: expect.any(String),
      }),
    );
    expect(result).toEqual(
      expect.objectContaining({
        exitCode: 0,
        stdout: "PASS tests/api/auth.test.js",
        stderr: "",
        executionTimeMs: expect.any(Number),
        coverageDir: path.join(tempDir, "coverage", "integration"),
      }),
    );
  });

  test("TC_RUN_02: rejects empty array (422) and non-array input (400)", async () => {
    await expect(runSupertest("tc-run-02a", tempDir, null, [])).rejects.toMatchObject({
      statusCode: 422,
      message: "No Supertest test files were supplied",
    });

    await expect(
      runSupertest("tc-run-02b", tempDir, null, "not-an-array"),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: "supertestFiles must be an array",
    });
  });

  test("TC_RUN_03: blocks path traversal outside project root before executing dockerRunner", async () => {
    dockerRunner.run = jest.fn();
    const outsideFile = path.resolve(tempDir, "../../outside/hack.test.js");

    await expect(
      runSupertest("tc-run-03", tempDir, null, [outsideFile]),
    ).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining("Supertest file is outside the project root:"),
    });
    expect(dockerRunner.run).not.toHaveBeenCalled();
  });

  test("TC_RUN_04: removes stale test-results.json and runtime-evidence.json before starting Jest", async () => {
    const covDir = path.join(tempDir, "coverage", "integration");
    const covTempDir = path.join(tempDir, ".covai-temp");
    fs.mkdirSync(covDir, { recursive: true });
    fs.mkdirSync(covTempDir, { recursive: true });

    const staleResults = path.join(covDir, "test-results.json");
    const staleEvidence = path.join(covDir, "runtime-evidence.json");
    const staleTempEvidence = path.join(covTempDir, "runtime-evidence.json");
    fs.writeFileSync(staleResults, JSON.stringify({ success: true }), "utf8");
    fs.writeFileSync(staleEvidence, JSON.stringify({ stale: true }), "utf8");
    fs.writeFileSync(staleTempEvidence, JSON.stringify({ stale: true }), "utf8");

    let existedDuringRun = { results: true, evidence: true, tempEvidence: true };
    dockerRunner.run = jest.fn().mockImplementation(async () => {
      existedDuringRun = {
        results: fs.existsSync(staleResults),
        evidence: fs.existsSync(staleEvidence),
        tempEvidence: fs.existsSync(staleTempEvidence),
      };
      return { success: false, exitCode: 1, stdout: "", stderr: "jest crash before output" };
    });

    const specFile = path.join(tempDir, "tests", "api", "auth.test.js");
    const res = await runSupertest("tc-run-04", tempDir, null, [specFile]);

    expect(res.exitCode).toBe(1);
    expect(existedDuringRun).toEqual({
      results: false,
      evidence: false,
      tempEvidence: false,
    });
    expect(fs.existsSync(staleResults)).toBe(false);
    expect(fs.existsSync(staleEvidence)).toBe(false);
    expect(fs.existsSync(staleTempEvidence)).toBe(false);
  });

  test("TC_RUN_05: auto-injects database mock setup file (--setupFilesAfterEnv) and runs Prisma generate", async () => {
    fs.mkdirSync(path.join(tempDir, "prisma"), { recursive: true });
    fs.writeFileSync(
      path.join(tempDir, "prisma", "schema.prisma"),
      'datasource db { provider = "postgresql" url = env("DATABASE_URL") }\nmodel User { id Int @id }\n',
      "utf8",
    );
    dockerRunner.run = jest.fn().mockResolvedValue({ success: true, exitCode: 0, stdout: "", stderr: "" });

    const specFile = path.join(tempDir, "tests", "api", "auth.test.js");
    await runSupertest("tc-run-05", tempDir, null, [specFile]);

    const call = dockerRunner.run.mock.calls[0][0];
    expect(call.command).toContain("--setupFilesAfterEnv=");
    expect(addJobLog).toHaveBeenCalledWith(
      "tc-run-05",
      "INFO",
      expect.stringContaining("[SUPERTEST] Injected runtime setup:"),
    );
    expect(detectAndRunPrismaGenerate).toHaveBeenCalledWith("tc-run-05", tempDir);
    expect(detectAndRunPrismaGenerate.mock.invocationCallOrder[0]).toBeLessThan(
      dockerRunner.run.mock.invocationCallOrder[0],
    );
  });

  test("TC_RUN_06: ignores client/ or jsdom Jest configs and runs with default Node test environment", async () => {
    fs.mkdirSync(path.join(tempDir, "client"), { recursive: true });
    fs.writeFileSync(
      path.join(tempDir, "client", "jest.config.js"),
      'module.exports = { testEnvironment: "jest-environment-jsdom" };',
      "utf8",
    );
    dockerRunner.run = jest.fn().mockResolvedValue({ success: true, exitCode: 0, stdout: "", stderr: "" });

    const specFile = path.join(tempDir, "tests", "api", "auth.test.js");
    await runSupertest("tc-run-06", tempDir, "client/jest.config.js", [specFile]);

    const call = dockerRunner.run.mock.calls[0][0];
    expect(call.command).not.toContain("--config=");
    expect(call.command).toContain("--testEnvironment=node");
    expect(addJobLog).toHaveBeenCalledWith(
      "tc-run-06",
      "WARN",
      "[SUPERTEST] Ignored client-side Jest config (client/jest.config.js) for server integration tests. Running with default Node test environment.",
    );

    // Also verify a root jest.config.js containing jsdom is ignored
    jest.clearAllMocks();
    fs.writeFileSync(
      path.join(tempDir, "jest.config.js"),
      'module.exports = { testEnvironment: "jsdom" };',
      "utf8",
    );
    await runSupertest("tc-run-06b", tempDir, "jest.config.js", [specFile]);
    expect(dockerRunner.run.mock.calls[0][0].command).not.toContain("--config=");
    expect(addJobLog).toHaveBeenCalledWith(
      "tc-run-06b",
      "WARN",
      "[SUPERTEST] Ignored client-side Jest config (jest.config.js) for server integration tests. Running with default Node test environment.",
    );
  });

  test("TC_RUN_07: appends properly quoted --testNamePattern filter for targeted Supertest scenarios", async () => {
    dockerRunner.run = jest.fn().mockResolvedValue({ success: true, exitCode: 0, stdout: "", stderr: "" });

    const specFile = path.join(tempDir, "tests", "api", "auth.test.js");
    await runSupertest("tc-run-07", tempDir, null, [specFile], {
      testNamePattern: "POST /api/orders returns 201",
    });

    const call = dockerRunner.run.mock.calls[0][0];
    const expectedQuoted =
      process.platform === "win32"
        ? '--testNamePattern="POST /api/orders returns 201"'
        : "--testNamePattern='POST /api/orders returns 201'";
    expect(call.command).toContain(expectedQuoted);
  });

  test("TC_RUN_08: automatically injects NODE_OPTIONS=--experimental-vm-modules for ESM projects", async () => {
    fs.writeFileSync(
      path.join(tempDir, "package.json"),
      JSON.stringify({ name: "esm-api", type: "module" }),
      "utf8",
    );
    dockerRunner.run = jest.fn().mockResolvedValue({ success: true, exitCode: 0, stdout: "", stderr: "" });

    const specFile = path.join(tempDir, "tests", "api", "auth.test.js");
    await runSupertest("tc-run-08", tempDir, null, [specFile]);

    const call = dockerRunner.run.mock.calls[0][0];
    expect(call.env.NODE_OPTIONS).toContain("--experimental-vm-modules");
  });

  test("TC_RUN_09: logs ERROR and throws ServiceError(422) when process terminates unexpectedly (exitCode === null)", async () => {
    dockerRunner.run = jest.fn().mockResolvedValue({
      success: false,
      exitCode: null,
      stdout: "",
      stderr: "SIGKILL",
    });

    const specFile = path.join(tempDir, "tests", "api", "auth.test.js");
    await expect(runSupertest("tc-run-09", tempDir, null, [specFile])).rejects.toMatchObject({
      statusCode: 422,
      message: "[SUPERTEST] Integration tests failed (process terminated unexpectedly).",
    });

    expect(addJobLog).toHaveBeenCalledWith(
      "tc-run-09",
      "ERROR",
      "[SUPERTEST] Integration tests failed (process terminated unexpectedly).",
    );
  });

  test("TC_RUN_10: aborts active Supertest/dockerRunner process via job AbortSignal (409)", async () => {
    // 1. Verify runSupertest forwards job abort signal to dockerRunner.run
    const controller = new AbortController();
    registerJobAbortController("tc-run-10-wired", controller);
    let capturedSignal = null;
    dockerRunner.run = jest.fn().mockImplementation(async (opts) => {
      capturedSignal = opts.signal;
      abortJob("tc-run-10-wired");
      return { success: true, exitCode: 0, stdout: "", stderr: "" };
    });

    const specFile = path.join(tempDir, "tests", "api", "auth.test.js");
    await runSupertest("tc-run-10-wired", tempDir, null, [specFile]);
    expect(capturedSignal).toBe(controller.signal);
    expect(capturedSignal.aborted).toBe(true);

    // 2. Verify real dockerRunner host execution terminates cleanly with 409 on AbortSignal
    dockerRunner.run = originalRun;
    fs.writeFileSync(path.join(tempDir, "sleep.mjs"), "setInterval(() => {}, 1000);", "utf8");
    const liveController = new AbortController();
    const pending = dockerRunner.run({
      snapshotPath: tempDir,
      command: `"${process.execPath}" "sleep.mjs"`,
      forceHost: true,
      timeoutMs: 5000,
      signal: liveController.signal,
    });
    setTimeout(() => liveController.abort(), 250);
    await expect(pending).rejects.toMatchObject({ statusCode: 409 });
  });
});
