import fs from 'node:fs';
import path from 'node:path';
import { jsonrepair } from 'jsonrepair';
import { applyTestAnswers, describeCoverageGap, describeGap, splitGap, uniqueTestNames } from './unitTestDraftRefinement.service.js';

const MAX_REQUESTS = 10;
const FILES_PER_REQUEST = 3;
const GAP_PER_REQUEST = 40;
const SOURCE_CHARACTERS = 30000;
const ENOUGH = 0.97;
const NOT_APPLICATION_CODE = /(?:^|\/)(?:node_modules|coverage|tests?|__tests__|e2e|dist|build|\.covai-temp)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|covai-/i;

const RESPONSE = {
    responseMimeType: 'application/json',
    responseSchema: {
        type: 'OBJECT',
        properties: { tests: { type: 'ARRAY', items: { type: 'OBJECT', properties: { code: { type: 'STRING' } }, required: ['code'] } } },
        required: ['tests'],
    },
    temperature: 0.2,
    maxOutputTokens: 12000,
    requestTimeoutMs: 20000,
    totalTimeoutMs: 25000,
    maxAttempts: 2,
};

/** Share of covered statements over every application file of a run; null when the run left no coverage. */
export const coveredStatements = coverage => {
    let covered = 0;
    let total = 0;
    for (const entry of Object.values(coverage || {})) {
        const hits = Object.values(entry?.s || {});
        covered += hits.filter(Boolean).length;
        total += hits.length;
    }
    return total ? { covered, total } : null;
};

export const readRunCoverage = coverageDir => {
    const file = coverageDir && path.join(coverageDir, 'coverage-final.json');
    if (!file || !fs.existsSync(file)) return null;
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
        console.warn(`[integrationCoverageRound] Coverage could not be read: ${error.message}`);
        return null;
    }
};

/**
 * How much of a file the requests already enter. A large file whose constructor is all that ever ran usually belongs to
 * a module without a mounted route; asking for tests of it would use up the few requests of a round for nothing.
 */
const enteredShare = (coverage, file) => {
    const entry = Object.entries(coverage).find(([key]) => key.replaceAll('\\', '/').endsWith(file))?.[1];
    const functions = Object.entries(entry?.f || {}).filter(([id]) => entry.fnMap[id]?.name !== 'constructor');
    const anonymousOnly = functions.every(([id]) => /^\(anonymous/.test(entry.fnMap[id]?.name || ''));
    return functions.length && !anonymousOnly ? functions.filter(([, count]) => count).length / functions.length : 1;
};

/** Application files with code no request reached, most promising gap first, grouped so that each group is one short request. */
export const groupUncoveredFiles = (coverage, rootDir) => {
    const files = Object.keys(coverage || {}).flatMap(file => {
        const absolute = path.resolve(rootDir, file);
        const relative = path.relative(rootDir, absolute).replaceAll('\\', '/');
        if (relative.startsWith('..') || NOT_APPLICATION_CODE.test(relative) || !fs.existsSync(absolute)) return [];
        const gap = describeCoverageGap(coverage, relative);
        if (!gap?.missing || (gap.statements >= ENOUGH && gap.branches >= ENOUGH)) return [];
        return splitGap(gap).map(part => ({
            file: relative, absolute, gap: part,
            size: part.uncoveredLines.length + part.uncoveredBranches.length + part.uncoveredFunctions.length,
            promise: gap.missing * enteredShare(coverage, relative),
        }));
    }).sort((a, b) => b.promise - a.promise);
    const groups = [];
    for (const item of files) {
        const last = groups.at(-1);
        if (last && last.length < FILES_PER_REQUEST && last.reduce((sum, entry) => sum + entry.size, 0) + item.size <= GAP_PER_REQUEST) last.push(item);
        else groups.push([item]);
    }
    return groups.slice(0, MAX_REQUESTS);
};

const describeFailures = failures => failures.length ? `
FAILING TESTS, already removed from the file (write a corrected version of each under its own name, with the result the source really gives):
${JSON.stringify(failures.slice(0, 12))}
` : '';

const prompt = ({ code, group, endpoints, testFile, failures }) => `Extend an API integration test file. Its tests already pass, but the requests do not reach all of the server code. Write more tests that send requests which reach the uncovered code listed below.

Rules:
- Answer with individual test(...) or describe(...) statements only, each complete and valid. They are inserted at the end of the first top-level describe block and can use its variables, helpers, login and beforeEach.
- Use the same request helper, mocks, login and response format as the existing tests. Do not change or repeat existing tests and do not redefine mocks of whole modules; override a single mocked function inside the test with mockResolvedValueOnce, mockRejectedValueOnce or spyOn and the data the code expects.
- Known endpoints: ${endpoints.join(', ')}. Do not invent API routes. Where the uncovered code itself handles other requests (static files, unknown paths, unsupported methods, malformed bodies), send those requests.
- Read the source to decide which input, role, stored data or failure leads to each uncovered line, and assert the status code and the response body that the source gives for it. Every test needs a real assertion. Never assert a list of alternative status codes.
- Skip code that no request can reach. No .skip, .only or .todo, no real network, no comments that explain the task.
${describeFailures(failures)}
UNCOVERED CODE:
${group.map(({ file, gap }) => `${file}\n${describeGap(gap)}`).join('\n\n')}

TEST FILE ${testFile}:
${code}

SERVER SOURCE (with line numbers):
${group.map(({ file, absolute }) => `// ${file}\n${fs.readFileSync(absolute, 'utf8').slice(0, SOURCE_CHARACTERS).split(/\r?\n/).map((line, index) => `${index + 1}| ${line}`).join('\n')}`).join('\n\n')}

Return JSON {"tests": [{"code": "test('...', async () => { ... });"}]}.`;

const readAnswer = text => {
    try { return JSON.parse(text); } catch { return JSON.parse(jsonrepair(String(text))); }
};

/**
 * Tests for the server code that the verified suite does not reach. Only proposes code: the caller runs it, leaves
 * out what fails and keeps the result only when it covers more than before.
 *
 * @returns {Promise<string|null>} the extended test file
 */
export async function extendIntegrationSuite({ code, coverage, rootDir, endpoints, testFile, ask, failures = [] }) {
    const groups = groupUncoveredFiles(coverage, rootDir);
    if (!groups.length) return null;
    const answers = await Promise.allSettled(groups.map(async (group, index) => {
        const answer = readAnswer(await ask(prompt({ code, group, endpoints, testFile, failures: index ? [] : failures }), RESPONSE));
        return Array.isArray(answer?.tests) ? answer.tests.map(item => ({ code: item?.code })) : [];
    }));
    for (const { reason } of answers.filter(answer => answer.status === 'rejected')) {
        console.warn(`[integrationCoverageRound] One request failed: ${reason?.message}`);
    }
    const extended = applyTestAnswers(code, answers.flatMap(answer => answer.value || []), []);
    return extended && uniqueTestNames(extended);
}
