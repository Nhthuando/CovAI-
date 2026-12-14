import fs from 'node:fs';
import path from 'node:path';
import { parse } from '@babel/parser';
import { jsonrepair } from 'jsonrepair';
import { applyTestAnswers, describeCoverageGap, describeGap, splitGap, uniqueTestNames } from './unitTestDraftRefinement.service.js';
import { isBackendHttpIntegrationFile, resolveHttpReachableBackendFiles } from './integrationFileCoverage.service.js';

const MAX_REQUESTS = 5;
const MAX_CONCURRENCY = 3;
const FILES_PER_REQUEST = 3;
const GAP_PER_REQUEST = 55;
const SOURCE_CHARACTERS = 40000;
const ENOUGH = 0.96;
const NOT_APPLICATION_CODE = /(?:^|\/)(?:node_modules|coverage|tests?|__tests__|e2e|dist|build|\.covai-temp)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|covai-/i;

const JEST_GLOBALS_CANDIDATES = [
    'jest',
    'describe',
    'it',
    'test',
    'expect',
    'beforeAll',
    'afterAll',
    'beforeEach',
    'afterEach',
];

/**
 * Ensures Native ESM Jest files importing `@jest/globals` include every Jest global
 * referenced anywhere in the file (e.g. `test(...)` added to a file that originally only imported `it`).
 */
export const ensureEsmJestGlobalsImports = code => {
    if (!code || typeof code !== 'string') return code;
    const importRe = /import\s*\{([^}]+)\}\s*from\s*(['"])@jest\/globals\2\s*;?/;
    const match = code.match(importRe);
    if (!match) return code;

    const existing = match[1]
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
    const presentNames = new Set(existing.map(spec => spec.split(/\s+as\s+/)[0].trim()));

    for (const candidate of JEST_GLOBALS_CANDIDATES) {
        if (presentNames.has(candidate)) continue;
        const usedRe = new RegExp(`\\b${candidate}\\b`);
        if (usedRe.test(code)) {
            existing.push(candidate);
            presentNames.add(candidate);
        }
    }

    const quote = match[2];
    return code.replace(importRe, `import { ${existing.join(', ')} } from ${quote}@jest/globals${quote};`);
};

const RESPONSE = {
    responseMimeType: 'application/json',
    responseSchema: {
        type: 'OBJECT',
        properties: { tests: { type: 'ARRAY', items: { type: 'OBJECT', properties: { code: { type: 'STRING' } }, required: ['code'] } } },
        required: ['tests'],
    },
    temperature: 0.2,
    maxOutputTokens: 12000,
    requestTimeoutMs: 25000,
    totalTimeoutMs: 32000,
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

/**
 * Tracks exact statement, branch, and function coverage across HTTP-reachable backend files
 * so coverage booster rounds keep new scenarios that improve branches or functions as well as statements.
 */
export const coverageHitMetrics = (coverage, rootDir = '', { allowedFiles = null } = {}) => {
    const entries = Object.entries(coverage || {});
    if (!entries.length) return null;

    const reachableSet = rootDir ? resolveHttpReachableBackendFiles(rootDir) : null;
    const allowedSet = Array.isArray(allowedFiles) && allowedFiles.length > 0
        ? new Set(allowedFiles.map(f => String(f || '').replaceAll('\\', '/').replace(/^\/+/, '').toLowerCase()))
        : null;
    const filtered = entries.filter(([rawFile]) => {
        const cleanRaw = String(rawFile || '').replaceAll('\\', '/');
        if (!rootDir) {
            if (NOT_APPLICATION_CODE.test(cleanRaw)) return false;
            if (allowedSet) {
                const lowerRaw = cleanRaw.replace(/^\/+/, '').toLowerCase();
                return (
                    allowedSet.has(lowerRaw) ||
                    [...allowedSet].some(af => lowerRaw.endsWith(`/${af}`) || af.endsWith(`/${lowerRaw}`))
                );
            }
            return true;
        }
        const abs = path.resolve(rootDir, rawFile);
        const rel = path.relative(rootDir, abs).replaceAll('\\', '/');
        if (rel.startsWith('..')) return false;
        if (!isBackendHttpIntegrationFile(rel)) return false;
        const norm = rel.toLowerCase();
        if (allowedSet) {
            return allowedSet.has(norm) || [...allowedSet].some(af => norm.endsWith(`/${af}`) || af.endsWith(`/${norm}`));
        }
        if (reachableSet) {
            return (
                reachableSet.has(norm) ||
                reachableSet.has(norm.replace(/^(?:apps\/(?:api|server|backend)|packages\/api|server|backend|api)\//, ''))
            );
        }
        return true;
    });
    if (allowedSet && filtered.length === 0) return null;
    const activeEntries = filtered.length > 0 ? filtered : entries;

    let sCov = 0, sTot = 0, bCov = 0, bTot = 0, fCov = 0, fTot = 0;
    for (const [, entry] of activeEntries) {
        const sVals = Object.values(entry?.s || {});
        sCov += sVals.filter(v => Number(v) > 0).length;
        sTot += sVals.length;

        const fVals = Object.values(entry?.f || {});
        fCov += fVals.filter(v => Number(v) > 0).length;
        fTot += fVals.length;

        for (const bArr of Object.values(entry?.b || {})) {
            if (Array.isArray(bArr)) {
                bCov += bArr.filter(v => Number(v) > 0).length;
                bTot += bArr.length;
            }
        }
    }
    if (sTot === 0 && bTot === 0 && fTot === 0) return null;

    const sPct = sTot > 0 ? (sCov / sTot) * 100 : 100;
    const bPct = bTot > 0 ? (bCov / bTot) * 100 : (sCov > 0 ? 100 : 0);
    const fPct = fTot > 0 ? (fCov / fTot) * 100 : (sCov > 0 ? 100 : 0);
    const avgPct = Number(((sPct + sPct + bPct + fPct) / 4).toFixed(2));

    return {
        statementsCovered: sCov,
        statementsTotal: sTot,
        branchesCovered: bCov,
        branchesTotal: bTot,
        functionsCovered: fCov,
        functionsTotal: fTot,
        totalCoveredUnits: sCov + bCov + fCov,
        avgPct,
    };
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
 * How much of a file the requests already enter. Even files at 0% get a baseline floor (0.25)
 * so reachable backend services/utilities that have not been triggered yet are still prioritized.
 */
const enteredShare = (coverage, file) => {
    const entry = Object.entries(coverage).find(([key]) => key.replaceAll('\\', '/').endsWith(file))?.[1];
    const functions = Object.entries(entry?.f || {}).filter(([id]) => entry.fnMap[id]?.name !== 'constructor');
    const anonymousOnly = functions.every(([id]) => /^\(anonymous/.test(entry.fnMap[id]?.name || ''));
    if (!functions.length || anonymousOnly) return 1;
    const ratio = functions.filter(([, count]) => count).length / functions.length;
    return Math.max(0.25, ratio);
};

/** Application files with code no request reached, most promising gap first, grouped so that each group is one short request. */
export const groupUncoveredFiles = (coverage, rootDir, { allowedFiles = null } = {}) => {
    const reachableSet = rootDir ? resolveHttpReachableBackendFiles(rootDir) : null;
    const allowedSet = Array.isArray(allowedFiles) && allowedFiles.length > 0
        ? new Set(allowedFiles.map(f => String(f || '').replaceAll('\\', '/').replace(/^\/+/, '').toLowerCase()))
        : null;
    const files = Object.keys(coverage || {}).flatMap(file => {
        const absolute = path.resolve(rootDir, file);
        const relative = path.relative(rootDir, absolute).replaceAll('\\', '/');
        if (
            relative.startsWith('..') ||
            NOT_APPLICATION_CODE.test(relative) ||
            !isBackendHttpIntegrationFile(relative) ||
            !fs.existsSync(absolute)
        ) {
            return [];
        }
        const norm = relative.toLowerCase();
        if (allowedSet) {
            if (!allowedSet.has(norm) && ![...allowedSet].some(af => norm.endsWith(`/${af}`) || af.endsWith(`/${norm}`))) {
                return [];
            }
        } else if (reachableSet) {
            if (!reachableSet.has(norm) && !reachableSet.has(norm.replace(/^(?:server|backend|api)\//, ''))) {
                return [];
            }
        }
        const gap = describeCoverageGap(coverage, relative);
        if (!gap?.missing || (gap.statements >= ENOUGH && gap.branches >= ENOUGH)) return [];
        return splitGap(gap).map(part => {
            const weightedMissing =
                part.uncoveredLines.length +
                part.uncoveredBranches.length * 2.5 +
                part.uncoveredFunctions.length * 4;
            return {
                file: relative,
                absolute,
                gap: part,
                size: part.uncoveredLines.length + part.uncoveredBranches.length + part.uncoveredFunctions.length,
                promise: weightedMissing * enteredShare(coverage, relative),
            };
        });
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

const describeMissingCases = missingCases => Array.isArray(missingCases) && missingCases.length ? `
MISSING REQUIRED ENDPOINT CASES (include a passing scenario for each of these as well):
${missingCases.slice(0, 12).map(mc => `- ${mc.method} ${mc.path}: ${(mc.missingLabels || []).join(', ')}`).join('\n')}
` : '';

const listPublicAssets = rootDir => {
    if (!rootDir) return '';
    for (const relDir of ['public', 'server/public', 'backend/public']) {
        const dir = path.join(rootDir, relDir);
        if (!fs.existsSync(dir)) continue;
        try {
            const entries = fs.readdirSync(dir, { withFileTypes: true })
                .filter(e => e.isFile())
                .map(e => `/${e.name}`)
                .slice(0, 12);
            if (entries.length) {
                return `\nExisting static asset paths in ${relDir}/ (request these exact URLs when covering static file & Content-Type branches): ${entries.join(', ')}\n`;
            }
        } catch (_) {}
    }
    return '';
};

const BOOSTER_PARSER_OPTS = {
    sourceType: 'unambiguous',
    plugins: ['typescript', 'jsx'],
    allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true,
};

const summarizeTestFileForBooster = code => {
    const text = String(code || '');
    if (text.length <= 20000) return text;
    const head = text.slice(0, 12500);
    const tail = text.slice(-4500);
    const middle = text.slice(12500, -4500);
    const omittedTitles = [];
    const titleRe = /\b(?:it|test)\s*\(\s*(['"])((?:\\.|(?!\1)[^\\\r\n])*)\1/g;
    let m;
    while ((m = titleRe.exec(middle)) !== null && omittedTitles.length < 40) {
        omittedTitles.push(m[2]);
    }
    const omittedNote = `\n  // ... [${omittedTitles.length} middle passing scenarios omitted for brevity${omittedTitles.length ? `: ${omittedTitles.map(t => JSON.stringify(t)).join(', ')}` : ''}] ...\n`;
    return `${head}${omittedNote}${tail}`;
};

export const sanitizeProposedBoosterSnippet = rawCode => {
    if (typeof rawCode !== 'string' || !rawCode.trim()) return null;
    let ast;
    try {
        ast = parse(rawCode, BOOSTER_PARSER_OPTS);
    } catch {
        return null;
    }
    const body = ast.program?.body || [];
    if (!body.length) return null;

    const edits = [];
    let hasDisallowedDynamicTests = false;
    let keptStatements = 0;

    const visit = (node, insideLoop = false, insideTestBody = false) => {
        if (!node || typeof node !== 'object' || hasDisallowedDynamicTests) return;
        const isLoop =
            insideLoop ||
            node.type === 'ForStatement' ||
            node.type === 'ForOfStatement' ||
            node.type === 'ForInStatement' ||
            node.type === 'WhileStatement' ||
            node.type === 'DoWhileStatement';

        if (node.type === 'CallExpression') {
            const callee = node.callee;
            if (
                callee?.type === 'MemberExpression' &&
                callee.property?.type === 'Identifier' &&
                (callee.property.name === 'each' || callee.property.name === 'for')
            ) {
                hasDisallowedDynamicTests = true;
                return;
            }
            if (callee?.type === 'Identifier' && (callee.name === 'it' || callee.name === 'test' || callee.name === 'describe')) {
                if (isLoop && (callee.name === 'it' || callee.name === 'test')) {
                    hasDisallowedDynamicTests = true;
                    return;
                }
                const titleArg = node.arguments?.[0];
                if (titleArg?.type === 'TemplateLiteral' && titleArg.expressions.length === 0) {
                    const cooked = (titleArg.quasis?.[0]?.value?.cooked ?? '').replace(/\s+/g, ' ').trim();
                    edits.push([titleArg.start, titleArg.end, JSON.stringify(cooked || 'scenario')]);
                } else if (titleArg?.type === 'StringLiteral' && /[\r\n]/.test(titleArg.value)) {
                    edits.push([titleArg.start, titleArg.end, JSON.stringify(titleArg.value.replace(/\s+/g, ' ').trim())]);
                } else if (!titleArg || (titleArg.type !== 'StringLiteral' && titleArg.type !== 'TemplateLiteral')) {
                    hasDisallowedDynamicTests = true;
                    return;
                }
            }
            if (
                insideTestBody &&
                callee?.type === 'MemberExpression' &&
                callee.property?.type === 'Identifier' &&
                callee.property.name === 'mockRejectedValue' &&
                callee.object?.type !== 'CallExpression' &&
                typeof callee.property.start === 'number' &&
                typeof callee.property.end === 'number'
            ) {
                edits.push([callee.property.start, callee.property.end, 'mockRejectedValueOnce']);
            }
        }

        const nextInsideTestBody =
            insideTestBody ||
            (node.type === 'CallExpression' &&
                node.callee?.type === 'Identifier' &&
                (node.callee.name === 'it' || node.callee.name === 'test'));

        for (const [key, value] of Object.entries(node)) {
            if (key === 'loc' || key.endsWith('Comments')) continue;
            if (Array.isArray(value)) {
                for (const child of value) {
                    if (child?.type) visit(child, isLoop, nextInsideTestBody);
                }
            } else if (value?.type) {
                visit(value, isLoop, nextInsideTestBody);
            }
        }
    };

    for (const stmt of body) {
        if (stmt.type === 'ImportDeclaration') {
            edits.push([stmt.start, stmt.end, '']);
            continue;
        }
        keptStatements++;
        visit(stmt, false, false);
    }

    if (hasDisallowedDynamicTests || keptStatements === 0) return null;
    if (!edits.length) return rawCode.trim();

    edits.sort((a, b) => b[0] - a[0]);
    let patched = rawCode;
    for (const [start, end, replacement] of edits) {
        patched = `${patched.slice(0, start)}${replacement}${patched.slice(end)}`;
    }
    const trimmed = patched.trim();
    return trimmed || null;
};

export const buildExtendedIntegrationCandidate = (baseCode, snippets) => {
    if (!Array.isArray(snippets) || !snippets.length) return null;
    const extended = applyTestAnswers(baseCode, snippets, []);
    return extended && ensureEsmJestGlobalsImports(uniqueTestNames(extended));
};

const prompt = ({ code, group, endpoints, testFile, failures, missingCases, rootDir, strictEndpointsOnly = false }) => {
    const prefersIt = /\bit\s*\(\s*['"`]/.test(code) && !/\btest\s*\(\s*['"`]/.test(code);
    const callFn = prefersIt ? 'it' : 'test';
    const compactCode = summarizeTestFileForBooster(code);
    return `Extend an API integration test file so backend code coverage exceeds 92% across statements, branches, functions, and lines. Its current tests already pass, and your new tests will be inserted at the end of the first top-level describe(...) block.

Rules:
- Answer with individual ${callFn}('unique title', async () => { ... }) statements ONLY (each with a static string literal title — do NOT wrap in describe(...), do NOT put variables outside ${callFn}(...), and never generate tests inside for/forEach/.each loops). They are inserted at the end of the first top-level describe block and can use all top-level variables, app/server handle, mocks, helpers, login, and beforeEach in TEST FILE below.
- Use the EXACT same request helper (e.g. request(app), request(server), setupTestContext()), module system (ESM vs CommonJS), mocks, auth headers/cookies, and response assertions as the existing tests. Do not change or repeat existing tests and NEVER mock, spy on, or mutate internal project services/controllers/routes or ES module namespaces ([object Module]); override leaf DB/SDK jest.fn() mocks inside each individual test using .mockResolvedValueOnce(...) or .mockRejectedValueOnce(...) (NEVER persistent .mockRejectedValue(...) without Once, and wrap any temporary spy in try { ... } finally { spy.mockRestore(); }) with populated realistic records (or null when testing non-duplicate creation / not-found branches!) so service loops, aggregations, calculations, and branches execute!
- If an uncovered file in UNCOVERED CODE TO REACH is an internal wrapper/client/adapter class whose methods were overwritten with jest.fn() in TEST FILE's helper (e.g. setupTestContext), instantiate or exercise the real un-overwritten class with a mocked underlying SDK (e.g. client.sdk = { ... } or overrides) so its real methods and branches execute! To reach Express global error-handling middleware ((err, req, res, next)), send a malformed JSON payload (e.g. .set('Content-Type', 'application/json').send('{ invalid json')) to a mounted JSON route!
${strictEndpointsOnly ? `- STRICT SELECTIVE ENDPOINT SCOPE: The user selected ONLY these endpoint(s): ${endpoints.join(', ')}. Every new test MUST send HTTP requests EXCLUSIVELY to these exact endpoint(s). NEVER send requests to any other route, static file, or unselected endpoint.` : `- Known endpoints: ${endpoints.join(', ')}. Do not invent API routes. Where the uncovered code itself handles other HTTP requests (static files, unknown 404 paths, path traversal 403, unsupported 405 methods like POST/DELETE, malformed JSON bodies, or middleware edge cases), send those exact HTTP requests!${listPublicAssets(rootDir)}`}
- Read SERVER SOURCE carefully to craft the exact payload, query parameters, URL params, headers, mocked DB return rows, or mocked DB/SDK error that reaches EVERY uncovered line, branch, and function listed below, and assert the exact single status code and response body the source returns. Never assert an array of alternative status codes.
- Skip code that no HTTP request can ever reach. No .skip, .only or .todo, no real network calls.
${describeFailures(failures)}${describeMissingCases(missingCases)}
UNCOVERED CODE TO REACH:
${group.map(({ file, gap }) => `${file}\n${describeGap(gap)}`).join('\n\n')}

TEST FILE ${testFile}:
${compactCode}

SERVER SOURCE (with line numbers):
${group.map(({ file, absolute }) => `// ${file}\n${fs.readFileSync(absolute, 'utf8').slice(0, SOURCE_CHARACTERS).split(/\r?\n/).map((line, index) => `${index + 1}| ${line}`).join('\n')}`).join('\n\n')}

Return JSON {"tests": [{"code": "${callFn}('...', async () => { ... });"}]}.`;
};

const readAnswer = text => {
    try { return JSON.parse(text); } catch { return JSON.parse(jsonrepair(String(text))); }
};

/**
 * Tests for the server code that the verified suite does not reach. Only proposes code: the caller runs it, leaves
 * out what fails and keeps the result only when it covers more than before.
 *
 * @returns {Promise<string|null>} the extended test file
 */
export async function extendIntegrationSuite({ code, coverage, rootDir, endpoints, testFile, ask, failures = [], missingCases = [], onGroupSnippets = null, allowedFiles = null, strictEndpointsOnly = false }) {
    const groups = groupUncoveredFiles(coverage, rootDir, { allowedFiles });
    if (!groups.length) return null;
    const answers = new Array(groups.length);
    let cursor = 0;
    const workerCount = Math.min(MAX_CONCURRENCY, groups.length);
    await Promise.all(Array.from({ length: workerCount }, async () => {
        while (cursor < groups.length) {
            const index = cursor++;
            const group = groups[index];
            try {
                const answer = readAnswer(await ask(prompt({
                    code,
                    group,
                    endpoints,
                    testFile,
                    rootDir,
                    failures: index ? [] : failures,
                    missingCases: index ? [] : missingCases,
                    strictEndpointsOnly,
                }), RESPONSE));
                const sanitized = Array.isArray(answer?.tests)
                    ? answer.tests
                        .map(item => sanitizeProposedBoosterSnippet(item?.code))
                        .filter(Boolean)
                        .map(clean => ({ code: clean }))
                    : [];
                answers[index] = {
                    status: 'fulfilled',
                    value: sanitized,
                };
            } catch (reason) {
                answers[index] = { status: 'rejected', reason };
            }
        }
    }));
    for (const { reason } of answers.filter(answer => answer?.status === 'rejected')) {
        console.warn(`[integrationCoverageRound] One request failed: ${reason?.message}`);
    }
    const nonEmptyGroups = answers
        .map(answer => answer?.value || [])
        .filter(groupItems => groupItems.length > 0);
    if (typeof onGroupSnippets === 'function') {
        onGroupSnippets(nonEmptyGroups);
    }
    return buildExtendedIntegrationCandidate(code, nonEmptyGroups.flat());
}
