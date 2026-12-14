import fs from 'node:fs';
import crypto from 'node:crypto';
import {
    currentDependencyCache, canCacheProjectDependencies, copyDependencyTree, isDependencyWorkspace,
    persistentDependencyCacheRoot, readPersistentDependencyEntry, discardPersistentDependencyEntry,
    savePersistentDependencyEntry, readDependencyLocks, recreateWorkspaceLinks, workspaceLinkNames, hasNestedWorkspaceModules,
} from './projectDependencyCache.service.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dockerRunner } from './dockerRunner.service.js';
import { addJobLog } from './job.service.js';
import { resolvePackageRuntime, runtimeDependencyFingerprint } from './projectRuntimePlan.service.js';
import { ServiceError } from '../utils/serviceError.js';

const pending=new Map();
const tooling=['vite','next','react-scripts','@vue/cli-service','astro','nuxt','@angular/cli','webpack-dev-server','parcel','tsx','ts-node','nodemon','express','fastify','koa'];
export const redactRuntimeOutput = (output,env={}) => {
    let text=String(output || '').replace(/\x1b\[[0-9;]*m/g,'');
    for(const [key,value] of Object.entries({...process.env,...env}))if(value&&/PASSWORD|SECRET|TOKEN|KEY|URL/i.test(key))text=text.replaceAll(value,'[redacted]');
    return text.replace(/(?:mysql|postgres(?:ql)?|mongodb(?:\+srv)?):\/\/[^\s'"`]+/gi,'[redacted connection URL]').slice(-2000);
};
const covaiServerModulesRoot = (() => {
    const dir = path.resolve(fileURLToPath(new URL('../../node_modules', import.meta.url)));
    try { return fs.realpathSync(dir); } catch { return dir; }
})();
const covaiRepoModulesRoot = (() => {
    const dir = path.resolve(fileURLToPath(new URL('../../../node_modules', import.meta.url)));
    try { return fs.realpathSync(dir); } catch { return dir; }
})();
const isInsideDir = (parent, target) => {
    const rel = path.relative(parent, target);
    return rel === '' || (Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel));
};

// Find an installed package the way Node's node_modules lookup does, walking from
// the app directory up to the repository/install root. Only the package manifest is
// required: CLI-only tools such as react-scripts have no importable entry point,
// so import.meta.resolve() reports them missing even after a successful install.
// The resolved package must stay inside the repository or its pnpm/bun virtual store
// and must never borrow CovAI's own node_modules.
const installedPackageDirectory = ({ name, directory, repositoryRoot, installRoot }) => {
    const rootCandidate = installRoot && !isInsideDir(path.resolve(installRoot), path.resolve(repositoryRoot))
        ? path.resolve(repositoryRoot)
        : path.resolve(installRoot || repositoryRoot);
    const root = isInsideDir(rootCandidate, path.resolve(directory)) ? rootCandidate : path.resolve(repositoryRoot);
    let realRoot = root;
    try { realRoot = fs.realpathSync(root); } catch (error) { console.warn(`[Project runtime] Could not resolve repository root ${root}: ${error.message}`); }
    for (let current = path.resolve(directory); ; current = path.dirname(current)) {
        const pkgDir = path.join(current, 'node_modules', ...name.split('/'));
        const manifest = path.join(pkgDir, 'package.json');
        if (fs.existsSync(manifest)) {
            const real = fs.realpathSync(pkgDir);
            const borrowsCovaiModules =
                isInsideDir(covaiServerModulesRoot, real) ||
                isInsideDir(covaiRepoModulesRoot, real);
            if (!borrowsCovaiModules) {
                if (isInsideDir(realRoot, real)) return real;
                try {
                    if (fs.lstatSync(pkgDir).isSymbolicLink() && /(?:^|[\\/])(?:\.pnpm|pnpm|\.bun)[\\/]/i.test(real)) {
                        return real;
                    }
                } catch { /* Ignore broken symlink inspection */ }
            }
        }
        const relativeToRoot = path.relative(root, current);
        if (!relativeToRoot || relativeToRoot.startsWith('..') || path.isAbsolute(relativeToRoot) || current === path.dirname(current)) return null;
    }
};
export const verifyRuntimeTooling = async plan => {
    const declared={...plan.pkg.dependencies,...plan.pkg.devDependencies};
    const required=tooling.filter(name=>declared[name]);
    if(!required.length)return;
    const missing=required.filter(name=>!installedPackageDirectory({name,directory:plan.directory,repositoryRoot:plan.repositoryRoot||plan.directory,installRoot:plan.installRoot}));
    if(missing.length){const failure=new ServiceError(`Application dependencies are incomplete: ${missing.join(', ')}. Local runtime packages could not be resolved after installation.`,422);failure.code='AUT_DEPENDENCY_MISSING';throw failure;}
};
const log=async(jobId,level,message)=>{if(jobId)await addJobLog(jobId,level,`[Project runtime] ${message}`);};
export const prepareProjectDependencies = async ({directory,repositoryRoot=directory,jobId,signal,env={},dependencies={}}) => {
    const plan=resolvePackageRuntime({directory,repositoryRoot});
    const previous=pending.get(plan.installRoot);
    const task=(async()=>{
        // A failed/canceled preparation must not poison another caller queued
        // for the same install root. That caller has its own env and signal.
        if(previous)await previous.catch(()=>{});
        if(signal?.aborted)throw new ServiceError('Dependency preparation canceled',409);
        const stamp=path.join(plan.installRoot,'.covai-system-test','runtime-dependencies.json');
        const fingerprint=runtimeDependencyFingerprint(plan.installRoot);
        const manifestFingerprint=runtimeDependencyFingerprint(plan.installRoot,{includeLocks:false});
        const verify=dependencies.verify || verifyRuntimeTooling;
        try {
            const stored=JSON.parse(fs.readFileSync(stamp,'utf8'));
            if(stored.fingerprint===fingerprint) {await verify(plan);return plan;}
        } catch { /* A missing/invalid receipt or incomplete install is reconciled. */ }
        const cache = currentDependencyCache();
        const eligible = canCacheProjectDependencies(plan);
        const keyInput = `${path.relative(repositoryRoot,plan.installRoot)}:${fingerprint}`;
        const cacheKey = crypto.createHash('sha256').update(keyInput).digest('hex');
        const cached = eligible && cache?.entries.get(cacheKey);
        const modules = path.join(plan.installRoot, 'node_modules');
        const removeModules = () => fs.rmSync(modules,{recursive:true,force:true,maxRetries:5,retryDelay:100});
        const restoreTemplate = async template => {
            if (fs.existsSync(modules)) removeModules();
            await copyDependencyTree(template.directory, modules);
            recreateWorkspaceLinks(plan);
            for (const [name, content] of template.locks) fs.writeFileSync(path.join(plan.installRoot, name), content);
            await verify(plan);
            fs.mkdirSync(path.dirname(stamp), {recursive:true});
            fs.writeFileSync(stamp, JSON.stringify({fingerprint:runtimeDependencyFingerprint(plan.installRoot)}));
        };
        // Managed runner preparation can create partial node_modules before AUT
        // setup. Replace it only inside a registered disposable execution copy;
        // never overlay packages or delete dependencies in an imported project.
        const canReplaceModules = () => !fs.existsSync(modules) || isDependencyWorkspace(modules);
        if (cached && canReplaceModules()) {
            try {
                await restoreTemplate(cached);
                await log(jobId,'INFO','Reused prepared dependencies in a fresh execution copy (job-local cache).');
                return plan;
            } catch {
                // This directory was absent before our copy, so only our partial
                // output is removed. The ordinary install remains authoritative.
                removeModules();
                cache.entries.delete(cacheKey);
                await log(jobId,'WARN','Prepared dependency reuse was unavailable; installing normally.');
            }
        }
        let persistentRoot;
        let persistentEntry;
        const persistentKey = crypto.createHash('sha256')
            .update(`${keyInput}:${process.versions.node}:${process.platform}:${process.arch}`).digest('hex');
        try {
            if (eligible) persistentRoot = persistentDependencyCacheRoot(repositoryRoot);
            if (persistentRoot && canReplaceModules()) persistentEntry = await readPersistentDependencyEntry(persistentRoot, persistentKey);
        } catch {
            await log(jobId,'WARN','Persistent dependency cache lookup was unavailable; installing normally.');
        }
        if (persistentEntry) {
            const originalLocks = new Map(readDependencyLocks(plan.installRoot));
            let restored = false;
            try {
                await restoreTemplate(persistentEntry);
                restored = true;
            } catch {
                await discardPersistentDependencyEntry(persistentEntry);
                removeModules();
                for (const [name] of persistentEntry.locks) {
                    const file = path.join(plan.installRoot, name);
                    if (originalLocks.has(name)) fs.writeFileSync(file, originalLocks.get(name));
                    else fs.rmSync(file, {force:true});
                }
                await log(jobId,'WARN','Persistent dependency reuse was unavailable; installing normally.');
            }
            if (restored) {
                await log(jobId,'INFO','Reused cached dependencies (persistent cache).');
                return plan;
            }
        }
        await log(jobId,'INFO',`Preparing ${plan.manager}${plan.version?'@'+plan.version:''} dependencies (${path.relative(repositoryRoot,plan.installRoot).replaceAll('\\','/') || '.'}); dev and optional runtime packages included.`);
        const run=dependencies.run || dockerRunner.run;
        const options={snapshotPath:plan.installRoot,jobId,forceHost:true,isolatedEnv:true,timeoutMs:600000,signal,
            // MONGOMS_DISABLE_POSTINSTALL: mongodb-memory-server downloads a MongoDB binary (~1 min) at install time;
            // CovAI provides the database, and the package still downloads lazily if an app really starts one.
            env:{MONGOMS_DISABLE_POSTINSTALL:'1',...env,...plan.env,PATH:process.env.PATH || '',NODE_OPTIONS:'',...(plan.manager==='npm'?{npm_config_yes:'true'}:{})}};
        let result=await run({...options,command:plan.install});
        if(!result.success && plan.repairInstall && /EUSAGE|ERR_PNPM_OUTDATED_LOCKFILE|Cannot install with ["']?frozen-lockfile["']?|package\.json.*(?:in sync|lock)|Missing:.*from lock file|Invalid:.*lock file/i.test((result.stderr || '')+(result.stdout || ''))) {
            await log(jobId,'WARN','Lockfile does not match the manifest. Resolving it once in the execution copy; original project files remain unchanged.');
            result=await run({...options,command:plan.repairInstall});
        }
        if(signal?.aborted)throw new ServiceError('Dependency preparation canceled',409);
        if(!result.success) {
            const detail=redactRuntimeOutput(result.stderr || result.stdout || 'No installation output',env);
            const failure=new ServiceError(`Application dependency installation failed (${plan.manager}, exit ${result.exitCode ?? 'unknown'}). ${detail}`,422);
            failure.code='AUT_DEPENDENCY_INSTALL_FAILED';throw failure;
        }
        try {
            await verify(plan);
        } catch (verifyError) {
            if (verifyError?.code === 'AUT_DEPENDENCY_MISSING' && plan.manager === 'pnpm' && !signal?.aborted) {
                await log(jobId,'WARN','pnpm workspace package links were incomplete after initial install; forcing workspace relink once.');
                const relinkResult = await run({...options, command: `${plan.install} --force`});
                if (!relinkResult.success && plan.repairInstall) {
                    await run({...options, command: `${plan.repairInstall} --force`});
                }
                await verify(plan);
            } else {
                throw verifyError;
            }
        }
        const nestedModules = eligible && hasNestedWorkspaceModules(plan);
        if (nestedModules) await log(jobId,'INFO','Workspace packages have their own node_modules; dependency templates are not saved.');
        if (eligible && !nestedModules && (cache || persistentRoot) && fs.existsSync(modules) && runtimeDependencyFingerprint(plan.installRoot,{includeLocks:false}) === manifestFingerprint) {
            const linkNames = workspaceLinkNames(plan, modules);
            if (cache && !cache.entries.has(cacheKey)) {
                const target = path.join(cache.root, cacheKey);
                try {
                    await copyDependencyTree(modules, target, linkNames);
                    cache.entries.set(cacheKey, {directory:target,locks:readDependencyLocks(plan.installRoot)});
                } catch { await log(jobId,'WARN','Dependency template preparation was unavailable; future runs will install normally.'); }
            }
            if (persistentRoot) {
                try {
                    await savePersistentDependencyEntry(persistentRoot, persistentKey, modules, readDependencyLocks(plan.installRoot), linkNames);
                } catch { await log(jobId,'WARN','Persistent dependency template preparation was unavailable.'); }
            }
        }
        fs.mkdirSync(path.dirname(stamp),{recursive:true});
        fs.writeFileSync(stamp,JSON.stringify({fingerprint:runtimeDependencyFingerprint(plan.installRoot),manager:plan.manager,version:plan.version || null,node:process.versions.node}));
        return plan;
    })();
    pending.set(plan.installRoot,task);
    try{return await task;}finally{if(pending.get(plan.installRoot)===task)pending.delete(plan.installRoot);}
};
