import fs from "fs";
import path from "path";
import { ServiceError } from "../utils/serviceError.js";

/**
 * Validates a file path to ensure it is relative and does not escape the root directory.
 * @param {string} rootDir 
 * @param {string} filePath 
 * @returns {string} The resolved absolute path
 */
export const resolveAndValidateAiTestPath = (rootDir, filePath) => {
    if (!rootDir || typeof rootDir !== 'string') throw new ServiceError("Invalid rootDir", 500);
    if (!filePath || typeof filePath !== 'string') throw new ServiceError("Invalid filePath", 400);

    if (path.isAbsolute(filePath)) {
        throw new ServiceError(`Generated path must be relative: ${filePath}`, 400);
    }
    if (filePath.replaceAll("\\", "/").split("/").some(part => /^(?:\.git|node_modules|\.covai-collaboration.*)$/i.test(part)
        || /^\.env(?:\.|$)/i.test(part) || /[\0\r\n]/.test(part))) {
        throw new ServiceError("Generated test path uses a reserved workspace location", 400);
    }

    const resolvedPath = path.resolve(rootDir, filePath);
    
    const relativeToRoot = path.relative(rootDir, resolvedPath);
    if (relativeToRoot.startsWith("..") || path.isAbsolute(relativeToRoot)) {
        throw new ServiceError(`Generated path attempts to escape snapshot root: ${filePath}`, 400);
    }

    return resolvedPath;
};

/**
 * Resolves the absolute path to the target application's main entry point.
 * Checks package.json main fields and standard candidate paths across server/backend/src/root.
 *
 * @param {string} rootDir 
 * @param {string} filePath 
 * @returns {string|null} Absolute path to entry point if found
 */
const findEnclosingPackageDirs = (rootDir, filePath) => {
    const absRoot = path.resolve(rootDir);
    const fullTestPath = path.isAbsolute(filePath)
        ? path.resolve(filePath)
        : path.resolve(absRoot, filePath);
    const dirs = [];
    let cur = path.dirname(fullTestPath);
    for (let i = 0; i < 8; i++) {
        if (!cur.startsWith(absRoot)) break;
        if (cur !== absRoot && fs.existsSync(path.join(cur, "package.json"))) {
            dirs.push(cur);
        }
        if (cur === absRoot) break;
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
    }
    return dirs;
};

const listMonorepoSubpackageDirs = (rootDir) => {
    const found = [];
    for (const container of ["apps", "services", "packages"]) {
        const containerDir = path.join(rootDir, container);
        if (!fs.existsSync(containerDir)) continue;
        try {
            const entries = fs.readdirSync(containerDir, { withFileTypes: true });
            const sorted = entries
                .filter((e) => e.isDirectory())
                .sort((a, b) => {
                    const score = (name) => (/^(?:api|server|backend|gateway|core)$/i.test(name) ? 0 : 1);
                    return score(a.name) - score(b.name);
                });
            for (const entry of sorted) {
                const subDir = path.join(containerDir, entry.name);
                if (fs.existsSync(path.join(subDir, "package.json"))) {
                    found.push(subDir);
                }
            }
        } catch (_) {}
    }
    return found;
};

export const resolveAppEntryPoint = (rootDir, filePath) => {
    if (!rootDir || !filePath) return null;

    const enclosingDirs = findEnclosingPackageDirs(rootDir, filePath);
    const monorepoDirs = listMonorepoSubpackageDirs(rootDir);
    const orderedPackageDirs = [
        ...enclosingDirs,
        path.join(rootDir, "server"),
        path.join(rootDir, "backend"),
        path.join(rootDir, "api"),
        ...monorepoDirs,
        rootDir,
    ].filter((dir, idx, arr) => arr.indexOf(dir) === idx && fs.existsSync(dir));

    // 1. Check package.json main entry points if available (starting from enclosing workspace package)
    const checkPkgMain = (dir) => {
        const pkgPath = path.join(dir, "package.json");
        if (fs.existsSync(pkgPath)) {
            try {
                const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
                if (pkg.main && typeof pkg.main === 'string') {
                    const resolvedMain = path.resolve(dir, pkg.main);
                    if (fs.existsSync(resolvedMain)) return resolvedMain;
                    if (fs.existsSync(resolvedMain + ".js")) return resolvedMain + ".js";
                    if (fs.existsSync(resolvedMain + ".mjs")) return resolvedMain + ".mjs";
                    if (fs.existsSync(path.join(resolvedMain, "index.js"))) return path.join(resolvedMain, "index.js");
                }
            } catch (_) {}
        }
        return null;
    };

    // For enclosing workspace package (e.g. apps/api), check both pkg.main and standard app/index/server files first
    for (const encDir of enclosingDirs) {
        const encMain = checkPkgMain(encDir);
        const encAppCandidates = [
            path.join(encDir, "src", "app.js"),
            path.join(encDir, "src", "app.mjs"),
            path.join(encDir, "src", "app.ts"),
            path.join(encDir, "app.js"),
            encMain,
            path.join(encDir, "src", "index.js"),
            path.join(encDir, "src", "server.js"),
            path.join(encDir, "index.js"),
            path.join(encDir, "server.js"),
        ].filter(Boolean);
        const hit = encAppCandidates.find((p) => fs.existsSync(p));
        if (hit) return hit;
    }

    const pkgCandidates = orderedPackageDirs.map((dir) => checkPkgMain(dir)).filter(Boolean);
    if (pkgCandidates.length > 0) {
        return pkgCandidates[0];
    }

    // 2. Candidate app paths in priority order across single-repo and monorepo layouts
    const candidateRelFiles = [
        ["src", "app.js"],
        ["src", "app.mjs"],
        ["src", "app.ts"],
        ["src", "index.js"],
        ["src", "server.js"],
        ["index.js"],
        ["app.js"],
        ["server.js"],
    ];
    for (const baseDir of orderedPackageDirs) {
        for (const relParts of candidateRelFiles) {
            const p = path.join(baseDir, ...relParts);
            if (fs.existsSync(p)) return p;
        }
    }

    return null;
};

/**
 * Canonical helper to resolve relative imports to the project's app/server entry point.
 * Accurately calculates the relative path based on the test file's directory depth,
 * preventing corrupted imports (e.g. ../../server/index.js inside server/__tests__/).
 *
 * @param {string} code 
 * @param {string} rootDir 
 * @param {string} filePath 
 * @returns {string} Transformed code with correct relative app imports
 */
const findExistingModuleFile = (baseAbsPath) => {
    const candidates = [
        baseAbsPath,
        `${baseAbsPath}.js`,
        `${baseAbsPath}.mjs`,
        `${baseAbsPath}.cjs`,
        path.join(baseAbsPath, "index.js"),
        path.join(baseAbsPath, "index.mjs"),
    ];
    for (const candidate of candidates) {
        try {
            if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
                return candidate;
            }
        } catch (_) {}
    }
    return null;
};

const isPackageEsm = (dir) => {
    let cur = path.resolve(dir);
    for (let i = 0; i < 6; i++) {
        const pkgPath = path.join(cur, "package.json");
        if (fs.existsSync(pkgPath)) {
            try {
                const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
                if (pkg?.type) return pkg.type === "module";
            } catch (_) {}
            return false;
        }
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
    }
    return false;
};

/**
 * Resolves any broken relative module specifiers in imports, dynamic imports,
 * requires, or Jest mocks (e.g. `../../src/config/prisma.js` when running from
 * repo root `tests/integration/` -> `../../server/src/config/prisma.js`, or vice versa).
 *
 * @param {string} code
 * @param {string} rootDir
 * @param {string} filePath
 * @returns {string}
 */
export const resolveRelativeProjectImports = (code, rootDir, filePath) => {
    if (!code || typeof code !== "string" || !rootDir || !filePath) return code;
    try {
        const fullTestPath = path.isAbsolute(filePath) ? filePath : path.resolve(rootDir, filePath);
        const testDir = path.dirname(fullTestPath);
        const enclosingDirs = findEnclosingPackageDirs(rootDir, fullTestPath);
        const monorepoDirs = listMonorepoSubpackageDirs(rootDir);
        const searchRoots = [
            ...enclosingDirs,
            rootDir,
            path.join(rootDir, "server"),
            path.join(rootDir, "backend"),
            path.join(rootDir, "api"),
            ...monorepoDirs,
        ].filter((dir, idx, arr) => arr.indexOf(dir) === idx && fs.existsSync(dir));
        const useEsm = isPackageEsm(testDir) || searchRoots.some((d) => isPackageEsm(d));

        const specRegex = /((?:from\s+|import\s*\(\s*|require\s*\(\s*|(?:jest|vi)\.(?:unstable_mockModule|mock|doMock)\s*\(\s*))(['"])(\.\.?\/[^'"\r\n]+)\2/g;
        return code.replace(specRegex, (fullMatch, prefix, quote, relSpec) => {
            const directCandidate = path.resolve(testDir, relSpec);
            if (findExistingModuleFile(directCandidate)) {
                return fullMatch;
            }

            const stripped = relSpec.replace(/^(?:\.\.?\/)+/, "");
            const strippedNoSub = stripped
                .replace(/^(?:apps|services|packages)\/[^/]+\//i, "")
                .replace(/^(?:server|backend|api)\//i, "");
            const candidateRelPaths = strippedNoSub !== stripped ? [stripped, strippedNoSub] : [stripped];

            let matchedFile = null;
            for (const subRoot of searchRoots) {
                for (const relCandidate of candidateRelPaths) {
                    const hit = findExistingModuleFile(path.resolve(subRoot, relCandidate));
                    if (hit) {
                        matchedFile = hit;
                        break;
                    }
                }
                if (matchedFile) break;
            }

            if (!matchedFile) {
                return fullMatch;
            }

            let nextRel = path.relative(testDir, matchedFile).replace(/\\/g, "/");
            if (!nextRel.startsWith(".")) {
                nextRel = `./${nextRel}`;
            }
            const hadExt = /\.(?:js|mjs|cjs)$/i.test(relSpec);
            const isDirectoryIndexTarget = /\/index\.(?:js|mjs|cjs)$/i.test(nextRel) && !/(?:^|\/)index$/i.test(relSpec);
            if (!hadExt && !useEsm && !isDirectoryIndexTarget) {
                nextRel = nextRel.replace(/\.(?:js|mjs|cjs)$/i, "");
            }

            return `${prefix}${quote}${nextRel}${quote}`;
        });
    } catch (e) {
        console.warn("[aiTestStorage] resolveRelativeProjectImports warning:", e?.message);
        return code;
    }
};

export const resolveAppImportPath = (code, rootDir, filePath) => {
    if (!code || typeof code !== 'string' || !rootDir || !filePath) return code;
    try {
        const fullTestPath = path.isAbsolute(filePath) ? filePath : path.resolve(rootDir, filePath);
        const testDir = path.dirname(fullTestPath);

        const targetAppPath = resolveAppEntryPoint(rootDir, fullTestPath);
        if (!targetAppPath) {
            throw new ServiceError(`Could not locate application entry point for test '${filePath}' in snapshot root '${rootDir}'`, 422);
        }

        // Canonical relative path from the test directory to the target app entry
        let targetRelative = path.relative(testDir, targetAppPath).replace(/\\/g, "/");
        if (!targetRelative.startsWith(".")) {
            targetRelative = "./" + targetRelative;
        }
        const targetRelativeNoExt = targetRelative.replace(/\.js$/, "");

        // First resolve any relative project imports/mocks against rootDir and server/backend/api subdirs
        // so valid project modules (e.g. src/app.js exporting { createApp }) resolve to themselves before
        // falling back to package.json "main" (e.g. src/server.js).
        let modifiedCode = resolveRelativeProjectImports(code, rootDir, fullTestPath);

        // Match require or import of index, app, server, main, or entry points
        const importRegex = /(['"])((?:\.\.?\/)+[^'"]*?(?:index|app|server|main)(?:\.js)?)(['"])/g;
        modifiedCode = modifiedCode.replace(importRegex, (match, quote1, relImport, quote2) => {
            const resolvedCandidate = path.resolve(testDir, relImport);
            // If the import already resolves to an existing module on disk (e.g., ../../src/app
            // exporting createApp while package.json main points to src/server.js), preserve it.
            if (
                resolvedCandidate === targetAppPath ||
                resolvedCandidate + ".js" === targetAppPath ||
                path.join(resolvedCandidate, "index.js") === targetAppPath ||
                findExistingModuleFile(resolvedCandidate)
            ) {
                return match;
            }
            const useExt = relImport.endsWith(".js") ? ".js" : "";
            return `${quote1}${targetRelativeNoExt}${useExt}${quote2}`;
        });

        // Verification: verify that the resulting app import resolves to an existing file
        const appMatches = [...modifiedCode.matchAll(/(?:require\s*\(\s*|from\s+)(['"])((?:\.\.?\/)+[^'"]*?(?:index|app|server|main)(?:\.js)?)\1/g)];
        for (const m of appMatches) {
            const rel = m[2];
            const abs = path.resolve(testDir, rel);
            const exists = fs.existsSync(abs) || fs.existsSync(abs + ".js") || fs.existsSync(path.join(abs, "index.js"));
            if (!exists) {
                throw new ServiceError(`Transformed import '${rel}' in '${filePath}' cannot be resolved to any existing entry point on disk (resolved to '${abs}')`, 422);
            }
        }

        return modifiedCode;
    } catch (e) {
        if (e instanceof ServiceError) throw e;
        return code;
    }
};

/**
 * Saves generated AI tests to the physical filesystem.
 * @param {string} rootDir 
 * @param {Array<{filePath: string, content: string}>} tests 
 */
export const saveAiTestsToFilesystem = (rootDir, tests) => {
    if (!tests || !Array.isArray(tests)) return;

    for (const test of tests) {
        const fullPath = resolveAndValidateAiTestPath(rootDir, test.filePath);
        const dir = path.dirname(fullPath);

        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }

        const content = resolveAppImportPath(test.content, rootDir, fullPath);
        test.content = content;
        fs.writeFileSync(fullPath, content, 'utf8');
    }
};

/**
 * Removes previously generated AI tests from the physical filesystem.
 * @param {string} rootDir 
 * @param {Array<{filePath: string}>} tests 
 */
export const removeAiTestsFromFilesystem = (rootDir, tests) => {
    if (!tests || !Array.isArray(tests)) return;

    for (const test of tests) {
        try {
            const fullPath = resolveAndValidateAiTestPath(rootDir, test.filePath);
            if (fs.existsSync(fullPath)) {
                const content = fs.readFileSync(fullPath, 'utf8');
                if (content.includes("[AI GENERATED]")) {
                    fs.unlinkSync(fullPath);
                }
            }
        } catch (e) {
            console.error(`[AiTestStorage] Error removing test file ${test.filePath}:`, e);
        }
    }
};
