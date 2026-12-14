import fs from 'node:fs';
import path from 'node:path';

const DEPENDENCY_CHARACTERS = 2200;
const MAX_DEPENDENCIES = 8;
const EXTENSIONS = ['', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '/index.js', '/index.ts'];

export const specifierFrom = (testFile, target) => {
    const relative = path.posix.relative(path.posix.dirname(testFile.replaceAll('\\', '/')), target.replaceAll('\\', '/'));
    return relative.startsWith('.') ? relative : `./${relative}`;
};

/** Local modules the source loads, with the path a test file has to use for them. Wrong mock paths and shapes are the usual failure. */
export const describeLocalDependencies = (rootDir, sourceFile, testFile, source) => {
    const found = new Map();
    for (const match of source.matchAll(/(?:from\s*|require\(\s*|import\(\s*|import\s+)['"](\.{1,2}\/[^'"]+)['"]/g)) {
        if (found.has(match[1]) || found.size >= MAX_DEPENDENCIES) continue;
        const base = path.resolve(rootDir, path.dirname(sourceFile), match[1]);
        const file = EXTENSIONS.map(extension => base + extension).find(candidate => fs.existsSync(candidate) && fs.statSync(candidate).isFile());
        if (!file) continue;
        const relative = path.relative(rootDir, file);
        found.set(match[1], {
            importedBySourceAs: match[1],
            pathFromTestFile: specifierFrom(testFile, relative).replace(/\.(?:ts|tsx)$/, ''),
            code: fs.readFileSync(file, 'utf8').slice(0, DEPENDENCY_CHARACTERS),
        });
    }
    return [...found.values()];
};

/**
 * The mock template of a prompt repeats one generic stand-in for every local module and for several guesses of its
 * path, which made up to nine tenths of a request and used up the token limit of a batch. The model gets the real
 * code of those modules instead, so only the first mock of each kind stays.
 */
export const compactMockTemplate = template => {
    const sections = template.split(/\n(?=\/\/ \d+(?:\.\d+)*\.? )/).filter(section => !/^\/\/ 8\. Universal RAM Mocks/.test(section));
    const seen = new Set();
    return sections.join('\n')
        .replace(/^(?:jest|vi)\.mock\('([^']+)',[\s\S]*?\n\}(?:, \{ virtual: true \})?\);\n?/gm, (block, name) => {
            const body = block.slice(block.indexOf(name) + name.length);
            if (seen.has(body)) return '';
            seen.add(body);
            return block;
        }).trim();
};
