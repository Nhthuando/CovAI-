import fs from 'node:fs';
import path from 'node:path';

const EXTENSIONS = ['', '.js', '.cjs', '.mjs', '.jsx', '.ts', '.tsx', '.mts', '.cts', '.json'];
const IGNORED_DIRECTORY = /^(?:node_modules.*|coverage|dist|build|out|\..*)$/i;
const ROOT_ONLY_IGNORED_DIRECTORY = /^(?:uploads|storage)$/i;
const CODE_FILE = /\.(?:[cm]?[jt]s|[jt]sx|json)$/i;
const SPECIFIER = /(\brequire(?:\.resolve|Actual)?\s*\(\s*|\bimport\s*\(\s*|\bfrom\s+|\bimport\s+|\b(?:jest|vi)\s*\.\s*(?:mock|doMock|unmock|requireActual|importActual|unstable_mockModule)\s*\(\s*)(['"])(\.{1,2}\/[^'"\n]+)\2/g;
const MAX_FILES = 5000;

const isFile = file => fs.existsSync(file) && fs.statSync(file).isFile();
const resolves = target => EXTENSIONS.some(extension => isFile(target + extension)) ||
    EXTENSIONS.slice(1).some(extension => isFile(path.join(target, `index${extension}`))) ||
    // TypeScript projects import the compiled name of a source file.
    (/\.[cm]?jsx?$/.test(target) && ['.ts', '.tsx', '.mts', '.cts'].some(extension => isFile(target.replace(/\.[cm]?jsx?$/, extension))));

const projectFiles = rootDir => {
    const resolvedRoot = path.resolve(rootDir);
    const files = [];
    const pending = [resolvedRoot];
    while (pending.length && files.length < MAX_FILES) {
        const directory = pending.pop();
        const isRoot = directory === resolvedRoot;
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            if (entry.isDirectory()) {
                if (!IGNORED_DIRECTORY.test(entry.name) && !(isRoot && ROOT_ONLY_IGNORED_DIRECTORY.test(entry.name))) {
                    pending.push(path.join(directory, entry.name));
                }
            } else if (CODE_FILE.test(entry.name)) files.push(path.join(directory, entry.name));
        }
    }
    return files;
};
const withoutExtension = file => file.replace(/\.(?:[cm]?[jt]s|[jt]sx|json)$/i, '');
const segmentsOf = file => withoutExtension(file.replaceAll('\\', '/')).split('/').filter(part => part && part !== '.' && part !== '..');

const sharedEnding = (left, right) => {
    let count = 0;
    while (count < left.length && count < right.length && left.at(-1 - count).toLowerCase() === right.at(-1 - count).toLowerCase()) count++;
    return count;
};

const sharedPrefix = (left, right) => {
    let count = 0;
    while (count < left.length && count < right.length && left[count].toLowerCase() === right[count].toLowerCase()) count++;
    return count;
};

/**
 * A generated test sometimes loads a project file from a folder it is not in, and then no test of the file can run.
 * The path is corrected when one project file fits best (breaking ties by nearest workspace/package prefix); anything ambiguous stays as it is.
 */
export const repairLocalSpecifiers = (code, { rootDir, testFile, sourceFile = null }) => {
    if (!code || !rootDir || !fs.existsSync(rootDir)) return code;
    const absoluteTest = path.resolve(rootDir, testFile);
    const directory = path.dirname(absoluteTest);
    const anchorSegments = segmentsOf(path.relative(rootDir, sourceFile ? path.resolve(rootDir, sourceFile) : absoluteTest));
    let files = null;
    return code.replace(SPECIFIER, (match, lead, quote, specifier) => {
        if (resolves(path.resolve(directory, specifier))) return match;
        files ??= projectFiles(rootDir).filter(file => file !== absoluteTest);
        const wanted = segmentsOf(specifier);
        const ranked = files.map(file => {
            const relSegments = segmentsOf(path.relative(rootDir, file));
            return {
                file,
                score: sharedEnding(wanted, segmentsOf(file)),
                prefixScore: sharedPrefix(anchorSegments, relSegments),
            };
        })
            .filter(item => item.score > 0)
            .sort((a, b) => (b.score - a.score) || (b.prefixScore - a.prefixScore));
        if (!ranked.length || (ranked[1]?.score === ranked[0].score && ranked[1]?.prefixScore === ranked[0].prefixScore)) return match;
        let corrected = path.relative(directory, ranked[0].file).replaceAll('\\', '/');
        if (!corrected.startsWith('.')) corrected = `./${corrected}`;
        if (!/\.[a-z]+$/i.test(specifier)) corrected = withoutExtension(corrected);
        console.info(`[localSpecifierRepair] ${testFile}: ${specifier} does not exist, using ${corrected}.`);
        return `${lead}${quote}${corrected}${quote}`;
    });
};
