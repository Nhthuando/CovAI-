import fs from "fs";
import path from "node:path";
import { ServiceError } from "../utils/serviceError.js";
import { analyzeFailureBreakpoint } from "./failureBreakpointAnalyzer.service.js";
import { normalizeExecutionDetails } from "./systemTestExecutionDetails.service.js";
import { readPlaywrightStepPlan } from "./systemTestStepPlan.service.js";
import { containedPath } from './fullSystemConfig.service.js';
import { cleanStorageText, stripAnsi } from "../utils/pathSanitizer.js";
import { APP_CRASH_PREFIX, summarizeSystemFailure } from "../../../shared/systemCaseCoverage.js";

const readInteractionEvidence = (result, rootDir) => {
  const attachment = result?.attachments?.find(item => item.name === 'covai-interaction-evidence' && item.contentType === 'application/json');
  if (!attachment) return null;
  try {
    let text;
    if (typeof attachment.body === 'string' && attachment.body.length <= 64000) text = Buffer.from(attachment.body, 'base64').toString('utf8');
    else if (rootDir && typeof attachment.path === 'string') {
      const file = containedPath(rootDir, path.relative(rootDir, attachment.path));
      if (fs.statSync(file).size > 48000) return null;
      text = fs.readFileSync(file, 'utf8');
    }
    const evidence = JSON.parse(text);
    return Array.isArray(evidence.controls) ? evidence : null;
  } catch { return null; }
};

/** A page left without any control after an uncaught exception means the tested app itself crashed. */
const describeAppCrash = (evidence) => {
  if (!evidence || evidence.controls.length > 0) return null;
  const message = Array.isArray(evidence.pageErrors) ? evidence.pageErrors.find(item => typeof item === 'string' && item.trim()) : null;
  return message ? `${APP_CRASH_PREFIX} ${stripAnsi(cleanStorageText(message)).replace(/\s+/g, ' ').slice(0, 300)}` : null;
};

const readApiEvidence = (result, rootDir) => {
  const attachment = result?.attachments?.find(item => item.name === 'covai-api-evidence' && item.contentType === 'application/json');
  if (!attachment) return [];
  try {
    let text;
    if (typeof attachment.body === 'string' && attachment.body.length <= 64000) text = Buffer.from(attachment.body, 'base64').toString('utf8');
    else if (rootDir && typeof attachment.path === 'string') {
      const file = containedPath(rootDir, path.relative(rootDir, attachment.path));
      if (fs.statSync(file).size > 48000) return [];
      text = fs.readFileSync(file, 'utf8');
    }
    const calls = JSON.parse(text);
    return Array.isArray(calls) ? calls.slice(0, 50).filter(call => /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(call.method) && /^\/api\/[A-Za-z0-9/_%.-]*$/.test(call.path) && Number.isInteger(call.status) && call.status >= 100 && call.status <= 599).map(call => ({ method: call.method, path: call.path, status: call.status, durationMs: Number.isFinite(call.durationMs) ? Math.min(600000, Math.max(0, call.durationMs)) : null, requestId: typeof call.requestId === 'string' ? call.requestId.slice(0, 100) : null })) : [];
  } catch { return []; }
};

const readReport = (resultPath, fallbackOutput = "") => {
  if (!fs.existsSync(resultPath)) {
    throw new ServiceError(`System test report was not created: ${resultPath}`, 422);
  }

  try {
    const raw = fs.readFileSync(resultPath, "utf8").trim();
    if (!raw) {
      const detail = String(fallbackOutput || "").replace(/\x1b\[[0-9;]*m/g, "").trim().slice(-600);
      throw new Error(detail ? `report is empty (${detail})` : "report is empty");
    }
    try {
      return JSON.parse(raw);
    } catch {
      const firstBrace = raw.indexOf("{");
      const lastBrace = raw.lastIndexOf("}");
      if (firstBrace >= 0 && lastBrace > firstBrace) {
        return JSON.parse(raw.slice(firstBrace, lastBrace + 1));
      }
      throw new Error("No JSON structure found in output");
    }
  } catch (error) {
    throw new ServiceError(`System test report is invalid: ${error.message}`, 422);
  }
};

const normalisePlaywright = (report, startedAt, finishedAt, rootDir = null) => {
  if (report.errors?.length) {
    throw new ServiceError(`Playwright execution failed: ${report.errors.map((error) => error.message || String(error)).join("; ")}`, 422);
  }
  const tests = [];
  const scenarios = [];

  const collectSuite = (suite, parentFile = "") => {
    const currentFile = suite.file || parentFile;
    for (const spec of suite.specs || []) {
      for (const test of spec.tests || []) {
        tests.push(test);

        const results = test.results || [];
        const statuses = results.map((r) => r.status);
        const isFlaky =
          test.status === "flaky" ||
          (statuses.length > 1 &&
            statuses.includes("passed") &&
            statuses.some((s) => ["failed", "timedOut", "interrupted"].includes(s)));
        const isFailed =
          !isFlaky &&
          test.status !== "expected" && test.status !== "skipped" &&
          (statuses.some((s) => ["failed", "timedOut", "interrupted"].includes(s)) ||
            test.status === "unexpected");
        const isPassed = test.status !== "skipped" && !isFlaky && !isFailed && (statuses.includes("passed") || test.status === "expected");

        let statusStr = "passed";
        if (isFlaky) statusStr = "flaky";
        else if (isFailed) statusStr = "failed";
        else if (!isPassed) statusStr = "skipped";

        const totalDuration = results.reduce((acc, r) => acc + (r.duration || 0), 0);
        const failureMessages = [];
        for (const r of results) {
          if (r.error?.message) failureMessages.push(r.error.message);
          for (const e of r.errors || []) {
            if (e.message && !failureMessages.includes(e.message)) failureMessages.push(e.message);
          }
        }

        const lastResult = results.at(-1);
        let breakpoint = {
          failureStep: null,
          failureCategory: null,
          failureCodeSnippet: null,
          domSnapshot: null,
        };
        if (statusStr === "failed" || statusStr === "flaky") {
          breakpoint = analyzeFailureBreakpoint({
            message: lastResult?.error?.message || failureMessages.join("\n"),
            stack: lastResult?.error?.stack || "",
            snippet: lastResult?.error?.snippet || null,
            testFile: currentFile || spec.file || null,
            rootDir,
          });
        }

        const cleanedFailureMessages = failureMessages.map((m) => stripAnsi(cleanStorageText(m)));
        const interactionEvidence = readInteractionEvidence(lastResult, rootDir);
        const appCrash = statusStr === "failed" ? describeAppCrash(interactionEvidence) : null;
        if (appCrash) cleanedFailureMessages.unshift(appCrash);
        scenarios.push({
          title: spec.title || "Unnamed Test",
          suiteName: suite.title || null,
          status: statusStr,
          durationMs: results.some(r => typeof r.duration === 'number') ? totalDuration : null,
          executionDetails: normalizeExecutionDetails({ runner: 'playwright', test, rootDir, plannedSteps: readPlaywrightStepPlan(rootDir, { ...spec, file: report.config?.rootDir ? path.resolve(report.config.rootDir, spec.file || currentFile) : spec.file || currentFile }) }),
          failureMessages: cleanedFailureMessages,
          ...(statusStr === "failed" || statusStr === "flaky"
            ? { failureSummary: summarizeSystemFailure(cleanedFailureMessages) }
            : {}),
          testFile: currentFile || spec.file || null,
          apiCalls: readApiEvidence(lastResult, rootDir),
          screenshotSource: (() => {
            const attachments=results.at(-1)?.attachments || [];
            const attachment=attachments.find(item=>item.name==='evidence' && item.contentType==='image/png' && (item.path || item.body)) || attachments.find(item=>item.contentType==='image/png' && item.path);
            return attachment?.path || (typeof attachment?.body==='string' ? {body:attachment.body} : null);
          })(),
          failureStep: breakpoint.failureStep,
          failureCategory: breakpoint.failureCategory,
          failureCodeSnippet: breakpoint.failureCodeSnippet,
          domSnapshot: interactionEvidence ? JSON.stringify(interactionEvidence) : breakpoint.domSnapshot,
        });
      }
    }
    for (const child of suite.suites || []) collectSuite(child, currentFile);
  };
  for (const suite of report.suites || []) collectSuite(suite);

  const runnerErrors = Array.isArray(report.errors) ? report.errors : [];
  if (runnerErrors.length > 0) {
    for (const err of runnerErrors) {
      const errMsg = err.message || err.stack || (typeof err === "string" ? err : JSON.stringify(err));
      scenarios.push({
        title: "Playwright Runner Error",
        suiteName: "Execution Failure",
        status: "failed",
        durationMs: null,
        failureMessages: [errMsg],
        testFile: err.location?.file || null,
      });
    }
  }

  const stats = report.stats || {};
  let totalTests = tests.length || Number(stats.total ?? (Number(stats.expected || 0) + Number(stats.unexpected || 0) + Number(stats.flaky || 0) + Number(stats.skipped || 0)));
  if (!Number.isFinite(totalTests)) {
    throw new ServiceError("Playwright report does not contain test totals", 422);
  }

  let passedTests = 0;
  let failedTests = 0;
  let flakyTests = 0;
  let skippedTests = 0;

  for (const test of tests) {
    const statuses = (test.results || []).map((result) => result.status);
    const isFlaky =
      test.status === "flaky" ||
      (statuses.length > 1 &&
        statuses.includes("passed") &&
        statuses.some((s) => ["failed", "timedOut", "interrupted"].includes(s)));

    if (test.status === "skipped") {
      skippedTests += 1;
    } else if (isFlaky) {
      flakyTests += 1;
    } else if (test.status === "expected") {
      passedTests += 1;
    } else if (
      statuses.some((status) => ["failed", "timedOut", "interrupted"].includes(status)) ||
      test.status === "unexpected"
    ) {
      failedTests += 1;
    } else if (statuses.some((status) => status === "passed") || test.status === "expected") {
      passedTests += 1;
    } else {
      skippedTests += 1;
    }
  }

  if (tests.length === 0) {
    flakyTests = Number(stats.flaky || 0);
    failedTests = Number(stats.unexpected || 0);
    skippedTests = Number(stats.skipped || 0);
    passedTests = Math.max(0, totalTests - failedTests - flakyTests - skippedTests);
  }
  if (totalTests === 0) {
    throw new ServiceError("Playwright did not execute any tests", 422);
  }

  if (runnerErrors.length > 0) {
    failedTests += runnerErrors.length;
    totalTests = Math.max(totalTests, passedTests + failedTests + flakyTests + skippedTests);
  }

  const passRatePct = totalTests > 0 ? Number(((passedTests / totalTests) * 100).toFixed(1)) : null;

  return {
    totalTests,
    passedTests,
    failedTests,
    flakyTests,
    skippedTests,
    stabilityScorePct: null,
    passRatePct,
    durationMs: Number(stats.duration) || Math.max(0, finishedAt - startedAt),
    status: (failedTests > 0 || runnerErrors.length > 0) ? "FAILED" : "PASSED",
    startedAt,
    finishedAt,
    scenarios,
  };
};

const normaliseCypress = (report, startedAt, finishedAt, rootDir = null) => {
  const stats = report.stats || report;
  const totalTests = Number(stats.tests ?? stats.total ?? 0);
  if (!Number.isFinite(totalTests)) {
    throw new ServiceError("Cypress report does not contain test totals", 422);
  }
  const failedTests = Number(stats.failures || stats.failed || 0);
  const skippedTests = Number(stats.pending || stats.skipped || 0);
  const flakyTests = Number(stats.flaky || 0);
  const passedTests = Number.isFinite(Number(stats.passes ?? stats.passed))
    ? Number(stats.passes ?? stats.passed)
    : Math.max(0, totalTests - failedTests - flakyTests - skippedTests);

  const scenarios = [];
  if (Array.isArray(report.runs)) {
    for (const run of report.runs) {
      const testFile = run.spec?.relative || run.spec?.name || null;
      for (const t of run.tests || []) {
        const title = Array.isArray(t.title) ? t.title.join(" > ") : t.title || "Unnamed Test";
        let status = "passed";
        if (t.state === "failed") status = "failed";
        else if (t.state === "pending" || t.state === "skipped") status = "skipped";
        else if (t.flaky || (t.attempts && t.attempts.length > 1 && t.state === "passed")) status = "flaky";

        let breakpoint = {
          failureStep: null,
          failureCategory: null,
          failureCodeSnippet: null,
          domSnapshot: null,
        };
        if (status === "failed" || status === "flaky") {
          breakpoint = analyzeFailureBreakpoint({
            message: t.displayError || (t.attempts && t.attempts[0]?.error?.message) || "",
            stack: t.stack || (t.attempts && t.attempts[0]?.error?.stack) || "",
            testFile,
            rootDir,
          });
        }

        scenarios.push({
          title,
          suiteName: Array.isArray(t.title) && t.title.length > 1 ? t.title[0] : null,
          status,
          durationMs: t.duration || 0,
          executionDetails: normalizeExecutionDetails({ runner: 'cypress', test: t, rootDir }),
          failureMessages: t.displayError ? [t.displayError] : [],
          testFile,
          failureStep: breakpoint.failureStep,
          failureCategory: breakpoint.failureCategory,
          failureCodeSnippet: breakpoint.failureCodeSnippet,
          domSnapshot: breakpoint.domSnapshot,
        });
      }
    }
  }

  // Cypress's Mocha JSON reporter supplies flat test records, not run/attempt trees.
  if (!Array.isArray(report.runs)) {
    const array = value => Array.isArray(value) ? value : [];
    const key = t => `${t.file || ''}:${t.fullTitle || t.title || ''}`;
    const pending = new Set(array(report.pending).map(key));
    const failed = new Set(array(report.failures).map(key));
    const passed = new Set(array(report.passes).map(key));
    const records = Array.isArray(report.tests) ? report.tests : [
      ...array(report.passes).map(t => ({ ...t, state: 'passed' })),
      ...array(report.failures).map(t => ({ ...t, state: 'failed' })),
      ...array(report.pending).map(t => ({ ...t, state: 'skipped' })),
    ];
    for (const t of records) {
      const hasError = t.err && Object.keys(t.err).length > 0;
      const status = t.state || (t.pending || pending.has(key(t)) ? 'skipped' : hasError || failed.has(key(t)) ? 'failed' : passed.has(key(t)) ? 'passed' : 'unknown');
      scenarios.push({
        title: t.fullTitle || t.title || 'Unnamed Test', suiteName: null, status,
        durationMs: typeof t.duration === 'number' ? t.duration : null,
        testFile: t.file || null, failureMessages: t.err?.message ? [t.err.message] : [],
        executionDetails: normalizeExecutionDetails({ runner: 'cypress', rootDir, test: {
          ...t, state: status, attempts: [{ status, duration: t.duration, error: t.err, startTime: t.startTime }],
        } }),
      });
    }
  }

  const passRatePct = totalTests > 0 ? Number(((passedTests / totalTests) * 100).toFixed(1)) : null;

  return {
    totalTests,
    passedTests,
    failedTests,
    flakyTests,
    skippedTests,
    stabilityScorePct: null,
    passRatePct,
    durationMs: Number(stats.duration) || Math.max(0, finishedAt - startedAt),
    status: failedTests > 0 ? "FAILED" : "PASSED",
    startedAt,
    finishedAt,
    scenarios,
  };
};

export const parseSystemTestResult = ({ runner, resultPath, startedAt, finishedAt, rootDir = null, stderr = "" }) => {
  if (!["playwright", "cypress"].includes(runner)) {
    throw new ServiceError("Unsupported system test runner", 400);
  }
  const start = startedAt instanceof Date ? startedAt : new Date(startedAt);
  const finish = finishedAt instanceof Date ? finishedAt : new Date(finishedAt);
  if (Number.isNaN(start.getTime()) || Number.isNaN(finish.getTime())) {
    throw new ServiceError("System test timestamps are invalid", 422);
  }
  const report = readReport(resultPath, stderr);
  return runner === "playwright"
    ? normalisePlaywright(report, start, finish, rootDir)
    : normaliseCypress(report, start, finish, rootDir);
};
