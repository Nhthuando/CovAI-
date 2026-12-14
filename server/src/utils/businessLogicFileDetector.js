import fs from "fs";
import path from "path";
import { cleanStoragePath } from "./pathSanitizer.js";
import { isCovaiJestArtifact } from "./covaiJestArtifact.js";

/**
 * Extracts coverage exclusion patterns from test runner config files
 * (vitest.config.*, jest.config.*, package.json).
 *
 * @param {string} rootDir - Project root directory
 * @returns {string[]} Array of normalized exclusion string fragments
 */
export const extractProjectCoverageExclusions = (rootDir = "") => {
    const exclusions = new Set();
    if (!rootDir || typeof rootDir !== "string" || !fs.existsSync(rootDir)) {
        return Array.from(exclusions);
    }
    const candidateFiles = [
        "vitest.config.ts", "vitest.config.mts", "vitest.config.cts", "vitest.config.js", "vitest.config.mjs", "vitest.config.cjs",
        "vite.config.ts", "vite.config.mts", "vite.config.js", "vite.config.mjs",
        "jest.config.js", "jest.config.ts", "jest.config.mjs", "jest.config.cjs", "jest.config.json",
        "package.json"
    ];
    for (const file of candidateFiles) {
        const full = path.join(rootDir, file);
        if (fs.existsSync(full)) {
            try {
                const content = fs.readFileSync(full, "utf8");
                const excludeMatch = content.match(/coverage\s*:\s*\{[\s\S]*?exclude\s*:\s*\[([\s\S]*?)\]/i) ||
                    content.match(/coveragePathIgnorePatterns\s*:\s*\[([\s\S]*?)\]/i);
                if (excludeMatch && excludeMatch[1]) {
                    const matches = excludeMatch[1].match(/['"`]([^'"`]+)['"`]/g) || [];
                    for (const m of matches) {
                        const raw = m.replace(/['"`]/g, "").replace(/\*\*/g, "").replace(/\*/g, "").replace(/^\.?\//, "").trim();
                        if (raw) exclusions.add(raw.toLowerCase());
                    }
                }
            } catch { }
        }
    }
    return withSourceFallback(Array.from(exclusions), rootDir);
};

const FALLBACK_IGNORED_DIRS = /^(?:node_modules.*|coverage|dist|build|out|storage|uploads|\..*)$/i;
const FALLBACK_CACHE_TTL_MS = 5000;
const fallbackCache = new Map();

const inspectProjectSourcePresence = (rootDir, exclusions = []) => {
    const empty = { hasStrict: false, hasFallbackSources: false };
    if (!rootDir || typeof rootDir !== "string" || !fs.existsSync(rootDir)) {
        return empty;
    }
    const root = path.resolve(rootDir);
    const cacheKey = `${root}::${Array.isArray(exclusions) ? exclusions.join("|") : ""}`;
    const cached = fallbackCache.get(cacheKey);
    if (cached && Date.now() - cached.at < FALLBACK_CACHE_TTL_MS) return cached.value;
    let sources = 0;
    const hasStrictSource = (dir, depth = 0) => {
        if (depth > 8) return false;
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch (error) {
            console.warn(`[businessLogicFileDetector] Could not read ${dir}:`, error.message);
            return false;
        }
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (!FALLBACK_IGNORED_DIRS.test(entry.name) && hasStrictSource(full, depth + 1)) return true;
            } else if (entry.isFile()) {
                const relative = path.relative(root, full).replace(/\\/g, "/");
                if (isBusinessLogicSourceFile(relative, exclusions)) return true;
                if (isFallbackSourceFile(relative, exclusions)) sources++;
            }
        }
        return false;
    };
    const value = { hasStrict: hasStrictSource(root), hasFallbackSources: sources > 0 };
    if (fallbackCache.size >= 100) fallbackCache.clear();
    fallbackCache.set(cacheKey, { at: Date.now(), value });
    return value;
};

/**
 * A small project can consist only of entry files (server.js, public/app.js). The strict layer rules
 * reject all of them, which left such projects at 0% coverage with nothing to generate tests for.
 * When no file passes the strict rules, plain JS/TS sources are measured and tested instead.
 */
const hasOnlyEntrySources = (rootDir, exclusions) => {
    const { hasStrict, hasFallbackSources } = inspectProjectSourcePresence(rootDir, exclusions);
    return !hasStrict && hasFallbackSources;
};

const isFallbackSourceFile = (filePath, exclusions) =>
    /\.[cm]?[jt]s$/i.test(filePath) && matchesCommonUnitExclusions(filePath, exclusions) !== null;

/** Carries the project-level fallback decision with the exclusions every caller already passes around. */
const withSourceFallback = (exclusions, rootDir) => {
    if (hasOnlyEntrySources(rootDir, exclusions)) {
        Object.defineProperty(exclusions, "includeEntrySources", { value: true, enumerable: false });
    }
    return exclusions;
};

/** Rules for one project without its runner exclusions: only the entry-source fallback applies. */
export const projectSourceRules = (rootDir) =>
    rootDir && fs.existsSync(rootDir) ? withSourceFallback([], rootDir) : [];

/**
 * Resolves the Unit Test file filter for a project/snapshot: enforces strict
 * business-logic boundaries whenever any strict business file exists in
 * `candidatePaths` or on disk, and only falls back to `isUnitScanSourceFile`
 * when no strict business-logic files exist.
 */
export const createUnitFileFilter = ({
    rootDir = "",
    candidatePaths = [],
    configExclusions = null,
    hasStrictFiles = null,
} = {}) => {
    const resolvedExclusions =
        configExclusions ?? (rootDir ? extractProjectCoverageExclusions(rootDir) : []);
    const strictInCandidates = (candidatePaths || []).some(
        (fp) => fp && isBusinessLogicSourceFile(fp, resolvedExclusions),
    );
    const strictOnDisk =
        typeof hasStrictFiles === "boolean"
            ? hasStrictFiles
            : strictInCandidates ||
              Boolean(resolvedExclusions?.includeEntrySources) ||
              inspectProjectSourcePresence(rootDir, resolvedExclusions).hasStrict;
    const useBroadFallback = !strictInCandidates && !strictOnDisk;
    const isEligible = (filePath) =>
        useBroadFallback
            ? isUnitScanSourceFile(filePath, resolvedExclusions)
            : isBusinessLogicSourceFile(filePath, resolvedExclusions);

    return {
        configExclusions: resolvedExclusions,
        useBroadFallback,
        isEligible,
    };
};

/**
 * Checks whether a given file path represents a unit, integration, e2e test,
 * spec, mock, fixture, or ad-hoc test runner script.
 *
 * @param {string} filePath
 * @returns {boolean}
 */
export const isTestFilePath = (filePath = "") => {
    if (!filePath || typeof filePath !== "string") return false;
    const cleanStorage = cleanStoragePath(filePath);
    const cleanP = (cleanStorage || filePath).replace(/\\/g, "/");
    const norm = cleanP.toLowerCase();
    const rawBase = path.basename(cleanP);

    // 1. Test directory pattern
    if (/(^|\/)(?:tests?|__tests__|specs?|__specs__|e2e|cypress|playwright|step-definitions?|step_definitions|fixtures?|mocks?|__mocks__|test[-_]data|test[-_]utils?|testing|test[-_]helpers?|(?:[a-z0-9_-]+[-_])?tests?)(?:\/|$)/i.test(norm)) {
        return true;
    }
    // 2. Token-separated test file name (e.g. test-api.ts, api-test.ts, test.ts, auth.test.js, test_runner.js)
    if (/(?:^|[._-])(?:tests?|specs?|testcase|steps?)(?:[._-]|$)/i.test(rawBase)) {
        return true;
    }
    // 3. CamelCase / PascalCase test file names (e.g. testApi.ts, apiTest.ts, calculationServiceTest.ts)
    if (/^tests?[A-Z]/.test(rawBase) || /[a-z0-9](?:Tests?|Specs?)\.[a-z0-9]+$/.test(rawBase)) {
        return true;
    }
    return false;
};

/**
 * Checks whether a given file path represents genuine backend/core Business Logic
 * for Unit Test coverage and analysis.
 *
 * Strictly filters out:
 * - Unit and integration test files (*.test.*, *.spec.*, test-*, *-test.*, tests/, __tests__/)
 * - Build artifacts and package manager caches (node_modules/, coverage/, dist/, build/, .next/, .nuxt/, etc.)
 * - Example and demo files (examples/, demo/, samples/)
 * - Build and bundler configurations (*.config.*, tsup.config.*, vite.config.*, etc.)
 * - TypeScript type definition files (*.d.ts, types.ts, *.types.ts, types/)
 * - Frontend and UI components/hooks/i18n (components/, views/, pages/, hooks/, context/, i18n/, etc.)
 * - HTTP routes and top-level entrypoints (routes/, endpoints/, app.js, server.js, index.js, main.js)
 * - Test runner specific coverage exclusions (from jest.config or vitest.config)
 *
 * @param {string} filePath - Absolute or relative file path
 * @param {string[]|Set<string>} configExclusions - Additional excluded paths/patterns from runner config
 * @returns {boolean}
 */
const matchesCommonUnitExclusions = (filePath = "", configExclusions = []) => {
    if (!filePath || typeof filePath !== "string" || isCovaiJestArtifact(filePath)) return null;
    const cleanStorage = cleanStoragePath(filePath);
    const cleanP = (cleanStorage || filePath).replace(/\\/g, "/");
    const norm = cleanP.toLowerCase();
    const rawBase = path.basename(cleanP);
    const base = rawBase.toLowerCase();

    // 1. Must be JavaScript or TypeScript (including JSX/TSX)
    if (!/\.[cm]?[jt]sx?$/i.test(norm)) return null;

    // 2. Reject TypeScript declaration files
    if (/\.d\.ts$/i.test(norm)) return null;

    // 3. Reject tests, specs, and test directories
    if (isTestFilePath(cleanP)) {
        return null;
    }

    // 4. Reject dependencies, build outputs, coverage reports, and caches
    if (/(^|\/)(node_modules|coverage|lcov-report|\.nyc_output|dist|build|out|\.next|\.nuxt|\.turbo|\.git|\.cache|\.covai-temp|\.covai_journal)\//i.test(norm)) {
        return null;
    }

    // Reject direct internal server storage paths
    if (/(?:^|\/)storage\/projects\//i.test(norm) || /(?:^|\/)server\/storage\//i.test(norm)) {
        return null;
    }

    // 5. Reject examples, demos, and samples
    if (/(^|\/)(examples?|demos?|samples?)\//i.test(norm)) {
        return null;
    }

    // 6. Reject setup, workspace, helper, and config files
    if (
        /^(?:setup|global-?setup|setup-?tests?|teardown|test-?setup|fixtures?)\.[cm]?[jt]s$/i.test(base) ||
        /^(?:vitest|jest|playwright|cypress)\.(?:setup|global-?setup|teardown|workspace|config)(?:\.[a-z0-9]+)+$/i.test(base) ||
        /\.(?:setup|global-?setup|teardown)\.[cm]?[jt]s$/i.test(base) ||
        /(^|\/|\.)config\.[a-z0-9]+$/i.test(norm) ||
        /\.config\.[a-z0-9]+$/i.test(base) ||
        /(tsup|vite|vitest|jest|playwright|cypress|webpack|rollup|babel|eslint|prettier|tailwind|postcss)\.(?:config|workspace)/i.test(norm)
    ) {
        return null;
    }

    // 7. Reject pure type definitions and static preset data catalogs (e.g. presets/tier10-chat.ts)
    if (
        /(^|\/)(types?|interfaces?)\.[cm]?[jt]s$/i.test(norm) ||
        /\.types\.[cm]?[jt]s$/i.test(norm) ||
        /(^|\/)types\//i.test(norm) ||
        /(^|\/)presets\/tier[0-9]+[a-z0-9_-]*\.[cm]?[jt]s$/i.test(norm) ||
        /(^|\/)presets\/(data|catalogs?|fixtures?|definitions?)\//i.test(norm)
    ) {
        return null;
    }

    // 8. Reject files explicitly excluded in test runner coverage configurations (e.g. vitest.config.ts exclude)
    if (configExclusions && (Array.isArray(configExclusions) || configExclusions instanceof Set)) {
        for (const exc of configExclusions) {
            if (!exc) continue;
            const cleanExc = String(exc)
                .replace(/\\/g, "/")
                .toLowerCase()
                .replace(/^\.?\//, "")
                .replace(/\/+$/, "");
            if (!cleanExc) continue;
            if (
                norm === cleanExc ||
                norm.startsWith(`${cleanExc}/`) ||
                norm.endsWith(`/${cleanExc}`) ||
                norm.includes(`/${cleanExc}/`)
            ) {
                return null;
            }
        }
    }

    return { norm, rawBase };
};

/**
 * Checks whether a given file path is a valid user source file for deep Unit Function scanning
 * (includes entrypoints, routes, and client/public JS/TS modules as long as they contain functions
 * and are not test, build, config, or type-only files).
 */
export const isUnitScanSourceFile = (filePath = "", configExclusions = []) => {
    return matchesCommonUnitExclusions(filePath, configExclusions) !== null;
};

/**
 * Checks whether a given file path represents genuine backend/core Business Logic
 * for Unit Test coverage and analysis.
 *
 * Strictly filters out:
 * - Unit and integration test files (*.test.*, *.spec.*, test-*, *-test.*, tests/, __tests__/)
 * - Build artifacts and package manager caches (node_modules/, coverage/, dist/, build/, .next/, .nuxt/, etc.)
 * - Example and demo files (examples/, demo/, samples/)
 * - Build and bundler configurations (*.config.*, tsup.config.*, vite.config.*, etc.)
 * - TypeScript type definition files (*.d.ts, types.ts, *.types.ts, types/)
 * - Frontend and UI components/hooks/i18n (components/, views/, pages/, hooks/, context/, i18n/, etc.)
 * - HTTP routes and top-level entrypoints (routes/, endpoints/, app.js, server.js, index.js, main.js)
 * - Test runner specific coverage exclusions (from jest.config or vitest.config)
 *
 * @param {string} filePath - Absolute or relative file path
 * @param {string[]|Set<string>} configExclusions - Additional excluded paths/patterns from runner config
 * @returns {boolean}
 */
export const isBusinessLogicSourceFile = (filePath = "", configExclusions = []) => {
    const matched = matchesCommonUnitExclusions(filePath, configExclusions);
    if (!matched) return false;
    const { norm, rawBase } = matched;

    // Backend-only mode excludes JSX/TSX
    if (!/\.[cm]?[jt]s$/i.test(norm)) return false;
    if (configExclusions?.includeEntrySources) return true;

    // 8. Reject frontend UI code, hooks, context, and translations
    if (
        /(^|\/)(client|frontend|components|views|pages|hooks|context|contexts|i18n|locales?|translations?)\//i.test(norm) ||
        /\.[jt]sx$/i.test(norm) ||
        /^use[A-Z]/.test(rawBase)
    ) {
        return false;
    }

    // 9. Reject route and server entry files (reserved for integration/system testing)
    const isTopLevelEntry = /^(?:[a-z0-9_-]+\/)?(?:src\/)?(index|main)\.[cm]?[jt]sx?$/i.test(norm.replace(/^\.?\//, ""));
    const isRouteOrEntry = /(^|\/)(routes?|endpoints?)(\/|\.|$)/i.test(norm) ||
        /\.(route|routes)\.[cm]?[jt]sx?$/i.test(norm) ||
        /(^|\/)(app|server)\.[cm]?[jt]sx?$/i.test(norm) ||
        isTopLevelEntry;
    if (isRouteOrEntry) {
        return false;
    }

    return true;
};
