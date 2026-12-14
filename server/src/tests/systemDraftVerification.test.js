import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, test, expect, jest } from '@jest/globals';
import {
    applySystemTestRepair,
    collectPlaywrightOutcomes,
    extractSystemTestCode,
    removePlaywrightTests,
    verifyAndRepairSystemDraft,
} from '../services/verifiedSystemGeneration.service.js';

const titleA = 'A shows tasks';
const titleB = 'B opens the delete dialog';
const code = `import {test,expect} from '@playwright/test';
test('${titleA}',async({page})=>{
    await test.step('Action: NAVIGATION - open homepage',async()=>{await page.goto('/');});
    await test.step('Assert: task heading is visible',async()=>{await expect(page.getByRole('heading')).toBeVisible();});
    await test.step('Evidence: verified outcome',async()=>{await test.info().attach('evidence',{body:await page.screenshot(),contentType:'image/png'});});
});
test('${titleB}',async({page})=>{
    await test.step('Action: NAVIGATION - open homepage',async()=>{await page.goto('/');});
    await test.step('Action: CLICK - open delete dialog',async()=>{await page.getByText('Delete draft').click();});
    await test.step('Assert: delete dialog is visible',async()=>{await expect(page.getByRole('dialog')).toBeVisible();});
    await test.step('Evidence: verified outcome',async()=>{await test.info().attach('evidence',{body:await page.screenshot(),contentType:'image/png'});});
});
`;
const oldLocator = "getByText('Delete draft')";
const newLocator = "getByRole('button', { name: 'Delete draft' })";
const finalLocator = "getByRole('button', { name: 'Delete draft', exact: true })";
const patch = (old, replacement) => JSON.stringify({ replacements: [{ old, new: replacement }] });
const timeout = 'Timed out waiting for the delete button';
const directories = [];

describe('Playwright test repairs', () => {
    const old = "await page.getByText('Cart').click();";
    const replacement = "await page.getByText('Cart').click({ force: true });";
    const tolerantMatch = 'await  page.getByText("Cart").click();';
    const repair = (all) => JSON.stringify({ replacements: [{ old, new: replacement, all }] });

    test('replaces three exact occurrences before considering tolerant matches', () => {
        const candidate = [old, old, tolerantMatch, old].join('\n');
        const expected = [replacement, replacement, tolerantMatch, replacement].join('\n');
        expect(applySystemTestRepair(repair(true), candidate)).toBe(expected);
    });

    test('replaces all whitespace and quote variants when no exact match exists', () => {
        const candidate = Array(3).fill(tolerantMatch).join('\n');
        expect(applySystemTestRepair(repair(true), candidate)).toBe(Array(3).fill(replacement).join('\n'));
    });

    test.each([0, 11])('rejects all:true with %i matches', (count) => {
        const candidate = Array(count).fill(old).join('\n');
        expect(() => applySystemTestRepair(repair(true), candidate))
            .toThrow('Repair with all:true must match between 1 and 10 fragments.');
    });

    test('rejects duplicate fragments without all', () => {
        expect(() => applySystemTestRepair(repair(), [old, old].join('\n')))
            .toThrow('Repair must match exactly one candidate fragment.');
    });

    test('narrows an identical expect(...).toMatcher(...) envelope when only the locator changes, while still rejecting matcher/value changes', () => {
        const src = "await expect(page.getByRole('textbox', { name: 'Customer Email' })).toHaveValue('tester@example.com');";
        const locatorOnlyPatch = JSON.stringify({
            replacements: [{
                old: src,
                new: "await expect(page.getByTestId('payment-email-input')).toHaveValue('tester@example.com');",
            }],
        });
        expect(applySystemTestRepair(locatorOnlyPatch, src))
            .toBe("await expect(page.getByTestId('payment-email-input')).toHaveValue('tester@example.com');");

        const valueChangedPatch = JSON.stringify({
            replacements: [{
                old: src,
                new: "await expect(page.getByTestId('payment-email-input')).toHaveValue('changed@example.com');",
            }],
        });
        expect(() => applySystemTestRepair(valueChangedPatch, src))
            .toThrow('Repair cannot replace imports, scenarios or assertions.');

        const matcherChangedPatch = JSON.stringify({
            replacements: [{
                old: "await expect(page.getByText('0')).toBeVisible();",
                new: "await expect(page.getByText('0')).toHaveCount(8);",
            }],
        });
        expect(() => applySystemTestRepair(matcherChangedPatch, "await expect(page.getByText('0')).toBeVisible();"))
            .toThrow('Repair cannot replace imports, scenarios or assertions.');
    });
});

afterEach(() => {
    for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

const makeRun = () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'covai-draft-verification-'));
    directories.push(rootDir);
    const generate = jest.fn();
    const run = jest.fn();
    const report = (failed = [], blocked = []) => ({ execution }) => {
        const testStart = index => Date.UTC(2026, 0, 1, 0, 0, index * 10);
        const specs = [titleA, titleB].map((title, index) => ({
            title,
            tests: [{ results: [failed.includes(title)
                ? { status: 'timedOut', startTime: new Date(testStart(index)).toISOString(), duration: 100,
                    errors: [{ message: blocked.includes(title) ? 'Backend connection reset' : timeout }] }
                : { status: 'passed' }] }],
        }));
        const reportPath = path.join(path.dirname(execution.testFile), 'results.json');
        fs.writeFileSync(reportPath, JSON.stringify({ suites: [{ specs }] }));
        const egressLogPath = path.join(path.dirname(execution.testFile), 'egress.jsonl');
        fs.writeFileSync(egressLogPath, [titleA, titleB].flatMap((title, index) => blocked.includes(title) ? [
            { id: title, t: testStart(index), event: 'start', host: 'api.stripe.com', method: 'POST' },
            { id: title, t: testStart(index) + 10, event: 'end', status: 401 },
        ] : []).map(event => JSON.stringify(event)).join('\n'));
        return { success: !failed.length, reportPath, egressLogPath };
    };
    const verify = (dependencies = {}, options = {}) => verifyAndRepairSystemDraft({
        rootDir, code, generate, deadlineAt: Date.now() + 420000, dependencies: { run, ...dependencies }, ...options,
    });
    return { rootDir, generate, run, report, verify };
};

describe('Playwright draft verification', () => {
    test('preserves the exact arbitrary Tailwind class in a valid CSS selector', () => {
        expect(extractSystemTestCode("page.locator('div.text-[11px].text-slate-400')"))
            .toBe("page.locator('div[class~=\"text-[11px]\"].text-slate-400')");
    });
    test('isolates a rejected repair and keeps the other fix for the next run', async () => {
        const { generate, run, report, verify } = makeRun();
        run.mockImplementationOnce(report([titleA, titleB])).mockImplementationOnce(report([titleA])).mockImplementationOnce(report());
        generate.mockResolvedValueOnce(patch('unknown', 'bad')).mockResolvedValueOnce(patch('unknown', 'bad'))
            .mockResolvedValueOnce(patch(oldLocator, newLocator))
            .mockResolvedValueOnce(patch("getByRole('heading')", "getByRole('heading', { name: 'Tasks' })"));
        const result = await verify();
        expect(result.verificationStatus).toBe('VERIFIED');
        expect(result.code).toContain(newLocator);
        expect(result.code).toContain("name: 'Tasks'");
        expect(generate.mock.calls[0][0]).not.toContain(titleB);
        expect(generate.mock.calls[2][0]).not.toContain(titleA);
    });

    test('reruns skipped scenarios without inventing a locator repair', async () => {
        const { generate, run, report, verify } = makeRun();
        run.mockImplementationOnce(args => {
            const result = report([titleB])(args);
            const data = JSON.parse(fs.readFileSync(result.reportPath, 'utf8'));
            data.suites[0].specs[1].tests[0].results = [{status:'skipped'}];
            fs.writeFileSync(result.reportPath, JSON.stringify(data));
            return result;
        }).mockImplementationOnce(report());
        await expect(verify()).resolves.toMatchObject({verificationStatus:'VERIFIED', runs:2});
        expect(generate).not.toHaveBeenCalled();
    });

    test('verifies the first run and cleans up the candidate', async () => {
        const { rootDir, generate, run, report, verify } = makeRun();
        run.mockImplementation(({ execution, jobId, executionMode }) => {
            expect(jobId).toBeNull();
            expect(executionMode).toBe('full');
            expect(execution).toMatchObject({ runner: 'playwright', rootDir, testDirectory: 'tests/system' });
            expect(execution.testFile).toMatch(/\.spec\.mjs$/);
            expect(fs.readFileSync(execution.testFile, 'utf8')).toBe(code);
            return report()({ execution });
        });

        await expect(verify()).resolves.toEqual({ code, verificationStatus: 'VERIFIED', droppedScenarios: [], runs: 1 });
        expect(generate).not.toHaveBeenCalled();
        expect(fs.readdirSync(rootDir)).toEqual([]);
    });

    test('verifies a repaired selector on the second run', async () => {
        const { generate, run, report, verify } = makeRun();
        run.mockImplementationOnce(report([titleB])).mockImplementationOnce(report());
        generate.mockResolvedValueOnce(patch(oldLocator, newLocator));

        const result = await verify();
        expect(result).toMatchObject({ verificationStatus: 'VERIFIED', droppedScenarios: [], runs: 2 });
        expect(result.code).toContain(newLocator);
        expect(generate).toHaveBeenCalledTimes(1);
        expect(generate.mock.calls[0][0]).toContain(timeout);
    });

    test('reuses the provided stack across repair attempts and leaves cleanup to its owner', async () => {
        const { generate, run, report, verify } = makeRun();
        const startStack = jest.fn();
        const stack = { frontendPort: 3001, cleanup: jest.fn() };
        run.mockImplementationOnce(report([titleB])).mockImplementationOnce(report());
        generate.mockResolvedValueOnce(patch(oldLocator, newLocator));

        await expect(verify({ startStack }, { stack })).resolves.toMatchObject({
            verificationStatus: 'VERIFIED', runs: 2,
        });
        for (const [input] of run.mock.calls) expect(input.stack).toBe(stack);
        expect(startStack).not.toHaveBeenCalled();
        expect(stack.cleanup).not.toHaveBeenCalled();
    });

    test('returns NOT_VERIFIED after a stack startup error without running tests or calling AI', async () => {
        const { generate, run, verify } = makeRun();
        const startStack = jest.fn();
        await expect(verify({ startStack }, { stackError: new Error('Startup failed') })).resolves.toEqual({
            code, verificationStatus: 'NOT_VERIFIED', verificationError: 'Startup failed', droppedScenarios: [], runs: 0,
        });
        expect(startStack).not.toHaveBeenCalled();
        expect(run).not.toHaveBeenCalled();
        expect(generate).not.toHaveBeenCalled();
    });

    test('retries a rejected repair before running verification again', async () => {
        const { generate, run, report, verify } = makeRun();
        const assertion = "expect(page.getByRole('dialog'))";
        run.mockImplementationOnce(report([titleB])).mockImplementationOnce(report());
        generate.mockResolvedValueOnce(patch(assertion, "expect(page.getByRole('alertdialog'))"))
            .mockResolvedValueOnce(patch(oldLocator, newLocator));

        const result = await verify();
        expect(result).toMatchObject({ verificationStatus: 'VERIFIED', runs: 2 });
        expect(result.code).toContain(newLocator);
        expect(generate).toHaveBeenCalledTimes(2);
        expect(generate.mock.calls[1][0]).toContain('PREVIOUS REPAIR WAS REJECTED: Repair cannot replace imports, scenarios or assertions.');
        expect(run).toHaveBeenCalledTimes(2);
    });

    test('keeps an externally blocked scenario without calling repair', async () => {
        const { generate, run, report, verify } = makeRun();
        run.mockImplementationOnce(report([titleB], [titleB]));

        expect(await verify()).toEqual({
            code, verificationStatus: 'NEEDS_EXTERNAL_CONFIG', droppedScenarios: [], runs: 1,
            externalRequirements: [{ id: 'stripe', label: 'Stripe', variables: ['STRIPE_SECRET_KEY'], scenarios: [titleB] }],
        });
        expect(generate).not.toHaveBeenCalled();
    });

    test('reuses one stack for both fast-fail attempts and cleans it up after the retry', async () => {
        const { generate, run, report, verify } = makeRun();
        const stack = { cleanup: jest.fn(), egressLogPath: undefined, frontendPort: 1, backendUrl: 'x' };
        const startStack = jest.fn().mockResolvedValue(stack);
        run.mockImplementationOnce(report([titleB])).mockImplementationOnce(args => {
            expect(stack.cleanup).not.toHaveBeenCalled();
            return report()(args);
        });
        generate.mockResolvedValueOnce(patch(oldLocator, newLocator));

        await expect(verify({ startStack })).resolves.toMatchObject({ verificationStatus: 'VERIFIED', runs: 2 });
        expect(startStack).toHaveBeenCalledTimes(1);
        expect(run).toHaveBeenCalledTimes(2);
        for (const [args] of run.mock.calls) {
            expect(args.stack).toBe(stack);
            expect(args.execution.fastFail).toBe(true);
        }
        expect(stack.cleanup).toHaveBeenCalledTimes(1);
    });

    test('keeps the selector repair alongside an externally blocked scenario', async () => {
        const { generate, run, report, verify } = makeRun();
        run.mockImplementationOnce(report([titleA, titleB], [titleA])).mockImplementationOnce(report([titleA], [titleA]));
        generate.mockResolvedValueOnce(patch(oldLocator, newLocator));

        const result = await verify();
        expect(result).toMatchObject({
            verificationStatus: 'NEEDS_EXTERNAL_CONFIG', droppedScenarios: [], runs: 2,
            externalRequirements: [{ id: 'stripe', label: 'Stripe', variables: ['STRIPE_SECRET_KEY'], scenarios: [titleA] }],
        });
        expect(result.code).toContain(newLocator);
        expect(result.code).toContain(titleA);
        expect(generate).toHaveBeenCalledTimes(1);
        expect(generate.mock.calls[0][0]).not.toContain('Backend connection reset');
    });

    test('drops a scenario that still fails after two repairs', async () => {
        const { generate, run, report, verify } = makeRun();
        run.mockImplementation(report([titleB]));
        generate.mockResolvedValueOnce(patch(oldLocator, newLocator))
            .mockResolvedValueOnce(patch(newLocator, finalLocator));

        const result = await verify();
        expect(result).toMatchObject({
            verificationStatus: 'PARTIAL',
            droppedScenarios: [{ title: titleB, error: timeout }],
            runs: 3,
        });
        expect(result.code).toContain(titleA);
        expect(result.code).not.toContain(titleB);
        expect(generate).toHaveBeenCalledTimes(2);
    });

    test('fails verification when every scenario fails', async () => {
        const { generate, run, report, verify } = makeRun();
        run.mockImplementation(report([titleA, titleB]));
        generate.mockResolvedValueOnce(patch("getByRole('heading')", "getByRole('heading', {name:'Tasks'})"))
            .mockResolvedValueOnce(patch(oldLocator, newLocator))
            .mockResolvedValueOnce(patch("{name:'Tasks'}", "{name:'Tasks',exact:true}"))
            .mockResolvedValueOnce(patch(newLocator, finalLocator));

        await expect(verify()).resolves.toEqual({
            code,
            verificationStatus: 'FAILED',
            droppedScenarios: [{ title: titleA, error: timeout }, { title: titleB, error: timeout }],
            runs: 3,
        });
    });

    test('keeps the original code when the runner throws', async () => {
        const { rootDir, generate, run, verify } = makeRun();
        run.mockRejectedValue(new Error('Docker unavailable'));

        await expect(verify()).resolves.toEqual({
            code,
            verificationStatus: 'NOT_VERIFIED',
            verificationError: 'Docker unavailable',
            droppedScenarios: [],
            runs: 1,
        });
        expect(generate).not.toHaveBeenCalled();
        expect(fs.readdirSync(rootDir)).toEqual([]);
    });

    test('removes nested string and template title declarations by AST', () => {
        const source = "test.describe('Tasks', () => {\r\n"
            + "test('remove string', () => {});\r\n"
            + "test.only(`remove template`, () => {});\r\n"
            + "test('keep', () => { console.log('remove string'); });\r\n"
            + "});\r\n";
        expect(removePlaywrightTests(source, ['remove string', 'remove template'])).toBe(
            "test.describe('Tasks', () => {\r\ntest('keep', () => { console.log('remove string'); });\r\n});\r\n",
        );
    });

    test('collects final outcomes from nested suites and cleans error text', () => {
        const report = { suites: [{ suites: [{ specs: [
            { title: titleA, tests: [{ results: [{ status: 'failed' }, { status: 'passed' }] }] },
            { title: titleB, tests: [{ results: [{
                status: 'timedOut', errors: [{ message: `\u001b[31m${'x'.repeat(1600)}\u001b[0m` }, { message: 'ignored' }],
            }] }] },
        ] }] }] };
        expect(collectPlaywrightOutcomes(report)).toEqual([
            { title: titleA, status: 'passed', error: '' },
            { title: titleB, status: 'timedOut', error: 'x'.repeat(1500) },
        ]);
    });

    test('strips orphaned empty test.describe blocks after pruning a failing scenario', async () => {
        const { generate, run, report, verify } = makeRun();
        const wrappedCode = `import {test,expect} from '@playwright/test';
test.describe('Home suite', () => {
test('${titleA}',async({page})=>{
    await test.step('Action: NAVIGATION - open homepage',async()=>{await page.goto('/');});
    await test.step('Assert: task heading is visible',async()=>{await expect(page.getByRole('heading')).toBeVisible();});
    await test.step('Evidence: verified outcome',async()=>{await test.info().attach('evidence',{body:await page.screenshot(),contentType:'image/png'});});
});
});
test.describe('Dialog suite', () => {
test('${titleB}',async({page})=>{
    await test.step('Action: NAVIGATION - open homepage',async()=>{await page.goto('/');});
    await test.step('Action: CLICK - open delete dialog',async()=>{await page.getByText('Delete draft').click();});
    await test.step('Assert: delete dialog is visible',async()=>{await expect(page.getByRole('dialog')).toBeVisible();});
    await test.step('Evidence: verified outcome',async()=>{await test.info().attach('evidence',{body:await page.screenshot(),contentType:'image/png'});});
});
});
`;
        run.mockImplementation(report([titleB]));
        generate.mockResolvedValueOnce(patch(oldLocator, newLocator))
            .mockResolvedValueOnce(patch(newLocator, finalLocator));

        const result = await verify({}, { code: wrappedCode });
        expect(result.verificationStatus).toBe('PARTIAL');
        expect(result.code).toContain("test.describe('Home suite'");
        expect(result.code).not.toContain("test.describe('Dialog suite'");
    });

    test('repairs multiple failing scenarios concurrently when repairConcurrency > 1', async () => {
        const { generate, run, report, verify } = makeRun();
        run.mockImplementationOnce(report([titleA, titleB])).mockImplementationOnce(report());
        generate.mockImplementation(async (prompt) => {
            if (prompt.includes(titleA)) {
                return patch("getByRole('heading')", "getByRole('heading', { name: 'Tasks' })");
            }
            return patch(oldLocator, newLocator);
        });
        const result = await verify({}, { repairConcurrency: 4 });
        expect(result.verificationStatus).toBe('VERIFIED');
        expect(result.runs).toBe(2);
        expect(result.code).toContain("name: 'Tasks'");
        expect(result.code).toContain(newLocator);
    });

    test('preserves a scenario disabled by an unconfigured external service key without calling repair', async () => {
        const { generate, run, verify } = makeRun();
        run.mockImplementationOnce(({ execution }) => {
            const reportPath = path.join(path.dirname(execution.testFile), 'results.json');
            fs.writeFileSync(reportPath, JSON.stringify({
                suites: [{
                    specs: [
                        { title: titleA, tests: [{ results: [{ status: 'passed' }] }] },
                        {
                            title: titleB,
                            tests: [{
                                results: [{
                                    status: 'timedOut',
                                    startTime: new Date().toISOString(),
                                    duration: 5000,
                                    errors: [{ message: "TimeoutError: locator.click: Timeout 5000ms exceeded.\n  - waiting for getByTestId('stripe-checkout-btn')\n  - element is not enabled" }],
                                }],
                            }],
                        },
                    ],
                }],
            }));
            const egressLogPath = path.join(path.dirname(execution.testFile), 'egress.jsonl');
            fs.writeFileSync(egressLogPath, '');
            return { success: false, reportPath, egressLogPath };
        });

        const externalServices = [{
            id: 'stripe',
            label: 'Stripe',
            category: 'payments',
            status: 'NEEDS_CONFIG',
            variables: [{ name: 'STRIPE_SECRET_KEY', status: 'MAY_BE_NEEDED', envFile: 'server/.env.test' }],
        }];
        const result = await verify({}, { externalServices });
        expect(result).toEqual({
            code,
            verificationStatus: 'NEEDS_EXTERNAL_CONFIG',
            droppedScenarios: [],
            runs: 1,
            externalRequirements: [{ id: 'stripe', label: 'Stripe', variables: ['STRIPE_SECRET_KEY'], scenarios: [titleB] }],
        });
        expect(generate).not.toHaveBeenCalled();
    });

    it('normalizes prerequisite Action steps into Setup steps so multi-step seeded UI tests pass quality validation', async () => {
        const { extractSystemTestCode, validateSystemTestIntent } = await import('../services/verifiedSystemGeneration.service.js');
        const raw = JSON.stringify({
            content: `import { test, expect } from '@playwright/test';
test.describe('Dashboard', () => {
  // covers: ui:ArticleList.handleExpandClick#HAPPY
  test('ArticleList expands row to reveal summary', async ({ page, request }) => {
    await test.step('Action: CREATE - seed article event via API', async () => {
      await request.post('/api/events', { data: { session_id: 's-1', event_type: 'PAGE_ENTER', url: 'https://example.com/a', title: 'News A', timestamp: '2026-05-01T10:00:00Z' } });
      await page.goto('/');
    });
    await test.step('Action: TOGGLE - click article row', async () => {
      await page.getByText('News A', { exact: true }).click();
    });
    await test.step('Assert: summary section is visible', async () => {
      await expect(page.getByText('Tóm tắt nội dung', { exact: true })).toBeVisible();
    });
    await test.step('Evidence: verified outcome', async () => {
      await test.info().attach('evidence', { body: await page.screenshot(), contentType: 'image/png' });
    });
  });
});`,
        });
        const normalized = extractSystemTestCode(raw);
        expect(normalized).toContain("'Setup: seed article event via API'");
        expect(normalized).toContain("'Action: TOGGLE - click article row'");
        expect(() => validateSystemTestIntent(normalized, { quality: true })).not.toThrow();
    });
});
