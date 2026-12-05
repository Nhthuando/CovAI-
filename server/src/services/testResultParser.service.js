import fs from "fs";
import path from "path";
import { canonicalizeFilePath, cleanStoragePath, cleanStorageText, stripAnsi } from "../utils/pathSanitizer.js";
import { extractTestRequests } from "./testSourceParser.service.js";
import { summarizeUnitFailure } from "../../../shared/unitTestCaseCoverage.js";

/**
 * Helper to extract real duration from test execution results JSON
 */
export const extractExecutionDurationMs = (raw, runnerElapsedMs = 0) => {
    if (!raw || typeof raw !== "object") return Math.max(0, Math.round(runnerElapsedMs));
    if (Number(raw.durationMs) > 0) return Math.round(Number(raw.durationMs));
    if (Number(raw.duration) > 0) return Math.round(Number(raw.duration));

    let duration = 0;
    if (Array.isArray(raw.testResults)) {
        for (const suite of raw.testResults) {
            const perf = Number(suite?.perfStats?.runtime || suite?.perfStats?.duration || 0);
            if (perf > 0) {
                duration += perf;
            } else if (suite.endTime && suite.startTime && suite.endTime > suite.startTime) {
                duration += (suite.endTime - suite.startTime);
            } else if (Array.isArray(suite.assertionResults)) {
                for (const a of suite.assertionResults) {
                    const d = Number(a?.duration || 0);
                    if (d > 0) duration += d;
                }
            }
        }
    }

    if (duration <= 0 && Number(raw.endTime) > Number(raw.startTime) && Number(raw.startTime) > 0) {
        duration = Number(raw.endTime) - Number(raw.startTime);
    }

    if (duration <= 0 && Number(raw.startTime) > 0 && Array.isArray(raw.testResults)) {
        const maxEnd = raw.testResults.reduce((max, s) => Math.max(max, Number(s.endTime || 0)), 0);
        if (maxEnd > raw.startTime) duration = maxEnd - raw.startTime;
    }

    const rounded = Math.round(duration);
    if (rounded <= 0 && runnerElapsedMs > 0) {
        return Math.max(0, Math.round(runnerElapsedMs));
    }

    return Math.max(0, rounded);
};

/**
 * Helper to find a file by candidate names in either dir or dir's parent
 */
const findExistingFile = (dir, names) => {
    for (const name of names) {
        const p1 = path.join(dir, name);
        if (fs.existsSync(p1)) return p1;
    }
    const parentDir = path.dirname(dir);
    for (const name of names) {
        const p2 = path.join(parentDir, name);
        if (fs.existsSync(p2)) return p2;
    }
    return null;
};

/**
 * Parse Jest JSON output file
 * @param {string} coverageDir 
 * @param {Object} [options]
 * @param {Array} [options.aiTests] List of AiTest records with filePath and metaJson
 * @param {string} [options.rootDir] Root directory of project snapshot
 * @returns {Object|null}
 */
export const parseJestResults = (coverageDir, options = {}) => {
    const resultsPath = findExistingFile(coverageDir, ["jest-results.json", "test-results.json", "test-result.json"]);
    console.log(`[TEST-RESULT] parsing Jest results from: ${resultsPath || coverageDir}`);

    if (!resultsPath) {
        console.error(`[TEST-RESULT] File not found in ${coverageDir}`);
        return null;
    }
    try {
        let raw;
        try {
            raw = JSON.parse(fs.readFileSync(resultsPath, "utf8"));
        } catch (jsonErr) {
            console.warn(`[TEST-RESULT] Partial or malformed Jest JSON in ${resultsPath}, attempting recovery:`, jsonErr.message);
            try {
                const content = fs.readFileSync(resultsPath, "utf8");
                const match = content.match(/(\{[\s\S]*\})/);
                if (match) raw = JSON.parse(match[1]);
            } catch (_) {}
            if (!raw) {
                return {
                    totalTests: 0,
                    passedTests: 0,
                    failedTests: 1,
                    skippedTests: 0,
                    durationMs: 0,
                    status: "FAILED",
                    scenarios: [{
                        title: "Test Execution Output Unreadable",
                        suiteName: path.basename(resultsPath),
                        status: "failed",
                        duration: 0,
                        failureMessages: [`Failed to parse runner output: ${jsonErr.message}`],
                        testFile: null
                    }]
                };
            }
        }

        // Calculate duration
        const duration = extractExecutionDurationMs(raw, options.runnerElapsedMs);

        const scenarios = [];
        if (raw.testResults) {
            raw.testResults.forEach(suite => {
                const suiteFile = suite.testFilePath || suite.name;
                const cleanedSuiteFile = canonicalizeFilePath(suiteFile, options.rootDir) || cleanStoragePath(suiteFile);
                if (suite.assertionResults && suite.assertionResults.length > 0) {
                    suite.assertionResults.forEach(assertion => {
                        const cleanedMsgs = (assertion.failureMessages || []).map(m => stripAnsi(cleanStorageText(m)));
                        scenarios.push({
                            title: assertion.title,
                            suiteName: assertion.ancestorTitles ? assertion.ancestorTitles.join(" > ") : "",
                            status: assertion.status, // "passed", "failed", "pending"
                            duration: assertion.duration || 0,
                            failureMessages: cleanedMsgs,
                            ...(assertion.status === "failed" && cleanedMsgs.length > 0 ? { failureSummary: summarizeUnitFailure(cleanedMsgs) } : {}),
                            testFile: cleanedSuiteFile
                        });
                    });
                } else if (suite.status === "failed" || suite.message || suite.failureMessage || suite.testExecError) {
                    // Test suite failed at module load or syntax phase
                    const suiteFailMsg = stripAnsi(cleanStorageText(suite.failureMessage || suite.message || suite.testExecError?.stack || suite.testExecError?.message || "Test suite failed to run"));
                    
                    // Recover registered scenarios for this test file
                    let registeredScenarios = [];
                    
                    // 1. Match against options.aiTests if available
                    if (Array.isArray(options.aiTests)) {
                        const matchedAiTest = options.aiTests.find(t => {
                            if (!t.filePath) return false;
                            const normT = t.filePath.replace(/\\/g, '/');
                            const normSuite = (cleanedSuiteFile || "").replace(/\\/g, '/');
                            return normSuite.endsWith(normT) || normT.endsWith(normSuite);
                        });

                        if (matchedAiTest) {
                            if (matchedAiTest.metaJson) {
                                try {
                                    const meta = typeof matchedAiTest.metaJson === 'string' ? JSON.parse(matchedAiTest.metaJson) : matchedAiTest.metaJson;
                                    if (Array.isArray(meta.requests) && meta.requests.length > 0) {
                                        registeredScenarios = meta.requests.map(r => ({
                                            title: r.testName,
                                            suiteName: r.suiteName || path.basename(cleanedSuiteFile),
                                            scenarioId: r.scenarioId,
                                            testId: matchedAiTest.id
                                        }));
                                    }
                                } catch (_) {}
                            }

                            if (registeredScenarios.length === 0 && matchedAiTest.content) {
                                try {
                                    const reqs = extractTestRequests(matchedAiTest.content, cleanedSuiteFile);
                                    if (Array.isArray(reqs) && reqs.length > 0) {
                                        registeredScenarios = reqs.map(r => ({
                                            title: r.testName,
                                            suiteName: r.suiteName || path.basename(cleanedSuiteFile),
                                            scenarioId: r.scenarioId || null,
                                            testId: matchedAiTest.id
                                        }));
                                    }
                                } catch (_) {}
                            }
                        }
                    }

                    // 2. Fallback: Parse test file directly from disk if not yet recovered
                    const diskSuitePath = cleanedSuiteFile
                        ? (fs.existsSync(cleanedSuiteFile)
                            ? cleanedSuiteFile
                            : (options.rootDir ? path.resolve(options.rootDir, cleanedSuiteFile) : cleanedSuiteFile))
                        : null;
                    if (registeredScenarios.length === 0 && diskSuitePath && fs.existsSync(diskSuitePath)) {
                        try {
                            const fileContent = fs.readFileSync(diskSuitePath, 'utf8');
                            const reqs = extractTestRequests(fileContent, cleanedSuiteFile || diskSuitePath);
                            if (Array.isArray(reqs) && reqs.length > 0) {
                                registeredScenarios = reqs.map(r => ({
                                    title: r.testName,
                                    suiteName: r.suiteName || path.basename(cleanedSuiteFile),
                                    scenarioId: r.scenarioId || null,
                                    testId: null
                                }));
                            }
                        } catch (_) {}
                    }

                    // 3. Emit registered scenarios with TEST_SCRIPT_ERROR failure details
                    if (registeredScenarios.length > 0) {
                        for (const sc of registeredScenarios) {
                            scenarios.push({
                                title: sc.title,
                                suiteName: sc.suiteName,
                                status: "failed",
                                duration: (suite.endTime && suite.startTime) ? (suite.endTime - suite.startTime) : 0,
                                failureMessages: [suiteFailMsg],
                                testFile: cleanedSuiteFile || null,
                                scenarioId: sc.scenarioId || null,
                                testId: sc.testId || null,
                                isSuiteLevelFailure: true
                            });
                        }
                    } else {
                        // Fallback: suite-level placeholder only if no scenarios could be identified
                        scenarios.push({
                            title: path.basename(cleanedSuiteFile || suite.name || "Test Suite"),
                            suiteName: path.basename(cleanedSuiteFile || suite.name || "Test Suite"),
                            status: "failed",
                            duration: (suite.endTime && suite.startTime) ? (suite.endTime - suite.startTime) : 0,
                            failureMessages: [suiteFailMsg],
                            testFile: cleanedSuiteFile || null,
                            isSuiteLevelFailure: true
                        });
                    }
                }
            });
        }

        const totalTests = Math.max(raw.numTotalTests || 0, scenarios.length);
        const failedTests = Math.max(raw.numFailedTests || 0, scenarios.filter(s => s.status === 'failed').length);
        const allSuitesFailedToLoad =
            (raw.numTotalTests || 0) === 0 &&
            (
                (raw.numRuntimeErrorTestSuites || 0) > 0 ||
                (scenarios.length > 0 && scenarios.every(s => s.isSuiteLevelFailure))
            );

        const results = {
            totalTests,
            passedTests: Math.max(raw.numPassedTests || 0, scenarios.filter(s => s.status === 'passed').length),
            failedTests,
            skippedTests: Math.max(raw.numPendingTests || 0, scenarios.filter(s => ['pending', 'skipped', 'todo'].includes(s.status)).length),
            durationMs: duration,
            status: failedTests > 0 || raw.numRuntimeErrorTestSuites > 0 || raw.success === false ? "FAILED" : "PASSED",
            allSuitesFailedToLoad,
            scenarios
        };

        const scenariosPath = path.join(coverageDir, "unit-scenarios.json");
        fs.writeFileSync(scenariosPath, JSON.stringify(scenarios, null, 2), "utf8");

        console.log(`[TEST-RESULT] parsed ${scenarios.length} scenarios.`, {
            total: results.totalTests,
            status: results.status
        });
        return results;
    } catch (err) {
        console.error(`[TEST-RESULT] Error parsing ${resultsPath}:`, err);
        return {
            totalTests: 0,
            passedTests: 0,
            failedTests: 1,
            skippedTests: 0,
            durationMs: 0,
            status: "FAILED",
            scenarios: [{
                title: "Test Result Parse Error",
                suiteName: path.basename(resultsPath || "Jest"),
                status: "failed",
                duration: 0,
                failureMessages: [err.message],
                testFile: null
            }]
        };
    }
};

/** Derive dashboard notices without reading coverage artifacts or querying the database. */
export const deriveRunStatusNotices = (testRun, latestJob = null) => {
    const scenarios = testRun?.scenarios || [];
    const failedScenarios = scenarios.filter(s => String(s.status).toLowerCase() === "failed");
    const failedSuites = [...new Set(failedScenarios.map(s => cleanStoragePath(s.testFile)).filter(Boolean))];
    const isFatalFailure = latestJob?.status === "FAILED" || scenarios.some(s => s.isSuiteLevelFailure) ||
        [latestJob?.errorMessage, ...scenarios.flatMap(s => s.failureMessages || [])]
            .some(m => /Cannot find (?:module|package)|Test suite failed to run/i.test(m || ""));
    const hasTestFailures = (testRun?.failedTests || 0) > 0 || failedScenarios.length > 0;
    return {
        isFatalFailure,
        hasTestFailures,
        failedSuites,
        failedSuite: failedSuites[0] || null,
        latestRunStatus: isFatalFailure ? "failed" : hasTestFailures ? "passed_with_failures" :
            testRun?.status === "PASSED" ? "passed" : !testRun && !latestJob ? "not_run" : "success",
    };
};

/**
 * Helper to convert raw scenario list to Prisma relation create input
 * @param {Array} scenarios 
 * @returns {Object|undefined}
 */
export const formatScenariosForPrisma = (scenarios) => {
    if (!Array.isArray(scenarios) || scenarios.length === 0) {
        return undefined;
    }
    return {
        create: scenarios.map(s => ({
            title: s.title || s.name || "Untitled Scenario",
            suiteName: s.suiteName || (Array.isArray(s.ancestorTitles) ? s.ancestorTitles.join(" > ") : null),
            status: s.status || "UNKNOWN",
            durationMs: typeof s.duration === "number" ? s.duration : (typeof s.durationMs === "number" ? s.durationMs : 0),
            failureMessages: (Array.isArray(s.failureMessages) ? s.failureMessages : (s.failureMessages ? [String(s.failureMessages)] : [])).map(m => cleanStorageText(m)),
            testFile: cleanStoragePath(s.testFile) || null,
            targetEndpoint: s.targetEndpoint || null,
            failureLayer: s.failureLayer || null,
            responseStatus: typeof s.responseStatus === 'number' ? s.responseStatus : null,
            responseData: s.responseData ? (typeof s.responseData === 'object' ? s.responseData : null) : null,
            isFaultyExistingTest: Boolean(s.isFaultyExistingTest)
        }))
    };
};

/**
 * Explicitly constructs a Prisma-safe TestRun.create payload from parsed Jest/Vitest results.
 * Strips non-schema fields (such as `allSuitesFailedToLoad`) so Prisma validation never fails.
 */
export const buildPrismaTestRunData = (snapshotId, type, parsedResults, timestamps = {}) => {
    if (!parsedResults || typeof parsedResults !== "object") return null;
    const formattedScenarios = formatScenariosForPrisma(parsedResults.scenarios);
    const now = new Date();
    const dataPayload = {
        snapshotId,
        type,
        totalTests: Number(parsedResults.totalTests || 0),
        passedTests: Number(parsedResults.passedTests || 0),
        failedTests: Number(parsedResults.failedTests || 0),
        skippedTests: Number(parsedResults.skippedTests || 0),
        durationMs: Number(parsedResults.durationMs || 0),
        status: parsedResults.status || "FAILED",
        startedAt: timestamps.startedAt || now,
        finishedAt: timestamps.finishedAt || now,
    };
    if (formattedScenarios) {
        dataPayload.scenarios = formattedScenarios;
    }
    return dataPayload;
};

/**
 * Parse Vitest JSON output file
 * @param {string} coverageDir
 * @param {Object} [options]
 * @param {Array} [options.aiTests] List of AiTest records with filePath and metaJson
 * @param {string} [options.rootDir] Root directory of project snapshot
 * @return {Object|null}
 */
export const parseVitestResults = (coverageDir, options = {}) => {
    const resultsPath = findExistingFile(coverageDir, ["vitest-results.json", "test-results.json", "test-result.json"]);
    console.log(`[TEST-RESULT] parsing Vitest results from: ${resultsPath || coverageDir}`);

    if (!resultsPath) {
        console.error(`[TEST-RESULT] File not found in ${coverageDir}`);
        return null;
    }
    try {
        let raw;
        try {
            raw = JSON.parse(fs.readFileSync(resultsPath, "utf8"));
        } catch (jsonErr) {
            console.warn(`[TEST-RESULT] Partial or malformed Vitest JSON in ${resultsPath}, attempting recovery:`, jsonErr.message);
            try {
                const content = fs.readFileSync(resultsPath, "utf8");
                const match = content.match(/(\{[\s\S]*\})/);
                if (match) raw = JSON.parse(match[1]);
            } catch (_) {}
            if (!raw) {
                return {
                    totalTests: 0,
                    passedTests: 0,
                    failedTests: 1,
                    skippedTests: 0,
                    durationMs: 0,
                    status: "FAILED",
                    scenarios: [{
                        title: "Vitest Execution Output Unreadable",
                        suiteName: path.basename(resultsPath),
                        status: "failed",
                        duration: 0,
                        failureMessages: [`Failed to parse Vitest output: ${jsonErr.message}`],
                        testFile: null
                    }]
                };
            }
        }

        // Vitest JSON output format is highly compatible with Jest
        const duration = extractExecutionDurationMs(raw, options.runnerElapsedMs);

        const scenarios = [];
        if (raw.testResults) {
            raw.testResults.forEach(suite => {
                const cleanedSuiteFile = canonicalizeFilePath(suite.name, options.rootDir);
                if (suite.assertionResults?.length) {
                    suite.assertionResults.forEach(assertion => {
                        const cleanedMsgs = (assertion.failureMessages || []).map(m => stripAnsi(cleanStorageText(m)));
                        scenarios.push({
                            title: assertion.title,
                            suiteName: assertion.ancestorTitles ? assertion.ancestorTitles.join(" > ") : "",
                            status: assertion.status,
                            duration: assertion.duration || 0,
                            failureMessages: cleanedMsgs,
                            ...(assertion.status === "failed" && cleanedMsgs.length > 0 ? { failureSummary: summarizeUnitFailure(cleanedMsgs) } : {}),
                            testFile: cleanedSuiteFile
                        });
                    });
                } else if (suite.status === "failed" || suite.message) {
                    // Test suite failed at module load or syntax phase
                    const suiteFailMsg = suite.message ? stripAnsi(cleanStorageText(suite.message)) : "Test suite failed to run";

                    // Recover registered scenarios for this test file
                    let registeredScenarios = [];

                    // 1. Match against options.aiTests if available
                    if (Array.isArray(options.aiTests)) {
                        const matchedAiTest = options.aiTests.find(t => {
                            if (!t.filePath) return false;
                            const normT = t.filePath.replace(/\\/g, '/');
                            const normSuite = (cleanedSuiteFile || "").replace(/\\/g, '/');
                            return normSuite.endsWith(normT) || normT.endsWith(normSuite);
                        });

                        if (matchedAiTest) {
                            if (matchedAiTest.metaJson) {
                                try {
                                    const meta = typeof matchedAiTest.metaJson === 'string' ? JSON.parse(matchedAiTest.metaJson) : matchedAiTest.metaJson;
                                    if (Array.isArray(meta.requests) && meta.requests.length > 0) {
                                        registeredScenarios = meta.requests.map(r => ({
                                            title: r.testName,
                                            suiteName: r.suiteName || path.basename(cleanedSuiteFile),
                                            scenarioId: r.scenarioId,
                                            testId: matchedAiTest.id
                                        }));
                                    }
                                } catch (_) {}
                            }

                            if (registeredScenarios.length === 0 && matchedAiTest.content) {
                                try {
                                    const reqs = extractTestRequests(matchedAiTest.content, cleanedSuiteFile);
                                    if (Array.isArray(reqs) && reqs.length > 0) {
                                        registeredScenarios = reqs.map(r => ({
                                            title: r.testName,
                                            suiteName: r.suiteName || path.basename(cleanedSuiteFile),
                                            scenarioId: r.scenarioId || null,
                                            testId: matchedAiTest.id
                                        }));
                                    }
                                } catch (_) {}
                            }
                        }
                    }

                    // 2. Fallback: Parse test file directly from disk if not yet recovered
                    const diskSuitePath = cleanedSuiteFile
                        ? (fs.existsSync(cleanedSuiteFile)
                            ? cleanedSuiteFile
                            : (options.rootDir ? path.resolve(options.rootDir, cleanedSuiteFile) : cleanedSuiteFile))
                        : null;
                    if (registeredScenarios.length === 0 && diskSuitePath && fs.existsSync(diskSuitePath)) {
                        try {
                            const fileContent = fs.readFileSync(diskSuitePath, 'utf8');
                            const reqs = extractTestRequests(fileContent, cleanedSuiteFile || diskSuitePath);
                            if (Array.isArray(reqs) && reqs.length > 0) {
                                registeredScenarios = reqs.map(r => ({
                                    title: r.testName,
                                    suiteName: r.suiteName || path.basename(cleanedSuiteFile),
                                    scenarioId: r.scenarioId || null,
                                    testId: null
                                }));
                            }
                        } catch (_) {}
                    }

                    // 3. Emit registered scenarios with TEST_SCRIPT_ERROR failure details
                    if (registeredScenarios.length > 0) {
                        for (const sc of registeredScenarios) {
                            scenarios.push({
                                title: sc.title,
                                suiteName: sc.suiteName,
                                status: "failed",
                                duration: (suite.endTime && suite.startTime) ? (suite.endTime - suite.startTime) : 0,
                                failureMessages: [suiteFailMsg],
                                testFile: cleanedSuiteFile || null,
                                scenarioId: sc.scenarioId || null,
                                testId: sc.testId || null,
                                isSuiteLevelFailure: true
                            });
                        }
                    } else {
                        // Fallback: suite-level placeholder only if no scenarios could be identified
                        scenarios.push({
                            title: path.basename(cleanedSuiteFile || suite.name || "Test Suite"),
                            suiteName: path.basename(cleanedSuiteFile || suite.name || "Test Suite"),
                            status: "failed",
                            duration: (suite.endTime && suite.startTime) ? (suite.endTime - suite.startTime) : 0,
                            failureMessages: [suiteFailMsg],
                            testFile: cleanedSuiteFile || null,
                            isSuiteLevelFailure: true
                        });
                    }
                }
            });
        }

        const totalTests = Math.max(raw.numTotalTests || 0, scenarios.length);
        const failedTests = Math.max(raw.numFailedTests || 0, scenarios.filter(s => s.status === 'failed').length);
        const passedTests = Math.max(raw.numPassedTests || 0, scenarios.filter(s => s.status === 'passed').length);
        const skippedTests = Math.max(raw.numPendingTests || 0, scenarios.filter(s => ['pending', 'skipped', 'todo'].includes(s.status)).length);
        const allSuitesFailedToLoad =
            (raw.numTotalTests || 0) === 0 &&
            (
                (raw.numRuntimeErrorTestSuites || 0) > 0 ||
                (scenarios.length > 0 && scenarios.every(s => s.isSuiteLevelFailure))
            );

        const results = {
            totalTests,
            passedTests,
            failedTests,
            skippedTests,
            durationMs: duration,
            status: (raw.success && failedTests === 0 && !allSuitesFailedToLoad) ? "PASSED" : "FAILED",
            allSuitesFailedToLoad,
            scenarios
        };

        try {
            const targetDir = fs.existsSync(coverageDir) && fs.statSync(coverageDir).isDirectory() ? coverageDir : path.dirname(resultsPath);
            const scenariosPath = path.join(targetDir, "integration-scenarios.json");
            fs.writeFileSync(scenariosPath, JSON.stringify(scenarios, null, 2), "utf8");
        } catch (_) {}

        console.log(`[TEST-RESULT] parsed:`, results);
        return results;
    } catch (err) {
        console.error(`[TEST-RESULT] Error parsing ${resultsPath}:`, err);
        return {
            totalTests: 0,
            passedTests: 0,
            failedTests: 1,
            skippedTests: 0,
            durationMs: 0,
            status: "FAILED",
            scenarios: [{
                title: "Vitest Result Parse Error",
                suiteName: path.basename(resultsPath || "Vitest"),
                status: "failed",
                duration: 0,
                failureMessages: [err.message],
                testFile: null
            }]
        };
    }
};

/**
 * Parse Cypress JSON output file
 * @param {string} rootDir
 * @returns {Object|null}
 */
export const parseCypressResults = (rootDir) => {
    const resultsPath = path.join(rootDir, "cypress-results.json");
    console.log(`[TEST-RESULT] parsing Cypress results from: ${resultsPath}`);

    if (!fs.existsSync(resultsPath)) {
        console.error(`[TEST-RESULT] File not found: ${resultsPath}`);
        return null;
    }
    try {
        const raw = JSON.parse(fs.readFileSync(resultsPath, "utf8"));

        const results = {
            totalTests: raw.stats?.tests || 0,
            passedTests: raw.stats?.passes || 0,
            failedTests: raw.stats?.failures || 0,
            skippedTests: raw.stats?.pending || 0,
            durationMs: raw.stats?.duration || 0,
            status: (raw.stats?.failures || 0) === 0 ? "PASSED" : "FAILED"
        };

        console.log(`[TEST-RESULT] parsed:`, results);
        return results;
    } catch (err) {
        console.error(`[TEST-RESULT] Error parsing ${resultsPath}:`, err);
        throw new Error(`Cypress execution result was not available for TestRun persistence. Path: ${resultsPath}. Error: ${err.message}`);
    }
};

/**
 * Parse Playwright JSON output file
 * @param {string} rootDir
 * @returns {Object|null}
 */
export const parsePlaywrightResults = (rootDir) => {
    const resultsPath = path.join(rootDir, "playwright-results.json");
    console.log(`[TEST-RESULT] parsing Playwright results from: ${resultsPath}`);

    if (!fs.existsSync(resultsPath)) {
        console.error(`[TEST-RESULT] File not found: ${resultsPath}`);
        return null;
    }
    try {
        const raw = JSON.parse(fs.readFileSync(resultsPath, "utf8"));

        const passed = raw.stats?.expected || 0;
        const failed = (raw.stats?.unexpected || 0) + (raw.stats?.flaky || 0);
        const skipped = raw.stats?.skipped || 0;
        const total = passed + failed + skipped;

        const results = {
            totalTests: total,
            passedTests: passed,
            failedTests: failed,
            skippedTests: skipped,
            durationMs: raw.stats?.duration || 0,
            status: failed === 0 ? "PASSED" : "FAILED"
        };

        console.log(`[TEST-RESULT] parsed:`, results);
        return results;
    } catch (err) {
        console.error(`[TEST-RESULT] Error parsing ${resultsPath}:`, err);
        throw new Error(`Playwright execution result was not available for TestRun persistence. Path: ${resultsPath}. Error: ${err.message}`);
    }
};
