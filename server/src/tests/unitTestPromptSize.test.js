import { afterEach, beforeEach, expect, test } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compactMockTemplate, describeLocalDependencies } from '../utils/localDependencyExcerpts.js';
import { buildStandardUnitTestPrompt } from '../services/unitTestGenerator.service.js';
import { assembleUnitTestContext } from '../services/unitTestContextEngineering.service.js';

let root;
beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'covai-prompt-'));
    fs.mkdirSync(path.join(root, 'src/services'), { recursive: true });
    for (const name of ['a', 'b', 'c', 'd', 'e']) fs.writeFileSync(path.join(root, `src/services/${name}.service.js`), `module.exports = { run${name}: async () => '${name}' };\n`);
    fs.writeFileSync(path.join(root, 'src/db.js'), "const { PrismaClient } = require('@prisma/client');\nmodule.exports = { getClient: () => new PrismaClient() };\n");
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test('a small file with many dependencies gets a small request with their real code', () => {
    const sourceCode = `const { getClient } = require('./db');\n${['a', 'b', 'c', 'd', 'e'].map(name => `const { run${name} } = require('./services/${name}.service');`).join('\n')}
async function tick(value) {
    if (!value) return null;
    await getClient().job.findMany();
    return runa();
}
module.exports = { tick };\n`;
    const args = { sourceCode, framework: 'jest', sourceFile: 'src/worker.js', targetTestFile: 'tests/worker.test.js', rootDir: root, existingTestCode: '' };
    const prompt = buildStandardUnitTestPrompt({
        framework: 'jest', cleanSource: 'src/worker.js', cleanImportPath: '../src/worker.js', sourceCode, rootDir: root,
        testFileInfo: { relativePath: 'tests/worker.test.js', found: false, content: '' },
        coverageDetails: { uncoveredLines: [1, 2, 3] }, unitTestContext: assembleUnitTestContext(args),
    });
    expect(prompt.length).toBeLessThan(60000);
    expect(prompt).toContain('"pathFromTestFile":"../src/services/a.service.js"');
    expect(prompt).toContain("runa: async () => 'a'");
    expect(prompt).not.toContain('Universal RAM Mocks');
    expect(prompt).toContain("jest.mock('@prisma/client'");
    expect(prompt).toContain('if (!value) return null;');
});

test('only the first of several identical stand-ins stays in the template', () => {
    const block = name => `jest.mock('${name}', () => {\n  return { a: 1 };\n}, { virtual: true });`;
    const result = compactMockTemplate(`// 2. Prisma\n${block('../db')}\n${block('../../db')}\n// 7.8 Mock Stripe\n${block('stripe').replace('a: 1', 'b: 2')}\n// 8. Universal RAM Mocks for Local\n${block('./x')}\n// 9. Timers\nafterEach(() => {});`);
    expect(result.match(/jest\.mock\('[^']+'/g)).toEqual(["jest.mock('../db'", "jest.mock('stripe'"]);
    expect(result).toContain('// 9. Timers');
});

test('a dependency outside the project is not read', () => {
    expect(describeLocalDependencies(root, 'src/x.js', 'tests/x.test.js', "require('./missing');require('express');")).toEqual([]);
});
