import { afterEach, beforeEach, expect, test } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { repairLocalSpecifiers } from '../utils/localSpecifierRepair.js';

let root;
const write = file => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), 'module.exports = {};\n');
};
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'covai-specifier-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));
const repair = code => repairLocalSpecifiers(code, { rootDir: root, testFile: 'tests/integration/api.test.js' });

test('a helper loaded from the wrong folder is found where it really is', () => {
    write('tests/integration/inMemoryPrisma.js');
    write('node_modules/x/inMemoryPrisma.js');
    expect(repair("const a = require('../../src/config/__mocks__/inMemoryPrisma') || require('./inMemoryPrisma');"))
        .toBe("const a = require('./inMemoryPrisma') || require('./inMemoryPrisma');");
});

test('paths that exist are kept, also folders and compiled names of TypeScript files', () => {
    write('src/app.ts');
    write('src/models/index.js');
    const code = "import app from '../../src/app.js';\nimport { User } from \"../../src/models\";\njest.mock('../../src/models/index.js');\nimport x from 'express';";
    expect(repair(code)).toBe(code);
});

test('an ambiguous or unknown name is left alone, a longer match decides', () => {
    write('src/cart/service.js');
    write('src/orders/service.js');
    expect(repair("require('../src/service');")).toBe("require('../src/service');");
    expect(repair("require('../nothing/here');")).toBe("require('../nothing/here');");
    expect(repair("await import('../src/orders/service.js');")).toBe("await import('../../src/orders/service.js');");
});
