import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from '@babel/parser';
import { afterEach, describe, expect, it } from '@jest/globals';
import { isPureLocalDependency } from '../utils/localDependencyKind.js';
import { isUnitLayerPath } from '../utils/unitTestLayer.js';
import { collectProjectRecordSets, matchProjectRecords, readMongooseModels } from '../utils/mongooseSeedData.js';
import { PRISMA_MODULE_STUB_SOURCE } from '../utils/prismaModuleStub.js';
import { buildAuthContext } from '../services/integrationAuthContext.service.js';
import { completeGeneratedTestMocks } from '../services/generatedTestMockCompletion.service.js';
import { convertJestMocksAndStaticImportsToEsm } from '../services/esmTestRepair.service.js';
import { cleanAndDeduplicateTestContent, sanitizeAllProjectTestFiles } from '../services/testSanitizer.service.js';
import { applyCodeToTestFile } from '../services/applyTestSuggestion.service.js';

const roots = [];
const project = (files) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'covai-generated-'));
    roots.push(root);
    for (const [file, content] of Object.entries(files)) {
        const target = path.join(root, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
    }
    return root;
};
afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('local dependencies of the file under test', () => {
    const root = () => project({
        'src/service.js': '',
        'src/errors.js': `class AppError extends Error {}\nmodule.exports = { AppError };`,
        'src/format.js': `import { format } from 'date-fns';\nimport { AppError } from './errors.js';\nexport const day = value => format(value, 'P');`,
        'src/api.js': `export const load = () => fetch('/x');`,
        'src/wrapper.js': `import { load } from './api.js';\nexport const all = () => load();`,
        'src/db.js': `import { PrismaClient } from '@prisma/client';\nexport default new PrismaClient();`,
        'src/a.js': `import './b.js';`,
        'src/b.js': `import './a.js';`,
    });
    it.each([
        ['./errors', true], ['./format.js', true], ['./a', true],
        ['./api', false], ['./wrapper', false], ['./db', false], ['./missing', false], ['lodash', false],
    ])('%s runs for real: %s', (specifier, expected) => {
        expect(isPureLocalDependency(path.join(root(), 'src/service.js'), specifier)).toBe(expected);
    });
});

it('keeps a unit test in the unit layer when its folder is named like another layer', () => {
    expect(isUnitLayerPath('backend/tests/unit/integrations/mail.test.js')).toBe(true);
    expect(isUnitLayerPath('src\\users.unit.test.ts')).toBe(true);
    expect(isUnitLayerPath('tests/integration/mail.test.js')).toBe(false);
    expect(isUnitLayerPath('src/community/mail.test.js')).toBe(false);
});

describe('project records as Mongoose seed data', () => {
    const models = readMongooseModels(`
        const productSchema = new mongoose.Schema({ name: { type: String, required: true }, price: { type: Number, required: true }, brand: String });
        module.exports = mongoose.model('Product', productSchema);`);
    const nextId = () => 'generated';

    it('uses records that fill every required field and keeps their own ids', () => {
        const root = project({ 'data/products.json': JSON.stringify([{ _id: { $oid: 'abc' }, name: 'Lamp', price: 5 }, { name: 'Desk', price: 9 }]) });
        expect(matchProjectRecords('Product', models.Product, collectProjectRecordSets(root), nextId)).toEqual([
            { _id: 'abc', name: 'Lamp', price: 5 }, { _id: 'generated', name: 'Desk', price: 9 },
        ]);
    });
    it('rejects records that miss a required field', () => {
        const root = project({ 'data/products.json': JSON.stringify([{ name: 'Lamp' }]) });
        expect(matchProjectRecords('Product', models.Product, collectProjectRecordSets(root), nextId)).toBeNull();
    });
    it('never reads credential files', () => {
        const root = project({ 'config/credentials.json': JSON.stringify([{ name: 'x', price: 1 }]) });
        expect(collectProjectRecordSets(root)).toEqual([]);
    });
});

it('keeps the helpers of a project Prisma module and replaces only its clients', () => {
    const client = { $connect() {}, fake: true };
    const load = (actual) => new Function('jest', 'client', `${PRISMA_MODULE_STUB_SOURCE}; return covaiPrismaModule('./prisma', client);`)(
        { requireActual: typeof actual === 'function' ? actual : () => actual }, client);
    const getPrismaClient = () => 'helper';
    expect(load({ prisma: { $connect() {} }, getPrismaClient })).toMatchObject({ prisma: client, getPrismaClient });
    expect(load({ $connect() {} })).toBe(client);
    expect(load(() => { throw new Error('no database'); })).toMatchObject({ prisma: client, default: client });
});

describe('authentication context for integration tests', () => {
    const guard = { path: 'src/middleware/auth.js', content: `
        const { verifyToken } = require('../lib/jwt');
        module.exports = function requireAuth(req, res, next) {
            const token = req.cookies.session;
            if (!token) return res.status(401).json({});
            req.user = verifyToken(token); next();
        };` };
    const jwt = { path: 'src/lib/jwt.js', content: `
        function verifyToken(token) { return jwt.verify(token, 'a'); }
        function signToken({ userId }) { return jwt.sign({ sub: userId }, 'a'); }` };
    it('shows the guard, what it calls and how a valid token is issued', () => {
        const context = buildAuthContext([guard, jwt]);
        expect(context).toContain('req.cookies.session');
        expect(context).toContain('function verifyToken(token)');
        expect(context).toContain('jwt.sign({ sub: userId }');
    });
    it('is left out when the project has no guard', () => {
        expect(buildAuthContext([jwt, { path: 'src/app.js', content: 'app.get("/", h)' }])).toBe('');
    });
});

describe('mocks a generated suite forgot', () => {
    const options = { testFile: 'tests/unit/order.test.js', sourceFile: 'src/order.js' };
    it('mocks a controlled local function and keeps the other exports real', () => {
        const rootDir = project({ 'src/order.js': `const { z } = require('zod');\nconst mail = require('./mail');` });
        const code = `const { send } = require('../../src/mail');\ntest('x', () => { send.mockReturnValue(1); z.string(); expect(send()).toBe(1); });\n`;
        const result = completeGeneratedTestMocks(code, { ...options, rootDir });
        expect(result).toContain(`jest.mock('../../src/mail'`);
        expect(result).toContain('...actual, send: jest.fn(actual.send)');
        expect(result).toContain(`const { z } = require('zod');`);
        expect(result).toContain('expect(send()).toBe(1)');
    });
    it('changes nothing in a complete suite, in Vitest or in broken code', () => {
        const rootDir = project({ 'src/order.js': '' });
        const complete = `jest.mock('../../src/mail', () => ({ send: jest.fn() }));\nconst { send } = require('../../src/mail');\ntest('x', () => { send.mockReturnValue(1); });\n`;
        expect(completeGeneratedTestMocks(complete, { ...options, rootDir })).toBe(complete);
        const incomplete = complete.replace(/^jest\.mock.*\n/, '');
        expect(completeGeneratedTestMocks(incomplete, { ...options, rootDir, framework: 'vitest' })).toBe(incomplete);
        expect(completeGeneratedTestMocks('test(', { ...options, rootDir })).toBe('test(');
    });
});

it.each([
    "describe('p', () => { test('a', () => expect(f).toBeDefined()); });\n",
    "describe('loop', () => { test('a', () => { for (let i = 0; i < 2; ) { i++; } expect(1).toBe(1); }); });\n",
])('leaves valid one-line code intact: %s', (code) => {
    expect(cleanAndDeduplicateTestContent(code, '', 'tests/p.test.js')).toBe(code);
});

it('removes the whole CommonJS Prisma mock when a suite becomes ESM', () => {
    const suite = "import { PrismaClient } from '@prisma/client';\ndescribe('prisma', () => { it('runs', () => expect(PrismaClient).toBeDefined()); });\n";
    const commonJs = cleanAndDeduplicateTestContent(suite, '', 'tests/prisma.test.js');
    expect(commonJs).toContain('_sanitizerRelPrismaPaths');
    const esm = convertJestMocksAndStaticImportsToEsm(commonJs, { testFilePath: 'tests/prisma.test.js' });
    expect(esm).not.toContain('_sanitizerRelPrismaPaths');
    expect(esm).not.toContain('requireActual');
    expect(esm).toContain("it('runs'");
    expect(() => parse(esm, { sourceType: 'module' })).not.toThrow();
});

it("does not rewrite the user's working tests when only broken files are repaired", () => {
    const working = `const sum = require('../src/sum');\n\n\ntest( 'adds',()=>{ expect( sum(1,2) ).toBe(3) } )\n`;
    const broken = `const sum = require('../src/sum');\ndescribe('AI Suggested Unit Tests', () => {\n    N/A - This is a new test file.\n});\ndescribe('sum', () => { test('adds', () => expect(sum(1, 2)).toBe(3)); });\n`;
    const root = project({ 'src/sum.js': 'module.exports = (a, b) => a + b;', 'tests/working.test.js': working, 'tests/broken.test.js': broken });
    sanitizeAllProjectTestFiles(root, null, { onlyBroken: true });
    expect(fs.readFileSync(path.join(root, 'tests/working.test.js'), 'utf8')).toBe(working);
    const repaired = fs.readFileSync(path.join(root, 'tests/broken.test.js'), 'utf8');
    expect(repaired).not.toContain('This is a new test file');
    expect(repaired).toContain('toBe(3)');
});

describe('drafts that must not be written', () => {
    // Apply leaves out a draft by these codes so that it does not block the rest of the batch.
    it.each([
        ['a placeholder assertion', "test('works', () => { expect(true).toBe(true); });\n", 'INVALID_PLACEHOLDER_ASSERTION'],
    ])('rejects %s with a code that Apply can recognise', (_name, content, code) => {
        const root = project({ 'src/sum.js': 'export const sum = (a, b) => a + b;\n' });
        const suggestion = { sourceFile: 'src/sum.js', testFile: 'tests/sum.test.js', framework: 'jest', generatedCode: content, fullUpdatedContent: content };
        let caught;
        try { applyCodeToTestFile(root, suggestion); } catch (error) { caught = error; }
        expect(caught?.code).toBe(code);
        expect(fs.existsSync(path.join(root, 'tests/sum.test.js'))).toBe(false);
    });
});
