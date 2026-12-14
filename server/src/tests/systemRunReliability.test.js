import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { applicationSourceFingerprint, prepareWarmAutWorkspace } from '../services/warmAutWorkspace.service.js';
import { applyRewrittenTests, collectExpectations, repairFailedSystemDraft, withholdUnreachedScenarios } from '../services/systemDraftRepair.service.js';
import { readPageSnapshot } from '../services/verifiedSystemGeneration.service.js';
import { startupOutput } from '../services/autLifecycle.service.js';
import { runtimeDependencyFingerprint } from '../services/projectRuntimePlan.service.js';
import { isLiveDatabaseReady } from '../services/systemRuntimeResources.service.js';
import { prepareFullSystemExecution } from '../services/fullSystemExecutionPreparation.service.js';

const roots = [];
const write = (root, files) => {
    for (const [file, content] of Object.entries(files)) {
        const target = path.join(root, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
    }
    return root;
};
const folder = (files = {}) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'covai-system-run-'));
    roots.push(root);
    return write(root, files);
};
afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const scenario = (title, body, assertion = `await expect(page.getByRole('heading', { name: 'Cart' })).toBeVisible();`) => `test('${title}', async ({ page }) => {
  await test.step('Action: READ - open the page', async () => {
    ${body}
  });
  await test.step('Assert: content', async () => {
    ${assertion}
  });
  await test.step('Evidence: verified outcome', async () => {
    await test.info().attach('evidence', { body: await page.screenshot(), contentType: 'image/png' });
  });
});`;
const suite = (...tests) => `import { test, expect } from '@playwright/test';\n\n${tests.join('\n\n')}\n`;
const report = (root, items) => {
    const file = path.join(root, 'results.json');
    fs.writeFileSync(file, JSON.stringify({
        suites: [{
            specs: items.map(({ title, error, pageErrors }) => ({
                title,
                tests: [{
                    results: [{
                        status: error ? 'failed' : 'passed',
                        ...(error && { error: { message: error }, errors: [{ message: error }] }),
                        attachments: pageErrors ? [{ name: 'covai-interaction-evidence', body: Buffer.from(JSON.stringify({ controls: [], pageErrors })).toString('base64') }] : [],
                    }],
                }],
            })),
        }],
    }));
    return file;
};

describe('warm application workspace', () => {
    it('keeps installed packages and unchanged files, and removes what the last run left', () => {
        const base = folder();
        const source = folder({ 'src/app.js': 'one', 'src/old.js': 'x', 'package.json': '{}' });
        const warm = prepareWarmAutWorkspace({ sourceRoot: source, key: 'k', base });
        write(warm, {
            'node_modules/.cache/babel.json': 'cache',
            'upload.tmp': 'left by the app',
            '.covai-system-test/runtime-dependencies.json': 'receipt',
            '.covai-system-test/egress/a.jsonl': 'old',
        });
        const past = new Date(2020, 1, 1);
        fs.utimesSync(path.join(warm, 'package.json'), past, past);
        fs.rmSync(path.join(source, 'src/old.js'));
        fs.writeFileSync(path.join(source, 'src/app.js'), 'two');

        expect(prepareWarmAutWorkspace({ sourceRoot: source, key: 'k', base })).toBe(warm);
        expect(fs.readFileSync(path.join(warm, 'src/app.js'), 'utf8')).toBe('two');
        expect(fs.existsSync(path.join(warm, 'src/old.js'))).toBe(false);
        expect(fs.existsSync(path.join(warm, 'upload.tmp'))).toBe(false);
        expect(fs.existsSync(path.join(warm, 'node_modules/.cache/babel.json'))).toBe(true);
        expect(fs.existsSync(path.join(warm, '.covai-system-test/runtime-dependencies.json'))).toBe(true);
        expect(fs.existsSync(path.join(warm, '.covai-system-test/egress'))).toBe(false);
        // A bundler recompiles by modification time, so identical files must not be rewritten.
        expect(fs.statSync(path.join(warm, 'package.json')).mtime.getFullYear()).toBe(2020);
    });

    it('never touches a directory that another running CovAI process owns', () => {
        const base = folder({ 'k/.covai-owner.json': JSON.stringify({ pid: process.ppid }), 'k/live.txt': 'in use' });
        expect(prepareWarmAutWorkspace({ sourceRoot: folder({ 'a.js': '1' }), key: 'k', base })).toBeNull();
        expect(fs.existsSync(path.join(base, 'k/live.txt'))).toBe(true);
    });

    it('restarts the app for changed source but not for a new test file', () => {
        const root = folder({ 'src/app.js': '1' });
        const before = applicationSourceFingerprint(root);
        write(root, { 'tests/e2e/covai-1.spec.mjs': 'test' });
        expect(applicationSourceFingerprint(root)).toBe(before);
        write(root, { 'src/app.js': '2' });
        expect(applicationSourceFingerprint(root)).not.toBe(before);
    });
});

it('stops an application whose CovAI process is gone', async () => {
    const preload = fileURLToPath(new URL('../utils/autOwnerWatch.cjs', import.meta.url));
    const owner = spawn(process.execPath, ['-e', 'setTimeout(()=>{},300)']);
    const app = spawn(process.execPath, ['--require', preload, '-e', 'setInterval(()=>{},1000)'], { env: { ...process.env, NODE_OPTIONS: '', COVAI_OWNER_PID: String(owner.pid) } });
    try {
        const code = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('the application kept running')), 15000);
            app.once('exit', value => { clearTimeout(timer); resolve(value); });
        });
        expect(code).toBe(0);
    } finally { app.kill(); }
}, 20000);

describe('rewritten draft tests', () => {
    const code = suite(scenario('cart', `await page.goto('/cart');`), scenario('shop', `await page.goto('/shop');`));

    it('accepts another way to reach the same expectation', () => {
        const result = applyRewrittenTests(code, [{ title: 'cart', code: scenario('cart', `await page.goto('/');\n    await page.getByRole('link', { name: 'Cart' }).click();`) }]);
        expect(result.applied).toEqual(['cart']);
        expect(result.code).toContain(`getByRole('link', { name: 'Cart' })`);
        expect(result.code).toContain(`page.goto('/shop')`);
    });

    it.each([
        ['a changed matcher', scenario('cart', `await page.goto('/cart');`, `await expect(page.getByRole('heading', { name: 'Cart' })).toBeHidden();`)],
        ['the whole page as target', scenario('cart', `await page.goto('/cart');`, `await expect(page.locator('body')).toBeVisible();`)],
        ['another title', scenario('renamed', `await page.goto('/cart');`)],
    ])('rejects %s and keeps the other rewrites', (_label, rewritten) => {
        const good = scenario('shop', `await page.goto('/shop/hats');`);
        const result = applyRewrittenTests(code, [{ title: 'cart', code: rewritten }, { title: 'shop', code: good }]);
        expect(result.applied).toEqual(['shop']);
        expect(result.rejected).toHaveLength(1);
        expect(result.code).toContain(`page.goto('/cart')`);
    });

    it('compares expected values, not quotes or waiting time', () => {
        expect(collectExpectations(`expect(a).not.toHaveText("x", { timeout: 9 })`)).toEqual(collectExpectations(`expect(b).not.toHaveText('x')`));
    });

    it('asks only about scenarios that failed', async () => {
        const root = folder();
        const generate = jest.fn(async () => JSON.stringify({ tests: [{ title: 'shop', code: scenario('shop', `await page.goto('/shop/hats');`) }, { title: 'cart', code: scenario('cart', `await page.goto('/hijack');`) }] }));
        const result = await repairFailedSystemDraft({
            code, generate, reportPath: report(root, [{ title: 'cart' }, { title: 'shop', error: 'TimeoutError: locator.click: Timeout 5000ms exceeded.' }]),
            context: { routes: ['/'], sourceCode: [], omittedFiles: [] },
        });
        expect(generate).toHaveBeenCalledTimes(1);
        expect(result.repairedTitles).toEqual(['shop']);
        expect(result.code).not.toContain('/hijack');
    });
});

describe('scenarios that never reached their screen', () => {
    const code = suite(...['ok', 'lost', 'wrong value', 'crash'].map(title => scenario(title, `await page.goto('/${title.replace(' ', '-')}');`)));
    const meta = { scenarios: ['ok', 'lost', 'wrong value', 'crash'].map(title => ({ title })), testPlan: { covered: 2, items: [{ id: 1, status: 'COVERED', testTitle: 'ok' }, { id: 2, status: 'COVERED', testTitle: 'lost' }] } };
    const timeout = 'TimeoutError: locator.click: Timeout 5000ms exceeded.';

    it('are listed with a reason, while possible app bugs stay in the suite', () => {
        const result = withholdUnreachedScenarios({ code, meta, reportPath: report(folder(), [
            { title: 'ok' }, { title: 'lost', error: timeout },
            { title: 'wrong value', error: 'Error: expect(received).toBe(expected)\nExpected: 200\nReceived: 500' },
            { title: 'crash', error: timeout, pageErrors: ['TypeError: x is undefined'] },
        ]) });
        expect(result.withheld.map(({ title }) => title)).toEqual(['lost']);
        expect(result.code).not.toContain(`test('lost'`);
        expect(result.code).toContain(`test('wrong value'`);
        expect(result.code).toContain(`test('crash'`);
        expect(result.meta.droppedScenarios[0].error).toContain('Timeout 5000ms exceeded');
        expect(result.meta.testPlan).toMatchObject({ covered: 1, items: [{ status: 'COVERED' }, { status: 'FAILED' }] });
        expect(result.meta.verificationStatus).toBeUndefined();
    });

    it('stay when nothing passed, because the app itself may be down', () => {
        const result = withholdUnreachedScenarios({ code, meta, reportPath: report(folder(), [{ title: 'ok', error: timeout }, { title: 'lost', error: timeout }]) });
        expect(result.withheld).toEqual([]);
        expect(result.code).toBe(code);
    });
});

it('reads the page tree of a failed assertion as well as of a failed action', () => {
    expect(readPageSnapshot('# Error details\n```\nx\n```\n```yaml\n- main: Cart\n```\n# Test source\n```ts\n```')).toContain('- main: Cart');
    expect(readPageSnapshot('# Page snapshot\n```yaml\n- main: Shop\n```\n# Test source')).toContain('- main: Shop');
    expect(readPageSnapshot('# Test source')).toBeUndefined();
});

it('shows the application failure instead of npm warnings', () => {
    expect(startupOutput('npm warn old lockfile\nnpm notice new version', 'Error: port in use')).toBe('Error: port in use');
    expect(startupOutput('npm warn x\nError: boom', 'ready')).toBe('Error: boom');
});

it('does not reinstall packages when only the dev proxy changes', () => {
    const pkg = { name: 'a', dependencies: { react: '19.0.0' } };
    const root = folder({ 'package.json': JSON.stringify(pkg) });
    const before = runtimeDependencyFingerprint(root);
    write(root, { 'package.json': JSON.stringify({ ...pkg, proxy: 'http://127.0.0.1:9' }) });
    expect(runtimeDependencyFingerprint(root)).toBe(before);
    write(root, { 'package.json': JSON.stringify({ ...pkg, dependencies: { react: '18.0.0' } }) });
    expect(runtimeDependencyFingerprint(root)).not.toBe(before);
});

describe('live database check', () => {
    const previous = process.env.COVAI_USE_DOCKER_DB;
    afterEach(() => {
        if (previous === undefined) delete process.env.COVAI_USE_DOCKER_DB;
        else process.env.COVAI_USE_DOCKER_DB = previous;
    });
    it('needs an engine that answers and images that are already present', async () => {
        delete process.env.COVAI_USE_DOCKER_DB;
        const missing = jest.fn(async () => { throw new Error('No such image'); });
        expect(await isLiveDatabaseReady({ engine: 'mysql', docker: missing, now: () => 0 })).toBe(false);
        expect(await isLiveDatabaseReady({ engine: 'mysql', docker: missing, now: () => 1000 })).toBe(false);
        expect(missing).toHaveBeenCalledTimes(1);
        expect(await isLiveDatabaseReady({ engine: 'mysql', docker: async () => ({ stdout: 'id' }), now: () => 120000 })).toBe(true);
        process.env.COVAI_USE_DOCKER_DB = 'false';
        expect(await isLiveDatabaseReady({ engine: 'mysql', docker: async () => ({ stdout: 'id' }), now: () => 130000 })).toBe(false);
    });
});

it('runs the Full Stack specs next to one that mocks the API', async () => {
    const real = suite(scenario('real', `await page.goto('/');`));
    const mocked = suite(scenario('mocked', `await page.route('**/api/**', route => route.fulfill({ body: '[]' }));\n    await page.goto('/');`));
    const root = folder({ 'tests/e2e/real.spec.mjs': real, 'tests/e2e/mocked.spec.mjs': mocked });
    const { execution, skippedFiles } = await prepareFullSystemExecution({ rootDir: root, execution: { runner: 'playwright', rootDir: root, testDirectory: 'tests/system' } });
    expect(execution.selectedFiles.map(file => path.basename(file))).toEqual(['real.spec.mjs']);
    expect(skippedFiles.map(({ file }) => file)).toEqual(['tests/e2e/mocked.spec.mjs']);
});
