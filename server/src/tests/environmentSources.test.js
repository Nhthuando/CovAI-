import { afterEach, beforeEach, expect, test } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readEnvironmentSources } from '../utils/environmentSources.js';
import { buildAutomaticTestEnvironment } from '../services/fullSystemEnvironment.service.js';

let root;
const write = (file, content) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
};
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'covai-env-sources-')); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test('the default API path is found in a project of any size', () => {
    for (let index = 0; index < 40; index++) write(`src/a${index}.ts`, `export const text = '${'x'.repeat(10_000)}';`);
    write('src/lib/env.ts', "export const API = (import.meta.env.VITE_API_BASE_URL || '/api/v1').replace(/\\/+$/, '');");
    write('node_modules/x/index.js', 'process.env.X');
    write('src/app.test.ts', 'process.env.Y');
    const files = readEnvironmentSources(root);
    expect(files.map(file => file.path)).toEqual(['src/lib/env.ts']);
    expect(buildAutomaticTestEnvironment({ files, backendUrl: 'http://127.0.0.1:4000' }).VITE_API_BASE_URL).toBe('http://127.0.0.1:4000/api/v1');
});

test('a measured file is read as it was before the counters were added', () => {
    write('src/env.js', "export const API = (cov().b[0][0]++, import.meta.env.VITE_API_URL) || (cov().b[0][1]++, '/api/v2');");
    const original = "export const API = import.meta.env.VITE_API_URL || '/api/v2';";
    const files = readEnvironmentSources(root, new Map([[path.resolve(root, 'src/env.js'), original]]));
    expect(files).toEqual([{ path: 'src/env.js', content: original }]);
    expect(buildAutomaticTestEnvironment({ files, backendUrl: 'http://127.0.0.1:4000' }).VITE_API_URL).toBe('http://127.0.0.1:4000/api/v2');
});
