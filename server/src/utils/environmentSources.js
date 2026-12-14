import fs from 'node:fs';
import path from 'node:path';

const IGNORED_DIRECTORY = /^(?:node_modules.*|coverage|dist|build|out|uploads|storage|tests?|__tests__|e2e|cypress|\..*)$/i;
const SOURCE_FILE = /\.(?:[cm]?[jt]s|[jt]sx|vue|svelte)$/i;
const NOT_SOURCE = /\.(?:test|spec|cy|d|min)\./i;
const READS_ENVIRONMENT = /\bprocess\s*\.\s*env\b|\bimport\s*\.\s*meta\s*\.\s*env\b/;
const MAX_ENTRIES = 20_000;
const MAX_FILE_BYTES = 400_000;

/**
 * Every source file of a package that reads an environment variable. The general source inspection stops after a fixed
 * amount of text, so in a larger project it may never reach the file that holds the default API address.
 * `originals` supplies the text a file had before coverage counters were added.
 */
export const readEnvironmentSources = (root, originals = new Map()) => {
    const files = [];
    const pending = [root];
    let visited = 0;
    while (pending.length && visited < MAX_ENTRIES) {
        const directory = pending.pop();
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            visited++;
            const file = path.join(directory, entry.name);
            if (entry.isDirectory()) {
                if (!IGNORED_DIRECTORY.test(entry.name)) pending.push(file);
                continue;
            }
            if (!entry.isFile() || !SOURCE_FILE.test(entry.name) || NOT_SOURCE.test(entry.name)) continue;
            const original = originals.get(path.resolve(file));
            if (original === undefined && fs.statSync(file).size > MAX_FILE_BYTES) continue;
            const content = original ?? fs.readFileSync(file, 'utf8');
            if (READS_ENVIRONMENT.test(content)) files.push({ path: path.relative(root, file).replaceAll('\\', '/'), content });
        }
    }
    return files;
};
