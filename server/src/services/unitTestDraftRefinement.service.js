import fs from 'node:fs';
import path from 'node:path';
import { parse } from '@babel/parser';
import { jsonrepair } from 'jsonrepair';
import { generateText } from './gemini.service.js';
import { withGeminiChannel } from './geminiTokenTracker.service.js';
import { getOpenAiPoolKeys, isOpenAiPrimaryActive } from './openaiPool.service.js';
import { inspectUnitTestQuality } from './unitTestQualityGate.service.js';
import { removeFailedTests, suiteForFile } from './unitTestPartialBatch.service.js';
import { parseExistingTestAst } from './unitTestContextEngineering.service.js';
import { existingTestContractsPreserved } from './unitTestVerification.service.js';
import { describeLocalDependencies, specifierFrom } from '../utils/localDependencyExcerpts.js';
import { repairLocalSpecifiers } from '../utils/localSpecifierRepair.js';
import { isProjectEsm, ensureNodeDomFallback } from './testSanitizer.service.js';
import { convertJestMocksAndStaticImportsToEsm } from './esmTestRepair.service.js';
import { createRequire } from 'node:module';

const nodeRequire = createRequire(import.meta.url);

function healMissingJsdomDirective(code, { rootDir, testFile, framework } = {}) {
    if (!code || typeof code !== 'string' || framework !== 'jest') return code;
    if (!/@jest-environment\s+jsdom/.test(code)) return code;
    let hasJsdom = false;
    if (rootDir) {
        try {
            const searchPaths = [
                testFile ? path.dirname(path.resolve(rootDir, testFile)) : rootDir,
                rootDir,
            ];
            nodeRequire.resolve('jest-environment-jsdom', { paths: searchPaths });
            hasJsdom = true;
        } catch {
            hasJsdom = false;
        }
    }
    if (hasJsdom) return code;
    const replaced = code.replace(/@jest-environment\s+jsdom/g, '@jest-environment node');
    return ensureNodeDomFallback(replaced, { force: true });
}

const SOURCE_CHARACTERS = 45000;
const REFINEMENT_CONCURRENCY = 20;
const ROUND_LIMIT_MS = 28000;
const SECOND_ROUND_START_MS = 95000;
// The keys are limited by requests per minute, so one longer answer is better than several short ones.
const GAP_PER_REQUEST = 80;
const MAX_PARTS = 2;
const GOOD_ENOUGH = { statements: 0.95, branches: 0.9 };
const PARSER = { sourceType: 'unambiguous', plugins: ['typescript', 'jsx'], allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true };
const TEST_CALL = /\b(?:test|it)(?:\.each)?\s*[(`]/;

const REQUEST = {
    responseMimeType: 'application/json',
    temperature: 0.2,
    maxOutputTokens: 16384,
    requestTimeoutMs: 24000,
    totalTimeoutMs: 32000,
    maxAttempts: 2,
    preferGeminiPool: true,
};
const requestOptions = () => isOpenAiPrimaryActive()
    ? { ...REQUEST, requestTimeoutMs: 60000, totalTimeoutMs: 90000, preferGeminiPool: false }
    : REQUEST;
const REWRITE_SCHEMA = { type: 'OBJECT', properties: { file: { type: 'STRING' } }, required: ['file'] };
const TESTS_SCHEMA = {
    type: 'OBJECT',
    properties: {
        tests: {
            type: 'ARRAY',
            items: { type: 'OBJECT', properties: { replaces: { type: 'STRING' }, code: { type: 'STRING' } }, required: ['code'] },
        },
    },
    required: ['tests'],
};

const readAnswer = text => {
    try { return JSON.parse(text); } catch { return JSON.parse(jsonrepair(String(text))); }
};
const normalized = value => String(value || '').replaceAll('\\', '/').toLowerCase();
const share = (covered, total) => total ? covered / total : 1;

/** What the run left uncovered in one source file, in terms the model can act on. Null when the file was not measured. */
export const describeCoverageGap = (coverage, sourceFile) => {
    const entry = Object.entries(coverage || {}).find(([file]) => `/${normalized(file)}`.endsWith(`/${normalized(sourceFile)}`))?.[1];
    if (!entry?.statementMap) return null;
    const statements = Object.entries(entry.s || {});
    const branches = Object.entries(entry.b || {}).flatMap(([id, hits]) => hits.map((count, index) => ({ id, index, count })));
    const lines = [...new Set(statements.filter(([, count]) => !count).map(([id]) => entry.statementMap[id].start.line))].sort((a, b) => a - b);
    const ranges = [];
    for (const line of lines) {
        const last = ranges.at(-1);
        if (last && line <= last[1] + 1) last[1] = line;
        else ranges.push([line, line]);
    }
    return {
        statements: share(statements.filter(([, count]) => count).length, statements.length),
        branches: share(branches.filter(item => item.count).length, branches.length),
        missing: statements.filter(([, count]) => !count).length + branches.filter(item => !item.count).length,
        uncoveredLines: ranges.map(([from, to]) => ({ line: from, text: from === to ? `${from}` : `${from}-${to}` })),
        uncoveredBranches: branches.filter(item => !item.count).map(({ id, index }) => {
            const branch = entry.branchMap[id];
            const line = branch.loc?.start?.line ?? branch.locations?.[index]?.start?.line;
            return { line, text: `line ${line}: ${branch.type} path ${index + 1} of ${entry.b[id].length}` };
        }),
        uncoveredFunctions: Object.entries(entry.f || {}).filter(([, count]) => !count).map(([id]) => {
            const line = entry.fnMap[id].loc?.start?.line ?? entry.fnMap[id].decl?.start?.line;
            return { line, text: `${entry.fnMap[id].name} (line ${line})` };
        }),
    };
};

const GAP_LISTS = ['uncoveredLines', 'uncoveredBranches', 'uncoveredFunctions'];

/** Cut a large gap into consecutive parts of the source, so several short answers can be written at the same time. */
export const splitGap = gap => {
    const parts = Math.min(MAX_PARTS, Math.ceil((gap?.missing || 0) / GAP_PER_REQUEST));
    if (parts <= 1) return [gap];
    const lines = GAP_LISTS.flatMap(name => gap[name].map(item => item.line)).sort((a, b) => a - b);
    const limits = Array.from({ length: parts }, (_, index) => lines[Math.floor(index * lines.length / parts)]);
    return limits.map((from, index) => ({
        ...gap,
        ...Object.fromEntries(GAP_LISTS.map(name => [name, gap[name].filter(item =>
            (index === 0 || item.line >= from) && (index === parts - 1 || item.line < limits[index + 1]))])),
    })).filter(part => GAP_LISTS.some(name => part[name].length));
};
const listed = (items, separator = ', ') => items?.slice(0, 60).map(item => item.text).join(separator) || 'none';
export const describeGap = gap => `lines: ${listed(gap?.uncoveredLines)}\nfunctions: ${listed(gap?.uncoveredFunctions)}\nbranches: ${listed(gap?.uncoveredBranches, '; ')}`;

const RULES = runner => `Rules:
- Read the source to decide the correct expected values. Do not weaken an assertion until it is always true, and never assert a value only because the runner printed it when the source says otherwise.
- Every test needs a real assertion on a return value, a thrown error, a response or a call to a mocked dependency.
- Mock a local dependency with exactly the path given in pathFromTestFile and return the same export shape as the code shown there. Never mock the file under test.
- Keep mocks of external services, databases, timers and process.exit; never let a test reach the network or wait in real time. Use fake timers for delays and retries.
- Do not replace or spy on methods of Node's core modules crypto, fs or path; use real values instead.
- A file that starts asynchronous work when it is loaded has to be given time before the assertions: load it, then repeat \`await new Promise(resolve => setImmediate(resolve))\` about 20 times (keep setImmediate real when you use fake timers).
- If the source has no export or module.exports, require()/import() returns {}: never destructure functions from it; load it for side effects after setting up global/DOM/API mocks and trigger its registered event/message/timer listeners.
- Errors must not escape a describe body: create instances and load modules inside beforeEach or inside the test.
- Use ${runner} APIs only. No .skip, .only, .todo, no snapshots, no comments that explain the fix.`;

const zeroExportNotice = ({ draft, raw }) => {
    if (!raw || /\b(?:export\s+(?:default\b|const\b|let\b|var\b|function\b|async\b|class\b|\{|\*)|module\.exports\b|exports\.[A-Za-z_$])/.test(raw)) {
        return '';
    }
    const internalFns = [...new Set(
        [...raw.matchAll(/(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g)].map(m => m[1]),
    )];
    return `\nCRITICAL ZERO-EXPORT SCRIPT RULE: ${draft.sourceFile} has NO export or module.exports (require/import returns {}). Internal functions${internalFns.length ? ` (${internalFns.join(', ')})` : ''} are private to the script closure and NOT in scope in ${draft.testFile} — NEVER call or destructure them directly by name! Exercise them ONLY via registered DOM/window/chrome/event listeners, callbacks, or fake timers.\n`;
};

const rewritePrompt = ({ draft, gap, problem, source, dependencies, importPath, esmJest = false, zeroExportRule = '' }) => `A generated ${draft.framework} unit test file is unusable. Write a complete replacement that runs and covers as much of the source as possible.

${RULES(draft.framework === 'vitest' ? 'Vitest (vi)' : 'Jest')}
- Load the source under test from '${importPath}'. ${esmJest
    ? "This package uses native Node ES Modules (\"type\": \"module\") with Jest: import { describe, test, it, expect, jest, beforeEach, afterEach } from '@jest/globals', mock dependencies with jest.unstable_mockModule(...) before loading the source with await import(...), and never use CommonJS require()."
    : 'Keep the same module style (require or import) as the current file.'}
- Cover every exported function, every branch and every error path. If the source runs on load, load it inside the tests after its dependencies are mocked.
${zeroExportRule}
WHY THE CURRENT FILE FAILS:
${problem}
${gap ? `\nNOT COVERED: lines ${listed(gap.uncoveredLines)}\n` : ''}
TEST FILE PATH: ${draft.testFile}
CURRENT TEST FILE:
${isPlaceholderDraft(draft) ? `(left out, do not imitate it; module style: ${esmJest ? 'ES module import with @jest/globals and jest.unstable_mockModule' : (/\brequire\(/.test(draft.code) ? 'CommonJS require' : 'ES module import')})` : draft.code}

SOURCE ${draft.sourceFile} (with line numbers):
${source}

LOCAL DEPENDENCIES:
${JSON.stringify(dependencies)}

Return JSON {"file": "<complete test file>"}.`;

const additionPrompt = ({ draft, gap, failures, source, dependencies, zeroExportRule = '' }) => `Improve a generated ${draft.framework} unit test file. Correct the failing tests and add tests for the code that no test reaches yet.

${RULES(draft.framework === 'vitest' ? 'Vitest (vi)' : 'Jest')}
- Answer with individual test(...) or describe(...) statements only. Each one has to be complete, valid code.
- To correct a failing test, set "replaces" to its exact name from the list; your code takes its place. If the test was pointless or its premise is wrong, leave it out.
- To add tests, leave "replaces" empty. They are inserted at the end of the active top-level describe block, so they can use the variables, mocks and beforeEach of that block but not those of nested blocks.
- Do not repeat tests that already pass. Reach every uncovered line, branch and function listed below; skip only what cannot be reached.
${zeroExportRule}
FAILING TESTS:
${failures.length ? JSON.stringify(failures) : 'none'}

NOT COVERED YET:
${describeGap(gap)}

TEST FILE ${draft.testFile}:
${draft.code}

SOURCE ${draft.sourceFile} (with line numbers):
${source}

LOCAL DEPENDENCIES:
${JSON.stringify(dependencies)}

Return JSON {"tests": [{"replaces": "", "code": "test('...', async () => { ... });"}]}.`;

const isTestStatement = statement => {
    let node = statement.type === 'ExpressionStatement' ? statement.expression : null;
    if (node?.type !== 'CallExpression') return false;
    while (node) {
        if (node.type === 'Identifier') return ['test', 'it', 'describe'].includes(node.name);
        if (node.type === 'MemberExpression') {
            if (['skip', 'only', 'todo'].includes(node.property.name)) return false;
            node = node.object;
        } else node = node.type === 'CallExpression' ? node.callee : node.type === 'TaggedTemplateExpression' ? node.tag : null;
    }
    return false;
};

const usableTests = code => {
    try {
        const { body } = parse(code, PARSER).program;
        return body.length > 0 && body.every(isTestStatement) && /\bexpect\s*[(.]/.test(code);
    } catch (error) {
        console.info(`[unitTestDraftRefinement] Ignored a test that does not parse: ${error.message}`);
        return false;
    }
};

/** Put new tests at the end of the active top-level describe block (preferring an expanded resetModules suite if present), or at the end of the file when there is none. */
export const insertTests = (code, tests) => {
    if (!tests.length) return code;
    const suites = parse(code, PARSER).program.body.filter(statement => {
        const call = statement.type === 'ExpressionStatement' && statement.expression;
        return call?.type === 'CallExpression' && call.callee.type === 'Identifier' && call.callee.name === 'describe' &&
            call.arguments.at(-1)?.body?.type === 'BlockStatement';
    });
    const suite = (suites.length > 1
        ? [...suites].reverse().find(s => /\b(?:jest|vi)\.resetModules\s*\(/.test(code.slice(s.start, s.end)))
        : null) || suites[0];
    const block = `\n${tests.map(test => test.trim()).join('\n\n')}\n`;
    if (!suite) return `${code.trimEnd()}\n${block}`;
    const end = suite.expression.arguments.at(-1).body.end - 1;
    return `${code.slice(0, end).trimEnd()}\n${block}${code.slice(end)}`;
};

/** Two tests with the same full name cannot be told apart in a report, so the later ones get a number. */
export const uniqueTestNames = code => {
    const seen = new Map();
    const edits = [];
    const visit = (node, prefix) => {
        if (!node || typeof node !== 'object') return;
        if (node.type === 'CallExpression' && ['describe', 'test', 'it'].includes(node.callee.name) && node.arguments[0]?.type === 'StringLiteral') {
            const [title] = node.arguments;
            const name = `${prefix}${title.value}`;
            if (node.callee.name === 'describe') {
                visit(node.arguments.at(-1), `${name} `);
                return;
            }
            const count = (seen.get(name) || 0) + 1;
            seen.set(name, count);
            if (count > 1) edits.push({ at: title.end - 1, text: ` (${count})` });
            return;
        }
        for (const [key, value] of Object.entries(node)) {
            if (key === 'loc' || key.endsWith('Comments')) continue;
            if (Array.isArray(value)) value.forEach(item => visit(item, prefix));
            else if (value?.type) visit(value, prefix);
        }
    };
    visit(parse(code, PARSER).program, '');
    return edits.sort((a, b) => b.at - a.at).reduce((text, edit) => text.slice(0, edit.at) + edit.text + text.slice(edit.at), code);
};

/**
 * When no AI answered, the generator writes a template that calls every exported function and ignores what happens.
 * That executes lines but proves nothing about them, so such a draft is always worth replacing with real tests.
 */
export const isPlaceholderDraft = ({ code }) => /\b_collect(?:CallableMembers|ControllerActions)\s*=/.test(code || '');

const titleOf = item => [...(item.ancestorTitles || []), item.title].join(' ');

/** Failed tests are taken out and their corrections put in. A correction that cannot be used leaves the rest intact. */
export const applyTestAnswers = (code, answers, failures) => {
    const usable = answers.filter(item => typeof item?.code === 'string' && usableTests(item.code));
    if (!usable.length) return null;
    const replaced = failures.filter(failure => usable.some(item => item.replaces && [titleOf(failure), failure.title].includes(item.replaces)));
    const base = replaced.length ? removeFailedTests(code, replaced)?.code : code;
    if (!base) return null;
    return insertTests(base, usable.map(item => item.code));
};

const numbered = source => source.slice(0, SOURCE_CHARACTERS).split(/\r?\n/).map((line, index) => `${index + 1}| ${line}`).join('\n');

const refineOne = async ({ rootDir, draft: current, testResults, coverage, ask }) => {
    const placeholder = isPlaceholderDraft(current);
    // Beside the project's own tests the template is dropped and the suite starts again from the original.
    const draft = placeholder && current.original ? { ...current, code: current.original } : current;
    const sourcePath = path.resolve(rootDir, draft.sourceFile);
    const raw = fs.readFileSync(sourcePath, 'utf8');
    const suite = suiteForFile(testResults, draft.testFile);
    const assertions = suite?.assertionResults || [];
    // Tests the project already had are never corrected here; only new ones are added beside them.
    const existing = new Set(draft.original
        ? parseExistingTestAst(draft.original, draft.testFile).tests.map(test => test.runnerTitle || test.fullTitle || test.title) : []);
    const failed = assertions.filter(item => item.status === 'failed' && !existing.has(titleOf(item)));
    const passed = assertions.filter(item => item.status === 'passed').length;
    const gap = describeCoverageGap(coverage, draft.sourceFile);
    const esmJest = Boolean(draft.framework === 'jest' && rootDir && isProjectEsm(rootDir, draft.sourceFile));
    const zeroExportRule = zeroExportNotice({ draft, raw });
    const shared = { draft, gap, esmJest, zeroExportRule, source: numbered(raw), dependencies: describeLocalDependencies(rootDir, draft.sourceFile, draft.testFile, raw) };
    const accept = (proposed, { allowEsmConversion = false } = {}) => {
        if (!proposed || !TEST_CALL.test(proposed)) {
            console.info(`[unitTestDraftRefinement] ${draft.testFile} not refined: the answer had no usable test.`);
            return null;
        }
        let repaired = repairLocalSpecifiers(proposed, { rootDir, testFile: draft.testFile });
        if (!draft.original) {
            repaired = healMissingJsdomDirective(repaired, { rootDir, testFile: draft.testFile, framework: draft.framework });
        }
        if (allowEsmConversion && esmJest) {
            repaired = convertJestMocksAndStaticImportsToEsm(repaired, {
                testFilePath: draft.testFile,
                sourceCode: [{ path: draft.sourceFile, content: raw }],
                rootDir,
                targetSourceFile: draft.sourceFile,
            });
            repaired = repairLocalSpecifiers(repaired, { rootDir, testFile: draft.testFile });
        }
        const code = uniqueTestNames(repaired);
        const report = inspectUnitTestQuality({ rootDir, testFile: draft.testFile, sourceFile: draft.sourceFile, framework: draft.framework, code, original: draft.original || '' });
        if (draft.original && !existingTestContractsPreserved(draft.original, code)) return null;
        if (!report.findings.length) return { code, cases: report.cases };
        console.info(`[unitTestDraftRefinement] ${draft.testFile} not refined: ${report.findings[0].reason}`);
        return null;
    };
    // Most tests failing points at the shared setup, which single replacements cannot correct.
    if (!draft.original && (placeholder || draft.rejected || !passed || failed.length > passed)) {
        const problem = draft.rejected || (placeholder
            ? 'It only called every function without checking results. Write a focused suite that covers every branch of the source.' : null) || (failed.length
            ? failed.slice(0, 8).map(item => `${titleOf(item)}: ${String(item.failureMessages?.[0] || '').slice(0, 500)}`).join('\n')
            : String(suite?.message || 'No test in this file ran.').slice(0, 2500));
        const importPath = specifierFrom(draft.testFile, draft.sourceFile).replace(/\.(?:ts|tsx)$/, '');
        const answer = readAnswer(await ask(rewritePrompt({ ...shared, problem, importPath }), { ...requestOptions(), responseSchema: REWRITE_SCHEMA }));
        return accept(typeof answer?.file === 'string' ? `${answer.file.trim()}\n` : null, { allowEsmConversion: true });
    }
    const failures = (placeholder ? [] : failed).slice(0, 15).map(item => ({ name: titleOf(item), error: String(item.failureMessages?.[0] || '').slice(0, 500) }));
    const parts = await Promise.allSettled(splitGap(gap).map(async (part, index) => {
        const answer = readAnswer(await ask(additionPrompt({ ...shared, gap: part, failures: index ? [] : failures }), { ...requestOptions(), responseSchema: TESTS_SCHEMA }));
        return Array.isArray(answer?.tests) ? answer.tests : [];
    }));
    if (parts.every(part => part.status === 'rejected')) throw parts[0].reason;
    return accept(applyTestAnswers(draft.code, parts.flatMap(part => part.value || []), placeholder ? [] : failed));
};

/**
 * True when another round could still help: the file never ran, many of its tests failed, or much of the source is
 * not reached. A few failures in a suite that covers its source are left out later; they are not worth a request.
 */
export const needsRefinement = ({ draft, testResults, coverage }) => {
    if (draft.rejected || isPlaceholderDraft(draft)) return true;
    const assertions = suiteForFile(testResults, draft.testFile)?.assertionResults || [];
    if (assertions.filter(item => item.status === 'failed').length >= assertions.length / 3) return true;
    const gap = describeCoverageGap(coverage, draft.sourceFile);
    return Boolean(gap && (gap.statements < GOOD_ENOUGH.statements || gap.branches < GOOD_ENOUGH.branches));
};

/**
 * Second AI round, based on what the first run of the drafts really showed. Only proposes code:
 * the caller runs it and keeps a file only when it is at least as good as before.
 *
 * @returns {Promise<Map<string, {code: string, cases: object[]}>>} by test file
 */
export async function refineUnitTestDrafts({ rootDir, drafts, testResults, coverage, model = null, generate = null }) {
    const ask = generate || ((prompt, config) => withGeminiChannel('UNIT_TEST', () => generateText(prompt, model, config)));
    const missing = draft => describeCoverageGap(coverage, draft.sourceFile)?.missing ?? Infinity;
    const candidates = drafts.filter(draft => needsRefinement({ draft, testResults, coverage }))
        .sort((a, b) => missing(b) - missing(a) || 0);
    const answers = new Array(candidates.length);
    let next = 0;
    // The provider drops connections when a whole batch asks at once, and one slow answer must not hold up the rest.
    const openAiPrimary = isOpenAiPrimaryActive();
    const roundLimitMs = openAiPrimary ? 75000 : ROUND_LIMIT_MS;
    const concurrency = openAiPrimary ? Math.max(12, getOpenAiPoolKeys().length * 10) : REFINEMENT_CONCURRENCY;
    const deadline = Date.now() + roundLimitMs;
    await Promise.all(Array.from({ length: Math.min(concurrency, candidates.length) }, async () => {
        while (next < candidates.length && Date.now() < deadline) {
            const index = next++;
            const run = () => refineOne({ rootDir, draft: candidates[index], testResults, coverage, ask });
            [answers[index]] = await Promise.allSettled([run().catch(error => {
                if (!/fetch failed|ECONN|socket/i.test(error.message) || Date.now() > deadline) throw error;
                return run();
            })]);
        }
    }));
    const refined = new Map();
    answers.forEach((answer, index) => {
        if (!answer) return;
        if (answer.status === 'rejected') console.warn(`[unitTestDraftRefinement] ${candidates[index].testFile}: ${answer.reason?.message}`);
        else if (answer.value) refined.set(candidates[index].testFile, answer.value);
    });
    return refined;
}

/** The refinement of one job: always one round, and a second one only while the user has not waited long yet. */
export const refineWithinTime = ({ startedAt, model = null, refine = refineUnitTestDrafts }) => {
    let round = 0;
    return async input => ++round > 1 && Date.now() - startedAt > SECOND_ROUND_START_MS ? new Map() : refine({ ...input, model });
};
