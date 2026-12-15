import { describe, expect, jest, test, beforeEach, afterEach } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    applyTestAnswers, describeCoverageGap, insertTests, isPlaceholderDraft, needsRefinement, refineUnitTestDrafts, refineWithinTime, splitGap, uniqueTestNames,
} from '../services/unitTestDraftRefinement.service.js';
import { assembleUnitTestCandidate, isolateAppendedEsmMocksInProposal } from '../services/unitTestChangeSet.service.js';
import { existingTestContractsPreserved } from '../services/unitTestVerification.service.js';
import { withoutWorkerFlags, mergeCoverageSummaries } from '../services/runTestsJob.service.js';
import { analyzeChatbotWorkspace } from '../services/aiEvaluation/designAudit.service.js';

const at = line => ({ start: { line, column: 0 }, end: { line, column: 10 } });
const entry = ({ hits, branches = [] }) => ({
    statementMap: Object.fromEntries(hits.map((_, index) => [index, at(index + 1)])),
    s: Object.fromEntries(hits.map((count, index) => [index, count])),
    fnMap: {}, f: {},
    branchMap: Object.fromEntries(branches.map((_, index) => [index, { type: 'if', loc: at(index + 1) }])),
    b: Object.fromEntries(branches.map((counts, index) => [index, counts])),
});
const suite = (name, ...statuses) => ({
    name, assertionResults: statuses.map((status, index) => ({ status, title: `t${index}`, ancestorTitles: ['S'], failureMessages: status === 'failed' ? ['boom'] : [] })),
});

describe('what the first run left uncovered', () => {
    test('finds a file at the root of the project as well as one inside a package', () => {
        const coverage = { 'src/a.js': entry({ hits: [1, 0, 0, 1] }), 'backend/src/b.js': entry({ hits: [0] }) };
        expect(describeCoverageGap(coverage, 'src/a.js')).toMatchObject({ statements: 0.5, missing: 2, uncoveredLines: [{ line: 2, text: '2-3' }] });
        expect(describeCoverageGap(coverage, 'src/b.js')).toMatchObject({ statements: 0 });
        expect(describeCoverageGap(coverage, 'src/c.js')).toBeNull();
    });

    test('a large gap is split without losing or repeating a line', () => {
        const gap = describeCoverageGap({ 'src/a.js': entry({ hits: Array.from({ length: 400 }, (_, index) => index % 2) }) }, 'src/a.js');
        const parts = splitGap(gap);
        expect(parts.length).toBeGreaterThan(1);
        expect(parts.flatMap(part => part.uncoveredLines.map(item => item.line))).toEqual(gap.uncoveredLines.map(item => item.line));
    });

    test('a suite that covers its source is left alone although one test failed', () => {
        const draft = { testFile: 'tests/a.test.js', sourceFile: 'src/a.js' };
        const testResults = { testResults: [suite('/w/tests/a.test.js', 'passed', 'passed', 'passed', 'passed', 'failed')] };
        expect(needsRefinement({ draft, testResults, coverage: { 'src/a.js': entry({ hits: [1, 1] }) } })).toBe(false);
        expect(needsRefinement({ draft, testResults, coverage: { 'src/a.js': entry({ hits: [1, 0] }) } })).toBe(true);
        expect(needsRefinement({ draft, testResults: { testResults: [] }, coverage: {} })).toBe(true);
    });
});

describe('putting the answers into the draft', () => {
    const code = "describe('S', () => {\n  let x = 1;\n  test('t0', () => { expect(x).toBe(1); });\n  test('t1', () => { expect(x).toBe(2); });\n});\n";

    test('a corrected test takes the place of the failed one and the passing one stays', () => {
        const result = applyTestAnswers(code, [{ replaces: 'S t1', code: "test('t1', () => { expect(x + 1).toBe(2); });" }], [{ ancestorTitles: ['S'], title: 't1' }]);
        expect(result).toContain("test('t0'");
        expect(result).toContain('expect(x + 1).toBe(2)');
        expect(result).not.toContain('expect(x).toBe(2)');
    });

    test.each([
        ['broken syntax', "test('a', () => { expect(1).toBe(1);"],
        ['no assertion', "test('a', () => { run(); });"],
        ['a skipped test', "test.skip('a', () => { expect(1).toBe(1); });"],
        ['code outside a test', "process.exit(1); test('a', () => { expect(1).toBe(1); });"],
    ])('ignores an answer with %s', (_, answer) => {
        expect(applyTestAnswers(code, [{ code: answer }], [])).toBeNull();
    });

    test('new tests can use the variables of the describe block', () => {
        const result = insertTests(code, ["test('new', () => { expect(x).toBe(1); });"]);
        expect(result.indexOf("test('new'")).toBeLessThan(result.lastIndexOf('});'));
        expect(result.indexOf("test('new'")).toBeGreaterThan(result.indexOf("test('t1'"));
    });

    test('inserts into the expanded resetModules describe block when an original partial suite precedes it', () => {
        const multi = [
            "describe('Original Partial', () => {",
            "  test('orig', () => { expect(1).toBe(1); });",
            "});",
            "describe('Expanded Suite', () => {",
            "  beforeAll(async () => { jest.resetModules(); });",
            "  test('exp1', () => { expect(2).toBe(2); });",
            "});",
        ].join('\n');
        const result = insertTests(multi, ["test('exp2', () => { expect(3).toBe(3); });"]);
        expect(result.indexOf("test('exp2'")).toBeGreaterThan(result.indexOf("test('exp1'"));
        expect(result.indexOf("test('exp2'")).toBeLessThan(result.lastIndexOf('});'));
    });

    test('isolates appended ESM unstable_mockModule overrides inside the appended suite beforeAll while preserving original contracts', () => {
        const original = [
            'import { jest, describe, it, expect } from "@jest/globals";',
            'const mockFindMany = jest.fn();',
            'await jest.unstable_mockModule("../src/db.js", () => ({ default: { item: { findMany: mockFindMany } } }));',
            'const { default: itemService } = await import("../src/item.service.js");',
            'describe("item.service partial", () => {',
            '  it("lists items", async () => { mockFindMany.mockResolvedValue([]); expect(await itemService.list()).toEqual([]); });',
            '});',
            '',
        ].join('\n');
        const proposed = [
            original,
            'const mockUpdate = jest.fn();',
            'await jest.unstable_mockModule("../src/db.js", () => ({ default: { item: { findMany: mockFindMany, update: mockUpdate } } }));',
            'describe("item.service expanded", () => {',
            '  it("updates item", async () => { mockUpdate.mockResolvedValue({ id: 1 }); expect(await itemService.save(1)).toEqual({ id: 1 }); });',
            '});',
            '',
        ].join('\n');
        const isolated = isolateAppendedEsmMocksInProposal({ original, proposed, testFile: 'tests/item.service.test.js' });
        expect(existingTestContractsPreserved(original, isolated)).toBe(true);
        expect(isolated).toContain('import { beforeAll } from "@jest/globals";');
        expect(isolated).toContain('let itemService;');
        expect(isolated).toContain('jest.resetModules();');
        expect(isolated).toContain('({ default: itemService } = await import("../src/item.service.js"));');
        const roundTrip = assembleUnitTestCandidate({
            original,
            proposed: isolated,
            testFile: 'tests/item.service.test.js',
            preserveReviewedLayout: true,
        });
        expect(roundTrip.content).toBe(isolated);
    });

    test('relocates top-level mutations on isolated dynamic-import mock bindings into beforeAll', () => {
        const original = [
            'import { jest, describe, it, expect } from "@jest/globals";',
            'const mockArticleFindMany = jest.fn();',
            'await jest.unstable_mockModule("../../src/config/prisma.js", () => ({ default: { article: { findMany: mockArticleFindMany } } }));',
            'const { default: articleService } = await import("../../src/services/article.service.js");',
            'describe("article.service partial", () => {',
            '  it("lists articles", async () => { mockArticleFindMany.mockResolvedValue([]); expect(await articleService.getArticles()).toEqual([]); });',
            '});',
            '',
        ].join('\n');
        const proposed = [
            original,
            'const mockClient = {};',
            'await jest.unstable_mockModule("../../src/config/prisma.js", () => ({ default: mockClient }));',
            'const { default: mockPrisma } = await import("../../src/config/prisma.js");',
            'mockPrisma.article.update = jest.fn();',
            'mockPrisma.event = { findMany: jest.fn() };',
            'describe("Additional article service tests", () => {',
            '  it("updates article", async () => { expect(mockPrisma.article.update).toBeDefined(); });',
            '});',
            '',
        ].join('\n');
        const isolated = isolateAppendedEsmMocksInProposal({ original, proposed, testFile: 'server/tests/unit/article.service.partial.test.js' });
        const beforeAppendedSuite = isolated.split('describe("Additional article service tests"')[0];
        expect(beforeAppendedSuite).not.toContain('mockPrisma.article.update');
        expect(beforeAppendedSuite).not.toContain('mockPrisma.event');
        expect(isolated).toContain('let articleService, mockPrisma;');
        expect(isolated).toContain('mockPrisma.article.update = jest.fn();');
        expect(isolated).toContain('mockPrisma.event = { findMany: jest.fn() };');
    });

    test('a repeated name gets a number, the same name in another block does not', () => {
        const result = uniqueTestNames("describe('A', () => { test('x', () => {}); test('x', () => {}); });\ndescribe('B', () => { test('x', () => {}); });");
        expect(result).toContain("test('x (2)'");
        expect(result.match(/test\('x'/g)).toHaveLength(2);
    });
});

describe('the second round', () => {
    let root;
    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'covai-refine-'));
        fs.mkdirSync(path.join(root, 'src'));
        fs.mkdirSync(path.join(root, 'tests'));
        fs.writeFileSync(path.join(root, 'package.json'), '{"name":"x"}');
        fs.writeFileSync(path.join(root, 'src/dep.js'), 'module.exports = { load: () => 1 };\n');
        fs.writeFileSync(path.join(root, 'src/a.js'), "const { load } = require('./dep');\nconst f = n => (n ? load() : 2);\nmodule.exports = { f };\n");
    });
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
    const coverage = { 'src/a.js': entry({ hits: [1, 1, 1, 0], branches: [[1, 0]] }) };

    test('a file that never ran is rewritten with its error and the right mock paths in the request', async () => {
        const file = "const { f } = require('../src/a');\ntest('two', () => { expect(f(0)).toBe(2); });\n";
        const generate = jest.fn(async () => JSON.stringify({ file }));
        const draft = { testFile: 'tests/a.test.js', sourceFile: 'src/a.js', framework: 'jest', code: 'broken(' };
        const refined = await refineUnitTestDrafts({
            rootDir: root, drafts: [draft], coverage, generate,
            testResults: { testResults: [{ name: `${root}/tests/a.test.js`, message: 'unknown is not defined', assertionResults: [] }] },
        });
        expect(refined.get('tests/a.test.js').code).toBe(file);
        expect(generate.mock.calls[0][0]).toContain('unknown is not defined');
        expect(generate.mock.calls[0][0]).toContain('"pathFromTestFile":"../src/dep.js"');
    });

    test("a suite of the project only receives additions, never a change to the project's own tests", async () => {
        const original = "const { f } = require('../src/a');\ndescribe('S', () => {\n  test('t0', () => { expect(f(0)).toBe(2); });\n});\n";
        const draft = { testFile: 'tests/a.test.js', sourceFile: 'src/a.js', framework: 'jest', code: original, original };
        const generate = async () => JSON.stringify({ tests: [{ replaces: 'S t0', code: "test('one', () => { expect(f(1)).toBe(1); });" }] });
        const refined = await refineUnitTestDrafts({
            rootDir: root, drafts: [draft], coverage, generate, testResults: { testResults: [suite(`${root}/tests/a.test.js`, 'failed')] },
        });
        expect(refined.get('tests/a.test.js').code).toContain("test('t0', () => { expect(f(0)).toBe(2); });");
        expect(refined.get('tests/a.test.js').code).toContain("test('one'");
    });

    test('a template that only calls every function is replaced and is not shown to the model', async () => {
        const code = "const { f } = require('../src/a');\nconst _collectCallableMembers = target => [target];\ntest('runs', () => { expect(f).toBeDefined(); });\n";
        const draft = { testFile: 'tests/a.test.js', sourceFile: 'src/a.js', framework: 'jest', code };
        expect(isPlaceholderDraft(draft)).toBe(true);
        const generate = jest.fn(async () => JSON.stringify({ file: "const { f } = require('../src/a');\ntest('two', () => { expect(f(0)).toBe(2); });" }));
        const refined = await refineUnitTestDrafts({
            rootDir: root, drafts: [draft], generate, coverage: { 'src/a.js': entry({ hits: [1, 1] }) },
            testResults: { testResults: [suite(`${root}/tests/a.test.js`, 'passed')] },
        });
        expect(refined.get('tests/a.test.js').code).toContain("test('two'");
        expect(generate.mock.calls[0][0]).not.toContain('_collectCallableMembers');
        expect(generate.mock.calls[0][0]).toContain('CommonJS require');
    });

    test('a second round only starts while the user has not waited long', async () => {
        const refine = jest.fn(async () => new Map([['a', {}]]));
        const late = refineWithinTime({ startedAt: Date.now() - 200000, refine });
        expect((await late({})).size).toBe(1);
        expect((await late({})).size).toBe(0);
        const early = refineWithinTime({ startedAt: Date.now(), refine });
        await early({});
        expect((await early({})).size).toBe(1);
    });

    test('one failed request does not cost the other files their round', async () => {
        const drafts = ['a', 'b'].map(name => ({ testFile: `tests/${name}.test.js`, sourceFile: 'src/a.js', framework: 'jest', code: '' }));
        const generate = async prompt => {
            if (prompt.includes('tests/b.test.js')) throw new Error('quota');
            return JSON.stringify({ file: "const { f } = require('../src/a');\ntest('two', () => { expect(f(0)).toBe(2); });" });
        };
        const refined = await refineUnitTestDrafts({ rootDir: root, drafts, coverage, generate, testResults: { testResults: [] } });
        expect([...refined.keys()]).toEqual(['tests/a.test.js']);
    });

    test('LLM settings without any call are not reported as a chatbot that can be started', async () => {
        fs.writeFileSync(path.join(root, 'package.json'), '{"name":"x","scripts":{"start":"node src/a.js"}}');
        const settings = "module.exports = { url: 'https://generativelanguage.googleapis.com/v1beta', key: process.env.GEMINI_API_KEY };\n";
        fs.writeFileSync(path.join(root, 'src/env.js'), settings);
        const idle = await analyzeChatbotWorkspace(root);
        expect(idle.detected).toBe(false);
        expect(idle.summary.launchability).toMatchObject({ ready: false, reason: expect.stringContaining('LLM settings') });

        fs.writeFileSync(path.join(root, 'src/chat.js'), `${settings}exports.ask = q => fetch(module.exports.url + '/models/x:generateContent', { method: 'POST', body: q });\n`);
        expect((await analyzeChatbotWorkspace(root)).detected).toBe(true);
    });
});

test.each([
    ['jest --runInBand', 'jest'],
    ['jest --maxWorkers=2 --verbose', 'jest --verbose'],
    ['jest -w 4 -i', 'jest'],
    ['jest --maxWorkers 50%', 'jest'],
    [null, null],
])('worker flags of the project are taken out of %s', (command, expected) => {
    expect(withoutWorkerFlags(command)).toBe(expected);
});

test('mergeCoverageSummaries preserves 0/0 branch and function denominators without +100/+100 inflation', () => {
    const sum1 = {
        'src/services/a.service.js': {
            lines: { total: 50, covered: 45, skipped: 0, pct: 90 },
            statements: { total: 50, covered: 45, skipped: 0, pct: 90 },
            functions: { total: 10, covered: 9, skipped: 0, pct: 90 },
            branches: { total: 20, covered: 16, skipped: 0, pct: 80 },
        },
        'src/config/db.js': {
            lines: { total: 5, covered: 5, skipped: 0, pct: 100 },
            statements: { total: 5, covered: 5, skipped: 0, pct: 100 },
            functions: { total: 0, covered: 0, skipped: 0, pct: 100 },
            branches: { total: 0, covered: 0, skipped: 0, pct: 100 },
        },
    };
    const merged = mergeCoverageSummaries({}, sum1, {});
    expect(merged.total.branches).toEqual({ total: 20, covered: 16, skipped: 0, pct: 80 });
    expect(merged.total.functions).toEqual({ total: 10, covered: 9, skipped: 0, pct: 90 });
    expect(merged.total.lines).toEqual({ total: 55, covered: 50, skipped: 0, pct: 90.9 });
});
