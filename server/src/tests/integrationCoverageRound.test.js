import { afterEach, beforeEach, expect, jest, test } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    coveredStatements,
    coverageHitMetrics,
    ensureEsmJestGlobalsImports,
    extendIntegrationSuite,
    groupUncoveredFiles,
    readRunCoverage,
} from '../services/integrationCoverageRound.service.js';

let root;
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'covai-integration-round-'));
    for (const file of ['src/a.js', 'src/b.js', 'tests/helper.js']) {
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), `// source of ${file}\nexports.x = 1;\n`);
    }
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const entry = hits => ({
    statementMap: Object.fromEntries(hits.map((_, index) => [index, { start: { line: index + 1 }, end: { line: index + 1 } }])),
    s: Object.fromEntries(hits.map((count, index) => [index, count])), fnMap: {}, f: {}, branchMap: {}, b: {},
});
const coverage = () => ({
    [path.join(root, 'src/a.js')]: entry([1, 0, 0]),
    [path.join(root, 'src/b.js')]: entry([1, 1]),
    [path.join(root, 'tests/helper.js')]: entry([0, 0]),
    [path.join(root, 'src/deleted.js')]: entry([0]),
});
const code = "describe('API', () => {\n  test('old', async () => { expect(1).toBe(1); });\n});\n";

test('only application files with code that was not reached are sent', () => {
    expect(groupUncoveredFiles(coverage(), root).flat().map(item => item.file)).toEqual(['src/a.js']);
    expect(coveredStatements(coverage())).toEqual({ covered: 3, total: 8 });
    expect(coveredStatements({})).toBeNull();
});

test('new scenarios are added and the verified ones stay', async () => {
    const ask = jest.fn(async () => JSON.stringify({ tests: [{ code: "test('new', async () => { expect(2).toBe(2); });" }] }));
    const result = await extendIntegrationSuite({ code, coverage: coverage(), rootDir: root, endpoints: ['GET /api/a'], testFile: 'tests/api.test.js', ask });
    expect(result).toContain("test('old'");
    expect(result).toContain("test('new'");
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0][0]).toContain('GET /api/a');
    expect(ask.mock.calls[0][0]).toContain('source of src/a.js');
    expect(ask.mock.calls[0][0]).not.toContain('source of src/b.js');
});

test('an unavailable AI or full coverage leaves the suite as it is', async () => {
    const ask = jest.fn(async () => { throw new Error('quota'); });
    const args = { code, rootDir: root, endpoints: [], testFile: 'tests/api.test.js', ask };
    expect(await extendIntegrationSuite({ ...args, coverage: coverage() })).toBeNull();
    ask.mockClear();
    expect(await extendIntegrationSuite({ ...args, coverage: { [path.join(root, 'src/b.js')]: entry([1, 1]) } })).toBeNull();
    expect(ask).not.toHaveBeenCalled();
});

test('a run without coverage is reported as unknown', () => {
    expect(readRunCoverage(root)).toBeNull();
    fs.writeFileSync(path.join(root, 'coverage-final.json'), '{broken');
    expect(readRunCoverage(root)).toBeNull();
});

test('a new suite never takes the file of a suite that is already in the project', async () => {
    const { pickNonCollidingTargetFilePath } = await import('../services/integrationApiService.service.js');
    const file = 'tests/integration/api.test.js';
    expect(pickNonCollidingTargetFilePath(file, new Set(), root)).toBe(file);
    fs.mkdirSync(path.join(root, 'tests/integration'), { recursive: true });
    fs.writeFileSync(path.join(root, file), '// applied earlier\n');
    expect(pickNonCollidingTargetFilePath(file, new Set(), root)).toBe('tests/integration/api-2.test.js');
    expect(pickNonCollidingTargetFilePath(file, new Set(['tests/integration/api-2.test.js']), root)).toBe('tests/integration/api-3.test.js');
});

test('ensures ESM @jest/globals imports include test/afterEach when coverage booster appends test(...) blocks', async () => {
    const esmCode = "import { jest, describe, it, expect } from '@jest/globals';\ndescribe('ESM API', () => {\n  it('old', async () => { expect(1).toBe(1); });\n});\n";
    const ask = jest.fn(async () => JSON.stringify({ tests: [{ code: "test('new branch', async () => { expect(2).toBe(2); });" }] }));
    const result = await extendIntegrationSuite({ code: esmCode, coverage: coverage(), rootDir: root, endpoints: ['GET /api/a'], testFile: 'tests/api.test.js', ask });
    expect(result).toContain("test('new branch'");
    expect(result).toMatch(/import\s*\{[^}]*\btest\b[^}]*\}\s*from\s*'@jest\/globals'/);
    expect(ensureEsmJestGlobalsImports("import { describe, it } from '@jest/globals';\nafterEach(() => {});")).toContain('afterEach');
});

test('coverageHitMetrics detects branch-only and function-only gains across backend HTTP files', () => {
    const before = {
        [path.join(root, 'src/a.js')]: {
            s: { 0: 1 },
            f: { 0: 1 },
            b: { 0: [1, 0] },
        },
    };
    const after = {
        [path.join(root, 'src/a.js')]: {
            s: { 0: 1 },
            f: { 0: 1 },
            b: { 0: [1, 1] },
        },
    };
    const m1 = coverageHitMetrics(before, root);
    const m2 = coverageHitMetrics(after, root);
    expect(m2.totalCoveredUnits).toBeGreaterThan(m1.totalCoveredUnits);
    expect(m2.avgPct).toBe(100);
});
