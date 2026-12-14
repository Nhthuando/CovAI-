import { SYSTEM_PROMPT_VERSION } from './systemTestPrompt.service.js';
const requestRequirements = instruction => {try{return JSON.parse(instruction)?.requirements || null;}catch{return null;}};
import path from 'node:path';
import { buildAgentInstruction, getAgentManifest } from '../agents/registry.js';
import { parseNextAppRoute, resolveLocalOrAliasImport } from './systemGenerationContext.service.js';

// Complete files are retained. Missing context is declared, never silently
// represented as a complete project description.
export const focusTestContext = (context, instruction, maxCharacters = 60000) => {
    let request;
    try {request=JSON.parse(instruction);} catch {request={instruction};}
    if(!request || typeof request !== 'object' || Array.isArray(request)) request={instruction:String(instruction || '')};
    const gaps=Array.isArray(request.gaps) ? request.gaps : [];
    const selectedGaps=[], perFile=new Map();
    for(const gap of gaps) {
        const key=gap.filePath || gap.criterionId || gap.kind;
        if((perFile.get(key)||0)>=2) continue;
        perFile.set(key,(perFile.get(key)||0)+1);selectedGaps.push(gap);
        if(selectedGaps.length===8) break;
    }
    const source=context.sourceCode || [];
    const files=new Map(source.map(file=>[file.path,file]));
    const routes=Array.isArray(request.routes)?request.routes:[];
    const routeSet=new Set(routes);
    const references=Array.isArray(request.references)?request.references:[];
    const matchesRequestedRoute = (file) => {
        const nextRoute = parseNextAppRoute(file.path);
        if (nextRoute && routeSet.has(nextRoute)) return true;
        const pagesMatch = String(file.path || '').replace(/\\/g, '/').match(/(?:^|\/)pages\/(.+)\.[cm]?[jt]sx?$/i);
        if (pagesMatch?.[1]) {
            const pageRoute = pagesMatch[1] === 'index' ? '/' : `/${pagesMatch[1].replace(/\/index$/i, '')}`;
            if (routeSet.has(pageRoute)) return true;
        }
        return routes.some(route => route !== '/' && file.content.includes(route));
    };
    const routeFiles=source.filter(file=>matchesRequestedRoute(file) || references.includes(file.path)).map(file=>file.path);
    const priorities=[...new Set([...selectedGaps.map(gap=>gap.filePath).filter(file=>files.has(file)),...routeFiles])];
    const resolveImport = (fromPath, specifier) =>
        resolveLocalOrAliasImport(fromPath, specifier, (candidate) => files.has(candidate));
    const importRe = /(?:from\s*|import\s*\(|require\s*\()\s*['"]((?:\.|@\/|~\/)[^'"]+)['"]/g;
    const importsOf = new Map();
    const importersOf = new Map();
    for (const file of source) {
        const deps = [];
        for (const match of file?.content?.matchAll(importRe) || []) {
            const dep = resolveImport(file.path, match[1]);
            if (dep) {
                deps.push(dep);
                if (!importersOf.has(dep)) importersOf.set(dep, []);
                importersOf.get(dep).push(file.path);
            }
        }
        importsOf.set(file.path, deps);
    }

    const queue=[...priorities];
    for(let index=0;index<queue.length && index<30;index++) {
        for(const dependency of importsOf.get(queue[index]) || []) {
            if(!queue.includes(dependency)) queue.push(dependency);
        }
    }

    // Walk upward from primary files so tests always see how parent shells/App
    // navigate to or mount the component under test (e.g. App -> AdminDashboard -> FaqManager).
    const ancestors=[];
    const ancestorVisited=new Set(queue);
    const upFrontier=[...priorities];
    for(let index=0;index<upFrontier.length && ancestors.length<20;index++) {
        for(const parentPath of importersOf.get(upFrontier[index]) || []) {
            if(!ancestorVisited.has(parentPath)) {
                ancestorVisited.add(parentPath);
                ancestors.push(parentPath);
                upFrontier.push(parentPath);
            }
        }
    }

    // Include root App/layout entry files, auth login pages (when testing protected routes),
    // and primary English i18n dictionary files ahead of generic backend files.
    const appShell=[];
    const needsAuthPages = routes.some((r) => /^\/(?:admin|account|profile|checkout|orders|dashboard)\b/i.test(String(r || '')));
    const appEntries=source
        .filter(file =>
            /(?:^|\/)App\.(?:jsx|tsx|js|ts)$/i.test(file.path) ||
            /(?:^|\/)app\/(?:admin\/)?layout\.(?:jsx|tsx|js|ts)$/i.test(file.path) ||
            (needsAuthPages && /(?:^|\/)(?:app\/(?:[^/]+\/)*(?:login|signin|register)\/page|pages\/(?:login|signin|register)|components\/auth\/Login[^/]*)\.(?:jsx|tsx|js|ts)$/i.test(file.path))
        )
        .map(file=>file.path);
    for(const appPath of appEntries) {
        if(!ancestorVisited.has(appPath)) {
            ancestorVisited.add(appPath);
            appShell.push(appPath);
        }
        const appDeps = importsOf.get(appPath) || [];
        const isShellDep = (dep) => /(?:nav|header|sidebar|layout|menu|shell|floating|widget|router|i18n|provider)/i.test(path.posix.basename(dep));
        for(const dep of [...appDeps.filter(isShellDep), ...appDeps.filter(d => !isShellDep(d))]) {
            if(!ancestorVisited.has(dep)) {
                ancestorVisited.add(dep);
                appShell.push(dep);
            }
        }
    }
    for (const dictFile of source) {
        if (/(?:^|\/)(?:i18n|locales?|dictionaries)\/(?:en|index)\.[cm]?[jt]s$/i.test(dictFile.path) && !ancestorVisited.has(dictFile.path)) {
            ancestorVisited.add(dictFile.path);
            appShell.push(dictFile.path);
        }
    }

    const order=[...queue,...ancestors,...appShell,...source.filter(file=>/route|controller|schema|\.prisma$|\.sql$|package\.json$|system-test\.json$/.test(file.path)).map(file=>file.path),...files.keys()];
    const sourceCode=[], seen=new Set(), omittedFiles=new Set(context.omittedFiles || []);
    let characters=0;
    for(const name of order) {
        if(seen.has(name))continue;seen.add(name);
        const file=files.get(name);if(!file)continue;
        if(characters+file.content.length>maxCharacters){omittedFiles.add(name);continue;}
        characters+=file.content.length;sourceCode.push(file);
    }
    return {sourceCode,omittedFiles:[...omittedFiles],instruction:JSON.stringify({...request,gaps:selectedGaps}),selectedGapCount:selectedGaps.length,sourceCharacters:characters};
};

export const buildBudgetedTestPrompt = ({filePath,existingCode,instruction,scenarioData,context,mode}) => {
    const focused=focusTestContext(context,instruction);
    const agent={...getAgentManifest('system-test'),instruction:buildAgentInstruction('system-test',{phase:mode === 'FIX_BREAKPOINT' ? 'repair' : 'generation'})};
    const payload={agent,filePath,mode,existingCode,instruction:focused.instruction,failure:scenarioData,configuration:context.configuration,requirements:context.requirements||requestRequirements(instruction),promptVersion:SYSTEM_PROMPT_VERSION,sourceCode:focused.sourceCode,omittedFiles:focused.omittedFiles};
    const prompt=JSON.stringify(payload);
    if(prompt.length>120000) throw new Error('The test and required context exceed the AI prompt budget. Select a smaller test file.');
    return {prompt,...focused,promptCharacters:prompt.length};
};
