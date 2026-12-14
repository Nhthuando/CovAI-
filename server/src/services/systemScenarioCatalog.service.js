import { routePathRegex } from '../utils/routePathMatcher.js';
import { describeAssertionOutcome, outcomeBindings, isVagueExpectedOutcome } from './systemExpectedOutcome.service.js';
import { analyzeFullStackCompatibility, validateFullSystemTestFile } from './systemTestEvidence.service.js';
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { scanSystemTestFiles } from '../utils/testFileParser.js';
import { containedPath } from './fullSystemConfig.service.js';
import { analyzeSystemTestFile, digest } from './systemTestStaticAnalysis.service.js';
import { ServiceError } from '../utils/serviceError.js';
import { collectSystemGenerationContext, parseNextAppRoute, resolveLocalOrAliasImport } from './systemGenerationContext.service.js';

const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const scenarioIdentity = (filePath, title, occurrence) => digest(`${filePath.replaceAll('\\', '/')}\0${title}\0${occurrence}`);
const reviewedContent = scenario => ({ title: scenario.title, flow: scenario.flowJson, input: scenario.inputJson, expected: scenario.expectedJson, criterionIds: scenario.criterionIds, testHash: scenario.testHash, assertionHashes: scenario.assertionHashes, requirementRevisionId: scenario.requirementRevisionId });
export const scenarioReviewHash = scenario => digest(reviewedContent(scenario));

const supportedTestPath = (rootDir, filePath) => {
    if (!/\.(spec|test)\.[cm]?[jt]s$/.test(filePath)) throw new ServiceError('This Playwright adapter supports JS/TS spec files without JSX syntax', 422);
    return containedPath(rootDir, filePath);
};

const statTestFile = absolute => {
    const stat = fs.statSync(absolute);
    if (!stat.isFile() || stat.size > 256 * 1024) throw new ServiceError('Test file must be at most 256 KiB', 422);
    return stat;
};

const readTest = (rootDir, filePath) => {
    const absolute = supportedTestPath(rootDir, filePath);
    statTestFile(absolute);
    return fs.readFileSync(absolute, 'utf8');
};

const testFileCache = new Map();
const cachedTestFile = absolute => {
    const { mtimeMs, size } = statTestFile(absolute);
    const cached = testFileCache.get(absolute);
    const file = cached?.mtimeMs === mtimeMs && cached.size === size
        ? cached
        : { mtimeMs, size, content: fs.readFileSync(absolute, 'utf8') };
    testFileCache.delete(absolute);
    testFileCache.set(absolute, file);
    if (testFileCache.size > 500) testFileCache.delete(testFileCache.keys().next().value);
    return file;
};

export const getSystemTestFileCompatibility = (rootDir, filePath) => {
    let incompatibleReason = 'Uses API mocks (frontend-only test)';
    try {
        const absolute = containedPath(rootDir, filePath);
        statTestFile(absolute);
        const result = analyzeFullStackCompatibility({ filePath: absolute, rootDir });
        if (result.compatible) return { fullStackCompatible: true };
        if (result.offendingFile !== absolute) incompatibleReason = result.reason;
    } catch { /* Preserve the compatibility badge for files that cannot be checked. */ }
    return { fullStackCompatible: false, incompatibleReason };
};

const draftFromTest = (content, site, analysis) => {
    const body = content.slice(site.start, site.end);
    const bindings = outcomeBindings(body);
    const actions = [...body.matchAll(/await\s+((?!expect\b)[^;\n]+)(?:;|\n|$)/g)]
        .map(match => match[1].trim()).filter(Boolean).slice(0, 12);
    const assertions = analysis.assertionSites
        .filter(assertion => assertion.scenarioLine === site.line && assertion.supported)
        .map(assertion => describeAssertionOutcome(assertion.code.trim(), bindings)).filter(Boolean).slice(0, 12);
    return { flowJson: actions, inputJson: actions.filter(action => /\.(?:fill|type|selectOption|check|press)\s*\(/.test(action)), expectedJson: assertions };
};

// Execution-only discovery does not update the owner's catalog or mark any
// expected outcome as confirmed. It also works for generated, disposable tests.
export const discoverExecutionScenarios = ({rootDir,testFiles}) => testFiles.flatMap(filePath=>{
    const content=readTest(rootDir,filePath),analysis=analyzeSystemTestFile({content,filePath});
    const occurrences=new Map();
    return analysis.scenarioSites.map(site=>{
        const occurrence=occurrences.get(site.title) || 0;
        occurrences.set(site.title,occurrence+1);
        const scenarioKey=scenarioIdentity(filePath,site.title,occurrence);
        const row={id:scenarioKey,scenarioKey,filePath,title:site.title,reviewState:'DRAFT',criterionIds:[],requirementRevisionId:null,...draftFromTest(content,site,analysis),testHash:digest(content),assertionHashes:analysis.assertionSites.filter(assertion=>assertion.scenarioLine===site.line).map(assertion=>assertion.hash).sort()};
        return {...row,scenarioHash:scenarioReviewHash(row)};
    });
});

const e2eDiscoveryCachePath = (rootDir, snapshotId) =>
    rootDir && snapshotId ? path.join(rootDir, '.covai-temp', `e2e-discovery-${snapshotId}.json`) : null;

export const readCachedSystemE2EDiscovery = ({ snapshotId, rootDir }) => {
    try {
        const cachePath = e2eDiscoveryCachePath(rootDir, snapshotId);
        if (!cachePath || !fs.existsSync(cachePath)) return null;
        return JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    } catch {
        return null;
    }
};

const SCREEN_PAGE_EXTENSIONS = new Set(['.html', '.htm', '.ejs', '.hbs', '.handlebars', '.njk']);
const SPA_UI_EXTENSIONS = new Set(['.jsx', '.tsx', '.vue', '.svelte']);
const SCRIPT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts']);

const isTestOrIgnoredPath = (p = '') =>
    /(^|\/)(?:node_modules|\.git|dist|build|out|\.cache|\.vercel|\.storybook|storybook-static|coverage|\.covai-temp|\.next|\.nuxt|playwright-report|test-results|tests?|__tests__|specs?|e2e|cypress|playwright|fixtures?|mocks?|demo|demos|examples?|samples?)(?:\/|$)/i.test(p) ||
    /\.(?:test|spec|cy)\.[cm]?[jt]sx?$/i.test(p);

const humanizeScreenName = (filePath = '') => {
    const norm = String(filePath || '').replace(/\\/g, '/');
    const base = path.posix.basename(norm, path.posix.extname(norm));
    if (/^(?:index|app|main)$/i.test(base)) {
        const parent = path.posix.basename(path.posix.dirname(norm));
        if (parent && !['.', 'src', 'public', 'views', 'pages', 'client', 'frontend', 'app'].includes(parent.toLowerCase())) {
            return parent;
        }
        return 'Home';
    }
    if (/^page$/i.test(base)) {
        const nextRoute = parseNextAppRoute(norm);
        if (nextRoute === '/') return 'Home';
        if (nextRoute) {
            const segs = nextRoute.split('/').filter(Boolean);
            if (segs.length === 1) return segs[0];
            return segs.join(' ');
        }
        const parent = path.posix.basename(path.posix.dirname(norm));
        if (!parent || parent.toLowerCase() === 'app') return 'Home';
        return parent;
    }
    return base;
};

const extractSpaComponentRoutes = (spaUiFiles = []) => {
    const components = new Set();
    const routesByComponent = new Map();
    const record = (name, route) => {
        if (!name || !/^[A-Z][A-Za-z0-9_]*$/.test(name)) return;
        components.add(name);
        if (route && (!routesByComponent.has(name) || routesByComponent.get(name) === '/')) {
            routesByComponent.set(name, route);
        }
    };
    for (const f of spaUiFiles) {
        const content = f.content || '';
        for (const m of content.matchAll(/<Route\b([^>]*)>/g)) {
            const attrs = m[1] || '';
            const comp = attrs.match(/\belement=\{\s*<([A-Z][A-Za-z0-9_]*)\b/)?.[1];
            const route = attrs.match(/\bpath=["']([^"']+)["']/)?.[1];
            if (comp) record(comp, route && !route.includes('*') ? route : undefined);
        }
        for (const m of content.matchAll(/\{[^{}]*\bpath\s*:\s*["']([^"']+)["'][^{}]*\b(?:element\s*:\s*<([A-Z][A-Za-z0-9_]*)\b|(?:component|Component)\s*:\s*([A-Z][A-Za-z0-9_]*)\b)/g)) {
            record(m[2] || m[3], m[1]);
        }
        for (const m of content.matchAll(/\b(?:component|Component)\s*:\s*([A-Z][A-Za-z0-9_]*)\b/g)) {
            components.add(m[1]);
        }
        const varRouteMap = new Map();
        for (const m of content.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*[^;\n]*\bpathname\s*(?:===|==|\.startsWith\()\s*["'`](\/[^"'`]*)["'`]/g)) {
            const cleanRoute = m[2].replace(/\/$/, '') || '/';
            varRouteMap.set(m[1], cleanRoute);
        }
        for (const m of content.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\s*\?\s*<([A-Z][A-Za-z0-9_]*)\b[^>]*\/?>\s*:\s*<([A-Z][A-Za-z0-9_]*)\b/g)) {
            const mapped = varRouteMap.get(m[1]);
            if (mapped) {
                record(m[2], mapped);
                record(m[3], '/');
            }
        }
        for (const m of content.matchAll(/\bpathname\s*(?:===|==|\.startsWith\()\s*["'`](\/[^"'`]*)["'`][^?]*\?\s*<([A-Z][A-Za-z0-9_]*)\b[^>]*\/?>\s*:\s*<([A-Z][A-Za-z0-9_]*)\b/g)) {
            record(m[2], m[1].replace(/\/$/, '') || '/');
            record(m[3], '/');
        }
    }
    return { routeReferencedComponents: components, routesByComponent };
};

const inferRouteForScreenFile = (filePath = '', content = '', allRoutes = ['/'], routesByComponent = null) => {
    const norm = String(filePath || '').replace(/\\/g, '/');
    const rawBase = path.posix.basename(norm, path.posix.extname(norm));
    const base = rawBase.toLowerCase();
    if (base === 'index' || base === 'app' || base === 'main') {
        const parent = path.posix.basename(path.posix.dirname(norm)).toLowerCase();
        if (['.', 'public', 'src', 'views', 'pages', 'client', 'frontend', 'app'].includes(parent)) return '/';
    }
    const pagesMatch = norm.match(/(?:^|\/)(?:pages|views|screens)\/(.+)\.[a-z0-9]+$/i);
    if (pagesMatch?.[1]) {
        const candidate = '/' + pagesMatch[1].replace(/\/index$/i, '');
        return candidate === '/index' ? '/' : candidate;
    }
    const nextAppRoute = parseNextAppRoute(norm);
    if (nextAppRoute) return nextAppRoute;
    const mappedRoute = routesByComponent?.get(rawBase);
    if (mappedRoute) return mappedRoute;
    const cleanBase = base.replace(/(?:page|screen|view)$/i, '');
    const matched = (allRoutes || []).find(r => r !== '/' && cleanBase && r.toLowerCase().includes(cleanBase));
    if (matched) return matched;
    if (SCREEN_PAGE_EXTENSIONS.has(path.posix.extname(norm).toLowerCase()) && base !== 'index') {
        return '/' + base;
    }
    return '/';
};

const collectRelativeModuleImports = (filePath, content, fileMap) => {
    const imports = [];
    const re = /\b(?:import\s+[^"'`;()]+?\s+from\s*|(?:import|require)\s*\(\s*)["']((?:\.|@\/|~\/)[^"']+)["']/g;
    let m;
    while ((m = re.exec(content || '')) !== null) {
        const resolved = resolveLocalOrAliasImport(filePath, m[1], (c) => fileMap.has(c));
        if (resolved && !imports.includes(resolved)) imports.push(resolved);
    }
    return imports;
};

const extractApiCallsFromText = (text = '') => {
    const calls = [];
    const seen = new Set();
    const re = /(?:fetch|fetchServerApi|apiRequest|apiFetch|request|(?:axios|api|http|client)(?:\.(get|post|put|patch|delete))?)\s*\(\s*[`"']([^`"']+)[`"'](?:\s*,\s*\{[^}]*?method\s*:\s*["'`](GET|POST|PUT|PATCH|DELETE)["'`])?/gi;
    let m;
    while ((m = re.exec(text)) !== null) {
        const method = (m[1] || m[3] || 'GET').toUpperCase();
        const url = m[2];
        if (!url || (!url.startsWith('/api') && !url.startsWith('api/') && !url.includes('/api/'))) continue;
        const cleanPath = url.split('?')[0];
        const key = `${method} ${cleanPath}`;
        if (!seen.has(key)) {
            seen.add(key);
            calls.push({ method, path: cleanPath });
        }
    }
    return calls;
};

const extractModelsFromEndpoints = (endpoints = []) => {
    const models = new Set();
    for (const ep of endpoints) {
        for (const m of ep?.databaseModels || []) models.add(m);
        for (const m of ep?.requestProcessingChain?.dataAccess?.models || []) models.add(m);
        const snippet = `${ep?.controllerSnippet || ''}\n${ep?.routeSnippet || ''}`;
        const prismaRe = /\bprisma\.([a-zA-Z0-9_]+)\./g;
        let pm;
        while ((pm = prismaRe.exec(snippet)) !== null) models.add(pm[1]);
    }
    return [...models];
};

const extractControlsSummary = (content = '') => {
    const controls = [];
    const btnRe = /<button\b[^>]*>([\s\S]*?)<\/button>/gi;
    let m;
    while ((m = btnRe.exec(content)) !== null) {
        const label = m[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
        if (label && label.length <= 36 && !/[{}]/.test(label) && !controls.includes(label)) controls.push(label);
        if (controls.length >= 6) break;
    }
    const inputRe = /<(?:input|select|textarea)\b[^>]+(?:placeholder|name|id)=["']([^"']+)["'][^>]*>/gi;
    while ((m = inputRe.exec(content)) !== null) {
        const label = m[1].trim();
        if (label && label.length <= 36 && !controls.includes(label)) controls.push(label);
        if (controls.length >= 8) break;
    }
    return controls;
};

export const discoverSystemE2ETargets = ({ snapshotId, rootDir, specFilesCount = 0 } = {}) => {
    if (!rootDir || !fs.existsSync(rootDir)) return null;
    try {
        const context = collectSystemGenerationContext(rootDir, 1500000);
        const rawSourceFiles = Array.isArray(context.sourceCode) ? context.sourceCode : [];
        const fileMap = new Map();
        for (const f of rawSourceFiles) {
            if (!f?.path || typeof f.content !== 'string') continue;
            const norm = String(f.path).replace(/\\/g, '/').replace(/^\.\//, '');
            if (isTestOrIgnoredPath(norm)) continue;
            fileMap.set(norm, { path: norm, content: f.content });
        }

        const extensionRoots = [...fileMap.entries()]
            .filter(([p, { content }]) => path.posix.basename(p) === 'manifest.json' && /"manifest_version"\s*:/.test(content))
            .map(([p]) => path.posix.dirname(p));
        const inExtension = (p) => extensionRoots.some(r => r === '.' || p.startsWith(r + '/'));

        const backendEndpoints = Array.isArray(context.backendEndpoints) ? context.backendEndpoints : [];
        const matchBackendEndpoints = (apiCalls) => {
            const matched = [];
            const seen = new Set();
            for (const call of apiCalls) {
                for (const ep of backendEndpoints) {
                    const epMethod = String(ep.method || 'GET').toUpperCase();
                    const epPath = ep.fullPath || ep.path || '/';
                    if (call.method !== epMethod) continue;
                    const re = routePathRegex(epPath);
                    if (re.test(call.path) || call.path === epPath) {
                        const key = `${epMethod} ${epPath}`;
                        if (!seen.has(key)) {
                            seen.add(key);
                            matched.push(ep);
                        }
                    }
                }
            }
            return matched;
        };

        const screens = [];
        const claimedFiles = new Set();

        // 1. Identify HTML / Server-rendered template screens
        const markupPages = [...fileMap.values()].filter(f =>
            SCREEN_PAGE_EXTENSIONS.has(path.posix.extname(f.path).toLowerCase()) && !inExtension(f.path),
        );
        const frontendScripts = [...fileMap.values()].filter(f =>
            SCRIPT_EXTENSIONS.has(path.posix.extname(f.path).toLowerCase()) &&
            !inExtension(f.path) &&
            !/(^|\/)(server|backend|routes?|controllers?|models?|services?|middleware|config)\//i.test(f.path) &&
            !/(^|\/)(server|db|prisma)\.[cm]?[jt]s$/i.test(f.path),
        );

        // 2. Identify SPA page/screen files (pages/, views/, screens/, <Route .../> targets, or App entry)
        const spaUiFiles = [...fileMap.values()].filter(f =>
            SPA_UI_EXTENSIONS.has(path.posix.extname(f.path).toLowerCase()) &&
            !inExtension(f.path) &&
            !/(^|\/)(server|backend)\//i.test(f.path),
        );
        const { routeReferencedComponents, routesByComponent } = extractSpaComponentRoutes(spaUiFiles);
        const hasExplicitRouteDirPages = spaUiFiles.some(
            f => /(^|\/)(?:pages|views|screens)\//i.test(f.path) || Boolean(parseNextAppRoute(f.path)),
        );
        const spaScreenFiles = spaUiFiles.filter(f => {
            const base = path.posix.basename(f.path, path.posix.extname(f.path));
            const isSharedComponentDir = /(^|\/)components\//i.test(f.path);
            return (
                /(^|\/)(?:pages|views|screens)\//i.test(f.path) ||
                Boolean(parseNextAppRoute(f.path)) ||
                routeReferencedComponents.has(base) ||
                (/(?:Page|Screen|View)$/.test(base) && !(hasExplicitRouteDirPages && isSharedComponentDir))
            );
        });
        // Ensure App component is included as root screen if referenced or when no dedicated App/Home screen exists
        if (spaUiFiles.length > 0 && !spaScreenFiles.some(f => /^(?:App|Home|Index)$/i.test(path.posix.basename(f.path, path.posix.extname(f.path))))) {
            const appScreen = spaUiFiles.find(f => /^App$/i.test(path.posix.basename(f.path, path.posix.extname(f.path)))) || (spaScreenFiles.length === 0 ? spaUiFiles[0] : null);
            if (appScreen) spaScreenFiles.unshift(appScreen);
        }

        // Build screens from SPA screen files (each distinct file = distinct screen, NEVER collapsed by /url)
        for (const screenFile of spaScreenFiles) {
            claimedFiles.add(screenFile.path);
            const reachable = new Set([screenFile.path]);
            const queue = [screenFile.path];
            while (queue.length > 0) {
                const cur = queue.shift();
                const curFile = fileMap.get(cur);
                if (!curFile) continue;
                for (const imp of collectRelativeModuleImports(cur, curFile.content, fileMap)) {
                    if (!reachable.has(imp)) {
                        reachable.add(imp);
                        queue.push(imp);
                    }
                }
            }
            const childComponents = [...reachable]
                .filter(p => p !== screenFile.path)
                .map(p => ({ name: path.posix.basename(p, path.posix.extname(p)), filePath: p }));
            const combinedText = [...reachable].map(p => fileMap.get(p)?.content || '').join('\n');
            const apiCalls = extractApiCallsFromText(combinedText);
            const matchedEps = matchBackendEndpoints(apiCalls);
            const models = extractModelsFromEndpoints(matchedEps);
            const apis = matchedEps.length > 0
                ? matchedEps.map(ep => ({ method: String(ep.method || 'GET').toUpperCase(), path: ep.fullPath || ep.path }))
                : apiCalls;
            const controls = extractControlsSummary(combinedText);
            const route = inferRouteForScreenFile(screenFile.path, screenFile.content, context.routes, routesByComponent);
            screens.push({
                id: `screen:${screenFile.path}`,
                name: humanizeScreenName(screenFile.path),
                screenFile: screenFile.path,
                route,
                components: childComponents,
                apis,
                models,
                controls,
            });
        }

        // Build screens from HTML / template pages (if SPA didn't already represent the entire app via Vite index.html)
        const isSpaRootHtml = (htmlFile) =>
            spaScreenFiles.length > 0 &&
            /id=["'](?:root|app)["']/.test(htmlFile.content) &&
            /src=["'][^"']*\/src\/main\.[jt]sx?["']/.test(htmlFile.content);

        for (const htmlFile of markupPages) {
            if (isSpaRootHtml(htmlFile)) continue;
            claimedFiles.add(htmlFile.path);
            const htmlDir = path.posix.dirname(htmlFile.path);
            const linkedScripts = [];
            for (const m of htmlFile.content.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/gi)) {
                const rawSrc = m[1].split('?')[0].replace(/^\//, '');
                const candidates = [
                    path.posix.normalize(path.posix.join(htmlDir, rawSrc)),
                    path.posix.normalize(rawSrc),
                    path.posix.normalize(path.posix.join('public', rawSrc)),
                ];
                const found = candidates.find(c => fileMap.has(c));
                if (found && !linkedScripts.includes(found)) linkedScripts.push(found);
            }
            // Also attach unclaimed frontend DOM scripts in the same folder (e.g. public/app.js for public/index.html)
            for (const sf of frontendScripts) {
                if (linkedScripts.includes(sf.path) || claimedFiles.has(sf.path)) continue;
                const sameFolder = path.posix.dirname(sf.path) === htmlDir;
                if (sameFolder && /\b(?:document|window|addEventListener|fetch)\b/.test(sf.content)) {
                    linkedScripts.push(sf.path);
                }
            }
            linkedScripts.forEach(s => claimedFiles.add(s));
            const combinedText = [htmlFile.content, ...linkedScripts.map(s => fileMap.get(s)?.content || '')].join('\n');
            const apiCalls = extractApiCallsFromText(combinedText);
            const matchedEps = matchBackendEndpoints(apiCalls);
            const models = extractModelsFromEndpoints(matchedEps);
            const apis = matchedEps.length > 0
                ? matchedEps.map(ep => ({ method: String(ep.method || 'GET').toUpperCase(), path: ep.fullPath || ep.path }))
                : apiCalls;
            const controls = extractControlsSummary(combinedText);
            const route = inferRouteForScreenFile(htmlFile.path, htmlFile.content, context.routes);
            screens.push({
                id: `screen:${htmlFile.path}`,
                name: humanizeScreenName(htmlFile.path),
                screenFile: htmlFile.path,
                route,
                components: linkedScripts.map(s => ({ name: path.posix.basename(s), filePath: s })),
                apis,
                models,
                controls,
            });
        }

        // Fallback if there are DOM frontend scripts without any HTML/SPA file
        if (screens.length === 0) {
            for (const sf of frontendScripts) {
                if (!/\b(?:document|addEventListener|fetch)\b/.test(sf.content)) continue;
                const apiCalls = extractApiCallsFromText(sf.content);
                const matchedEps = matchBackendEndpoints(apiCalls);
                screens.push({
                    id: `screen:${sf.path}`,
                    name: humanizeScreenName(sf.path),
                    screenFile: sf.path,
                    route: '/',
                    components: [{ name: path.posix.basename(sf.path), filePath: sf.path }],
                    apis: matchedEps.length > 0
                        ? matchedEps.map(ep => ({ method: String(ep.method || 'GET').toUpperCase(), path: ep.fullPath || ep.path }))
                        : apiCalls,
                    models: extractModelsFromEndpoints(matchedEps),
                    controls: extractControlsSummary(sf.content),
                });
            }
        }

        // Collect lightweight route/component hints for existing E2E spec files so tests map cleanly into their Screens
        const specScan = scanSystemTestFiles(rootDir, { includeDetails: false });
        const specMappings = [];
        for (const sf of specScan.allFiles || []) {
            const relSpec = String(sf.filePath || '').replace(/\\/g, '/');
            if (!relSpec) continue;
            let content = '';
            try {
                content = fs.readFileSync(path.resolve(rootDir, relSpec), 'utf8');
            } catch {
                continue;
            }
            const visitedRoutes = [];
            for (const m of content.matchAll(/(?:\.goto|cy\.visit)\s*\(\s*[`"']([^`"']+)[`"']/g)) {
                const rawUrl = m[1].trim();
                try {
                    const pathname = /^https?:\/\//i.test(rawUrl) ? new URL(rawUrl).pathname : rawUrl.split(/[?#]/)[0];
                    const cleanRoute = pathname.startsWith('/') ? pathname : `/${pathname}`;
                    if (!visitedRoutes.includes(cleanRoute)) visitedRoutes.push(cleanRoute);
                } catch {
                    if (rawUrl.startsWith('/') && !visitedRoutes.includes(rawUrl)) visitedRoutes.push(rawUrl);
                }
            }
            const specApis = extractApiCallsFromText(content).map(a => a.path);
            specMappings.push({
                filePath: relSpec,
                routes: visitedRoutes.length > 0 ? visitedRoutes : ['/'],
                apis: specApis,
            });
        }

        const routes = Array.from(new Set(screens.map(s => s.route).filter(Boolean)));
        const payload = {
            scannedAt: new Date().toISOString(),
            routes: routes.length > 0 ? routes : (Array.isArray(context.routes) ? context.routes : ['/']),
            screens,
            specMappings,
            counts: {
                screens: screens.length,
                specs: Math.max(Number(specFilesCount || 0), specMappings.length),
            },
        };

        const cachePath = e2eDiscoveryCachePath(rootDir, snapshotId);
        if (cachePath) {
            try {
                fs.mkdirSync(path.dirname(cachePath), { recursive: true });
                fs.writeFileSync(cachePath, JSON.stringify(payload), 'utf8');
            } catch { /* Non-fatal cache write failure */ }
        }
        return payload;
    } catch {
        return null;
    }
};

export const syncSystemScenarioCatalog = async ({ client, snapshotId, rootDir, syncChangedFilesOnly = false }) => {
    const sources = new Map();
    const scanned = scanSystemTestFiles(rootDir, {
        includeDetails: false,
        readContent: absolute => {
            try {
                const resolved = path.resolve(absolute);
                const file = cachedTestFile(resolved);
                sources.set(resolved, file);
                return file.content;
            } catch {
                return null;
            }
        },
    });
    const files = [
        ...(scanned.playwrightFiles || []).map(file => file.filePath),
        ...(scanned.cypressFiles || []).map(file => file.filePath),
    ];
    const query = { where: { snapshotId }, orderBy: [{ filePath: 'asc' }, { title: 'asc' }] };
    const existingScenarios = await client.systemScenario.findMany(query);
    const existingByKey = new Map(existingScenarios.map(row => [row.scenarioKey, row]));
    const seen = new Set(), failedFiles = new Set(), unsupportedFeatures = [];
    const removedIds = new Set();
    let wroteScenarios = false;
    for (const filePath of files) {
        let content, analysis, testHash;
        try {
            const absolute = supportedTestPath(rootDir, filePath);
            const file = sources.get(absolute) ?? cachedTestFile(absolute);
            content = file.content;
            if (!file.analysis && !file.analysisError) {
                try { file.analysis = analyzeSystemTestFile({ content, filePath }); }
                catch (error) { file.analysisError = error; }
            }
            if (file.analysisError) throw file.analysisError;
            analysis = file.analysis;
            testHash = file.testHash ??= digest(content);
        } catch (error) {
            failedFiles.add(filePath.replaceAll('\\', '/'));
            unsupportedFeatures.push({ filePath, reason: error.statusCode ? error.message : 'Test file could not be analyzed' });
            continue;
        }
        unsupportedFeatures.push(...analysis.unsupportedFeatures.map(reason => ({ filePath, reason })));
        const occurrences = new Map();
        for (const site of analysis.scenarioSites) {
            const occurrence = occurrences.get(site.title) || 0;
            occurrences.set(site.title, occurrence + 1);
            const scenarioKey = scenarioIdentity(filePath, site.title, occurrence);
            seen.add(scenarioKey);
            const existing = existingByKey.get(scenarioKey);
            if (syncChangedFilesOnly && existing?.testHash === testHash) continue;
            const assertions = analysis.assertionSites.filter(assertion => assertion.scenarioLine === site.line).map(assertion => assertion.hash).sort();
            if (!existing) {
                const draft = { snapshotId, scenarioKey, source: 'IMPORTED', filePath, title: site.title, ...draftFromTest(content, site, analysis), criterionIds: [], reviewState: 'DRAFT', scenarioHash: '', testHash, assertionHashes: assertions };
                draft.scenarioHash = scenarioReviewHash(draft);
                await client.systemScenario.create({ data: draft });
                wroteScenarios = true;
            } else if (existing.testHash !== testHash || JSON.stringify(existing.assertionHashes) !== JSON.stringify(assertions) || existing.expectedJson?.some(isVagueExpectedOutcome)) {
                const extracted = draftFromTest(content, site, analysis);
                const changed = { ...existing, testHash, assertionHashes: assertions,
                    flowJson: existing.flowJson?.length ? existing.flowJson : extracted.flowJson,
                    inputJson: existing.inputJson?.length ? existing.inputJson : extracted.inputJson,
                    expectedJson: existing.expectedJson?.length && !existing.expectedJson.some(isVagueExpectedOutcome) ? existing.expectedJson : extracted.expectedJson };
                await client.systemScenario.update({ where: { id: existing.id }, data: { testHash, assertionHashes: assertions, flowJson: changed.flowJson, inputJson: changed.inputJson, expectedJson: changed.expectedJson, scenarioHash: scenarioReviewHash(changed), reviewState: 'STALE', reviewedByUserId: null, reviewedAt: null } });
                wroteScenarios = true;
            }
        }
    }
    for (const scenario of existingScenarios) {
        if (!scenario.filePath || seen.has(scenario.scenarioKey)) continue;
        const normRel = scenario.filePath.replaceAll('\\', '/');
        if (failedFiles.has(normRel)) continue;
        const absFile = path.resolve(rootDir, normRel);
        if (!fs.existsSync(absFile)) {
            removedIds.add(scenario.id);
            if (!syncChangedFilesOnly) {
                await client.systemScenario.delete({ where: { id: scenario.id } });
                wroteScenarios = true;
            }
        }
    }
    const scenarios = wroteScenarios ? await client.systemScenario.findMany(query) : existingScenarios;
    return { scenarios: fullStackCatalog(scenarios.filter(row => !removedIds.has(row.id)), rootDir), discoveryStatus: files.length ? 'DISCOVERED' : 'NO_TESTS', unsupportedFeatures };
};

export const fullStackCatalog = (scenarios, rootDir) => {
    const files = new Map();
    return scenarios.map(row => {
        if (!row.filePath) return {...row,fullStackCompatible:false,executionIssue:'This scenario does not have an executable test file.'};
        if (!files.has(row.filePath)) {
            try {
                const filePath = supportedTestPath(rootDir, row.filePath);
                statTestFile(filePath);
                const result = analyzeFullStackCompatibility({ filePath, rootDir });
                files.set(row.filePath, result.compatible ? null : result.reason);
            } catch (error) {
                files.set(row.filePath, error.statusCode ? error.message : 'Test file could not be checked.');
            }
        }
        return {...row,fullStackCompatible:!files.get(row.filePath),executionIssue:files.get(row.filePath)};
    });
};

export const createManualScenario = async ({ client, snapshotId, input }) => {
    const scenarioKey = digest(`manual:${snapshotId}:${crypto.randomUUID()}`);
    const draft = { snapshotId, scenarioKey, source: 'MANUAL', filePath: null, title: input.title, flowJson: input.flow, inputJson: input.inputs, expectedJson: input.expected, criterionIds: input.criterionIds, reviewState: 'DRAFT', scenarioHash: '', testHash: null, assertionHashes: [] };
    draft.scenarioHash = scenarioReviewHash(draft);
    return client.systemScenario.create({ data: draft });
};

export const materializeManualScenario = async ({ client, snapshotId, rootDir, scenarioId }) => {
    const scenario = await client.systemScenario.findFirst({ where: { id: scenarioId, snapshotId, source: 'MANUAL', filePath: null } });
    if (!scenario) throw new ServiceError('Manual draft not found or already materialized', 404);
    const filePath = `tests/covai-${scenario.id.replace(/[^A-Za-z0-9_-]/g, '')}.spec.js`;
    const absolute = containedPath(rootDir, filePath);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    const title = JSON.stringify(scenario.title);
    const content = `import { test, expect } from '@playwright/test';\n\ntest(${title}, async ({ page }) => {\n  await page.goto('/');\n  throw new Error('Implement the reviewed Flow, Input and Expected with a real application assertion.');\n});\n`;
    try { fs.writeFileSync(absolute, content, { encoding: 'utf8', flag: 'wx' }); }
    catch (error) { if (error.code === 'EEXIST') throw new ServiceError('Scenario test file already exists', 409); throw error; }
    const scenarioKey = scenarioIdentity(filePath, scenario.title, 0);
    const changed = { ...scenario, scenarioKey, filePath, testHash: digest(content), assertionHashes: [] };
    return client.systemScenario.update({ where: { id: scenario.id }, data: { scenarioKey, filePath, testHash: changed.testHash, scenarioHash: scenarioReviewHash(changed), reviewState: 'DRAFT' } });
};

export const updateScenarioDraft = async ({ client, snapshotId, scenarioId, input }) => {
    const current = await client.systemScenario.findFirst({ where: { id: scenarioId, snapshotId } });
    if (!current) throw new ServiceError('Scenario not found', 404);
    if (current.scenarioHash !== input.expectedScenarioHash) throw new ServiceError('Scenario changed; reload before editing', 409);
    if (current.filePath && current.title !== input.title) throw new ServiceError('Rename the test title in its source file, then sync the catalog', 409);
    const next = { ...current, title: input.title, flowJson: input.flow, inputJson: input.inputs, expectedJson: input.expected, criterionIds: input.criterionIds };
    return client.systemScenario.update({ where: { id: current.id }, data: { title: next.title, flowJson: next.flowJson, inputJson: next.inputJson, expectedJson: next.expectedJson, criterionIds: next.criterionIds, scenarioHash: scenarioReviewHash(next), reviewState: 'DRAFT', reviewedByUserId: null, reviewedAt: null } });
};

export const confirmScenarioExpected = async ({ client, snapshotId, rootDir, scenarioId, expectedScenarioHash, userId }) => {
    const scenario = await client.systemScenario.findFirst({ where: { id: scenarioId, snapshotId } });
    if (!scenario) throw new ServiceError('Scenario not found', 404);
    if (scenario.scenarioHash !== expectedScenarioHash) throw new ServiceError('Scenario changed; reload before confirming', 409);
    if (!scenario.expectedJson?.some(nonempty)) throw new ServiceError('Add an Expected outcome before confirming', 422);
    if (scenario.expectedJson.some(isVagueExpectedOutcome)) throw new ServiceError('Describe which item should change and its expected state before confirming.',422);
    if (scenario.filePath && digest(readTest(rootDir, scenario.filePath)) !== scenario.testHash) throw new ServiceError('Test file changed; sync before confirming', 409);
    return client.systemScenario.update({ where: { id: scenario.id }, data: { reviewState: 'EXPECTED_CONFIRMED', reviewedByUserId: userId, reviewedAt: new Date() } });
};

export const reviewScenario = async ({ client, snapshotId, rootDir, scenarioId, expectedScenarioHash, revisionId, expectedRequirementHash, assertionIds, userId }) => {
    const scenario = await client.systemScenario.findFirst({ where: { id: scenarioId, snapshotId } });
    if (!scenario) throw new ServiceError('Scenario not found', 404);
    if (scenario.scenarioHash !== expectedScenarioHash) throw new ServiceError('Scenario changed; review again', 409);
    if (!scenario.filePath || !scenario.testHash || digest(readTest(rootDir, scenario.filePath)) !== scenario.testHash) throw new ServiceError('Runnable test changed or is missing', 409);
    if (![scenario.flowJson, scenario.inputJson, scenario.expectedJson].every(values => Array.isArray(values) && values.length && values.every(nonempty))) throw new ServiceError('Flow, Input and Expected are required', 422);
    const revision = await client.systemRequirementRevision.findFirst({ where: { id: revisionId, snapshotId, status: 'CONFIRMED' } });
    if (!revision || revision.contentHash !== expectedRequirementHash) throw new ServiceError('Confirmed requirements changed', 409);
    if (!scenario.criterionIds.length || !scenario.criterionIds.every(id => revision.contentJson.criteria.some(criterion => criterion.id === id))) throw new ServiceError('Link scenario to confirmed criteria', 422);
    if (!scenario.criterionIds.every(id => {
        const outcome = revision.contentJson.criteria.find(criterion => criterion.id === id)?.expectedOutcome;
        return nonempty(outcome) && scenario.expectedJson.some(expected => expected.trim().toLocaleLowerCase() === outcome.trim().toLocaleLowerCase());
    })) throw new ServiceError('Scenario Expected must include each linked confirmed outcome', 422);
    const bindings = await client.systemAssertionBinding.findMany({ where: { revisionId, testFile: scenario.filePath, testHash: scenario.testHash, status: 'APPROVED', assertionId: { in: assertionIds } } });
    const analysis = analyzeSystemTestFile({ content: readTest(rootDir, scenario.filePath), filePath: scenario.filePath });
    const site = analysis.scenarioSites.filter(candidate => candidate.title === scenario.title).find((candidate, index) => scenarioIdentity(scenario.filePath, candidate.title, index) === scenario.scenarioKey);
    if (!assertionIds.length || bindings.length !== assertionIds.length || !scenario.criterionIds.every(id => bindings.some(binding => binding.criterionId === id)) || !site || !bindings.every(binding => binding.scenarioId === site.id && scenario.assertionHashes.includes(binding.bindingJson.assertionHash))) throw new ServiceError('Approved assertions for each criterion are required', 422);
    const next = { ...scenario, requirementRevisionId: revisionId };
    return client.systemScenario.update({ where: { id: scenario.id }, data: { requirementRevisionId: revisionId, scenarioHash: scenarioReviewHash(next), reviewState: 'REVIEWED', reviewedByUserId: userId, reviewedAt: new Date() } });
};

export const evaluateRunReadiness = async ({ client, snapshotId, rootDir, revisionId, testFiles, reviewMode = 'legacy', scenarioIds = [], executionMode }) => {
    const blockers = [];
    if (executionMode === 'full') for (const filePath of testFiles) {
        try {
            const absolute = supportedTestPath(rootDir,filePath);
            statTestFile(absolute);
            validateFullSystemTestFile({filePath:absolute,rootDir});
        }
        catch (error) { blockers.push({filePath,code:'FULL_STACK_TEST_REQUIRED',message:`${filePath}: ${error.statusCode ? error.message : 'Test file could not be checked'}`}); }
    }

    if (['scenario','execution'].includes(reviewMode)) {
        if (!scenarioIds.length) blockers.push({ code: 'NO_SELECTION', message: 'Select at least one scenario to run' });
        const all = await client.systemScenario.findMany({ where: { snapshotId, filePath: { in: testFiles } } });
        const selected = all.filter(scenario => scenarioIds.includes(scenario.id));
        if (selected.length !== scenarioIds.length || selected.some(scenario => !scenario.filePath)) blockers.push({ code: 'INVALID_SELECTION', message: 'Selected scenarios must belong to this snapshot and have test files' });
        const selectedFiles = [...new Set(selected.map(scenario => scenario.filePath))];
        if (selectedFiles.length !== testFiles.length || selectedFiles.some(file => !testFiles.includes(file))) blockers.push({ code: 'FILE_SELECTION_MISMATCH', message: 'Selected files must match selected scenarios' });
        for (const filePath of testFiles) {
            try {
                const content = readTest(rootDir, filePath), hash = digest(content);
                const analysis = analyzeSystemTestFile({ content, filePath });
                if (analysis.unsupportedFeatures.length) blockers.push({ filePath, code: 'UNSUPPORTED_ASSERTION_ANALYSIS', message: `Test analysis is unsupported in ${filePath}` });
                const fileRows = all.filter(scenario => scenario.filePath === filePath);
                for (const scenario of fileRows.filter(item => scenarioIds.includes(item.id))) {
                    if (scenario.testHash !== hash || scenario.reviewState === 'STALE') blockers.push({ scenarioKey: scenario.scenarioKey, code: 'TEST_CHANGED', message: `Sync ${filePath} before running` });
                    if (reviewMode==='scenario' && (!scenario.expectedJson?.length || scenario.expectedJson.some(isVagueExpectedOutcome))) blockers.push({scenarioKey:scenario.scenarioKey,code:'EXPECTED_DESCRIPTION_REQUIRED',message:`Describe the expected item and state for ${scenario.title}`});
                    if (reviewMode==='scenario' && !['EXPECTED_CONFIRMED', 'REVIEWED'].includes(scenario.reviewState)) blockers.push({ scenarioKey: scenario.scenarioKey, code: 'EXPECTED_UNCONFIRMED', message: `Confirm the expected outcome for ${scenario.title}` });
                    const matching = analysis.scenarioSites.filter(site => site.title === scenario.title);
                    if (matching.length !== 1 || !analysis.assertionSites.some(site => site.scenarioLine === matching[0]?.line && site.supported)) blockers.push({ scenarioKey: scenario.scenarioKey, code: 'ASSERTION_REQUIRED', message: `A supported assertion is required for ${scenario.title}` });
                    if (fileRows.filter(item => item.title === scenario.title).length !== 1) blockers.push({ scenarioKey: scenario.scenarioKey, code: 'AMBIGUOUS_SCENARIO', message: `Use unique scenario titles in ${filePath}` });
                }
            } catch { blockers.push({ filePath, code: 'TEST_UNAVAILABLE', message: `Test file ${filePath} is unavailable` }); }
        }
        for (const title of new Set(selected.map(scenario => scenario.title))) {
            if (all.some(scenario => scenario.title === title && !scenarioIds.includes(scenario.id))) blockers.push({ code: 'AMBIGUOUS_SELECTION', message: `Select every scenario named ${title}, or give them distinct titles` });
        }
        return { ready: blockers.length === 0, blockers };
    }
    const revision = await client.systemRequirementRevision.findFirst({ where: { id: revisionId || '', snapshotId, status: 'CONFIRMED' } });
    if (!revision) blockers.push({ code: 'REQUIREMENTS_UNCONFIRMED', message: 'Confirm business requirements and expected outcomes before running' });
    const scenarios = await client.systemScenario.findMany({ where: { snapshotId, filePath: { in: testFiles } } });
    for (const filePath of testFiles) {
        const fileScenarios = scenarios.filter(scenario => scenario.filePath === filePath);
        if (!fileScenarios.length) blockers.push({ filePath, code: 'NO_REVIEWABLE_SCENARIO', message: 'No supported scenario was discovered in this file' });
        let hash;
        try {
            const content = readTest(rootDir, filePath);
            hash = digest(content);
            const analysis = analyzeSystemTestFile({ content, filePath });
            if (analysis.unsupportedFeatures.length) blockers.push({ filePath, code: 'UNSUPPORTED_ASSERTION_ANALYSIS', message: `Review adapter cannot prove assertions in ${filePath}: ${analysis.unsupportedFeatures[0]}` });
            const titles = analysis.scenarioSites.map(site => site.title);
            if (new Set(titles).size !== titles.length) blockers.push({ filePath, code: 'AMBIGUOUS_SCENARIO', message: `Use distinct scenario titles in ${filePath} for individual evidence attribution` });
        } catch { blockers.push({ filePath, code: 'TEST_UNAVAILABLE', message: 'Test file is unavailable' }); continue; }
        for (const scenario of fileScenarios) {
            if (scenario.testHash !== hash) blockers.push({ scenarioKey: scenario.scenarioKey, code: 'TEST_CHANGED', message: 'Test file changed after review' });
            else if (scenario.reviewState !== 'REVIEWED' || scenario.requirementRevisionId !== revision?.id) blockers.push({ scenarioKey: scenario.scenarioKey, code: 'REVIEW_REQUIRED', message: 'Review Flow, Input, Expected and assertion bindings' });
        }
    }
    return { ready: blockers.length === 0, blockers };
};
