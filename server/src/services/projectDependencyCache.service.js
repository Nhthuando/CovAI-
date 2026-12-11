import fs from 'node:fs/promises';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);

const context = new AsyncLocalStorage();
export const currentDependencyCache = () => context.getStore();
export const registerDependencyWorkspace = root => context.getStore()?.workspaces.add(path.resolve(root));
export const isDependencyWorkspace = directory => [...(context.getStore()?.workspaces || [])].some(root => {
    const relative=path.relative(root,path.resolve(directory));
    return relative !== '..' && !relative.startsWith('..'+path.sep) && !path.isAbsolute(relative);
});
// Job-local immutable templates, copied into each independent execution. Never
// share live node_modules, generated Prisma clients, databases, or app state.
export const withProjectDependencyCache = async work => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'covai-job-dependencies-'));
    try { return await context.run({ root, entries: new Map(), workspaces:new Set() }, work); }
    finally {
        const relative = path.relative(os.tmpdir(), root);
        if (!relative.startsWith('covai-job-dependencies-') || relative.includes(path.sep)) throw new Error('Invalid dependency cache cleanup path');
        await fs.rm(root, { recursive: true, force: true, maxRetries:15, retryDelay:200 }).catch(() => {});
    }
};
const lifecycleScript = /^(?:preinstall|install|postinstall|prepublish|preprepare|prepare|postprepare)$/;
const localSpec = /^(?:file:|link:|workspace:|\.\.?[\\/])/;
const isCacheSafePackage = pkg => !Object.keys(pkg.scripts || {}).some(key => lifecycleScript.test(key))
    && !Object.values({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies }).some(value => localSpec.test(String(value)));

const readJson = file => {
    try { return JSON.parse(readFileSync(file, 'utf8')); }
    catch (error) {
        console.warn(`[Dependency cache] Could not read ${file}: ${error.message}`);
        return null;
    }
};

// Resolve npm workspace globs for the simple forms only: literal directories and
// a trailing "/*". Returns null when any pattern is unsupported or unresolved,
// which keeps the project ineligible for caching.
export const resolveNpmWorkspaces = (root, pkg) => {
    const raw = pkg.workspaces;
    const patterns = Array.isArray(raw) ? raw : Array.isArray(raw?.packages) ? raw.packages : null;
    if (!patterns?.length) return null;
    const directories = [];
    for (const pattern of patterns) {
        if (typeof pattern !== 'string') return null;
        const clean = pattern.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
        if (!clean || clean.startsWith('/') || clean.split('/').includes('..') || /[!?[\]{}()]/.test(clean)) return null;
        const wildcard = clean.endsWith('/*');
        const base = wildcard ? clean.slice(0, -2) : clean;
        if (base.includes('*')) return null;
        try {
            if (wildcard) {
                const parent = path.join(root, base);
                for (const entry of readdirSync(parent, { withFileTypes:true })) {
                    if (entry.isDirectory() && entry.name !== 'node_modules' && existsSync(path.join(parent, entry.name, 'package.json'))) directories.push(path.join(parent, entry.name));
                }
            } else {
                const directory = path.join(root, base);
                if (!existsSync(path.join(directory, 'package.json'))) return null;
                directories.push(directory);
            }
        } catch (error) {
            console.warn(`[Dependency cache] Could not resolve workspace pattern "${pattern}": ${error.message}`);
            return null;
        }
    }
    const unique = [...new Set(directories.map(directory => path.resolve(directory)))];
    const result = [];
    for (const directory of unique) {
        const manifest = readJson(path.join(directory, 'package.json'));
        if (!manifest) return null;
        result.push({ directory, manifest, name:typeof manifest.name === 'string' && manifest.name ? manifest.name : path.basename(directory) });
    }
    return result.length ? result : null;
};

export const canCacheProjectDependencies = plan => {
    if (plan.manager !== 'npm' || plan.installRoot !== plan.directory || !isCacheSafePackage(plan.pkg)) return false;
    if (!plan.pkg.workspaces) return true;
    const workspaces = resolveNpmWorkspaces(plan.installRoot, plan.pkg);
    return Boolean(workspaces) && workspaces.every(workspace => isCacheSafePackage(workspace.manifest));
};

// node_modules/<name> entries (scoped names included) that npm created as
// links to workspace directories. Junctions store absolute paths, so they must
// never be copied; they are recreated against the current root on restore.
export const workspaceLinkNames = (plan, modules) => {
    if (!plan.pkg.workspaces) return [];
    const workspaces = resolveNpmWorkspaces(plan.installRoot, plan.pkg) || [];
    return workspaces.map(workspace => workspace.name).filter(name => {
        try { return lstatSync(path.join(modules, ...name.split('/'))).isSymbolicLink(); }
        catch (error) {
            if (error.code !== 'ENOENT') console.warn(`[Dependency cache] Could not inspect workspace link ${name}: ${error.message}`);
            return false;
        }
    });
};

// A workspace's own node_modules (npm puts conflicting versions there) lives
// outside the cached root node_modules. Decision: decline caching when any
// workspace has real content there (tool caches are ignored).
export const hasNestedWorkspaceModules = plan => {
    if (!plan.pkg.workspaces) return false;
    const workspaces = resolveNpmWorkspaces(plan.installRoot, plan.pkg);
    if (!workspaces) return true;
    return workspaces.some(({ directory }) => {
        try { return readdirSync(path.join(directory, 'node_modules')).some(name => !['.vite', '.cache', '.prisma'].includes(name)); }
        catch (error) {
            if (error.code === 'ENOENT') return false;
            console.warn(`[Dependency cache] Could not inspect nested modules in ${directory}: ${error.message}`);
            return true;
        }
    });
};

export const recreateWorkspaceLinks = plan => {
    if (!plan.pkg.workspaces) return;
    const workspaces = resolveNpmWorkspaces(plan.installRoot, plan.pkg);
    if (!workspaces) throw new Error('Workspace links could not be recreated');
    const modules = path.join(plan.installRoot, 'node_modules');
    for (const { directory, name } of workspaces) {
        const link = path.join(modules, ...name.split('/'));
        mkdirSync(path.dirname(link), { recursive:true });
        rmSync(link, { recursive:true, force:true });
        if (process.platform === 'win32') symlinkSync(directory, link, 'junction');
        else symlinkSync(path.relative(path.dirname(link), directory), link, 'dir');
    }
};

export const copyDependencyTree = async (source, target, excluded = []) => {
    const excludedPaths = excluded.map(name => path.join(source, name));
    if (process.platform === 'win32') {
        // Windows' native parallel copier avoids serial per-file metadata calls
        // through Node on large dependency trees. Codes 0-7 are success states.
        try {
            await exec('robocopy.exe',[source,target,'/E','/COPY:DAT','/DCOPY:DAT','/R:1','/W:1','/MT:8','/SL','/NFL','/NDL','/NJH','/NJS','/NP',...(excludedPaths.length ? ['/XD',...excludedPaths] : [])],{windowsHide:true,timeout:180000,maxBuffer:1024*1024});
            return;
        } catch (error) {
            if (Number.isInteger(error.code) && error.code >= 0 && error.code < 8) return;
            if (error.code !== 'ENOENT') throw new Error('Prepared dependency copy failed');
        }
    }
    await fs.cp(source, target, {
        recursive: true, verbatimSymlinks: true,
        filter: file => !excludedPaths.includes(file),
    });
};

const defaultPersistentRoot = fileURLToPath(new URL('../../.covai-temp/dependency-cache/', import.meta.url));
const lockfileNames = ['package-lock.json', 'npm-shrinkwrap.json'];
const recentUseMs = 10 * 60 * 1000;

export const readDependencyLocks = root => lockfileNames.flatMap(name => {
    try { return [[name, readFileSync(path.join(root, name))]]; }
    catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
    }
});

const realPathWithMissingParents = directory => {
    try { return realpathSync(directory); }
    catch (error) {
        const parent = path.dirname(directory);
        if (error.code !== 'ENOENT' || parent === directory) throw error;
        return path.join(realPathWithMissingParents(parent), path.basename(directory));
    }
};

export const persistentDependencyCacheRoot = repositoryRoot => {
    if (process.env.COVAI_DEPENDENCY_CACHE === 'off') return null;
    const root = realPathWithMissingParents(path.resolve(process.env.COVAI_DEPENDENCY_CACHE_DIR || defaultPersistentRoot));
    const relative = path.relative(realpathSync(repositoryRoot), root);
    if (relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))) return null;
    return root;
};

const warnRemoval = error => console.warn('Could not remove a persistent dependency cache directory.', error);
const removeDirectory = directory => fs.rm(directory, { recursive:true, force:true, maxRetries:5, retryDelay:100 }).catch(warnRemoval);

// Detach the entry before asynchronous cleanup so a writer can publish a
// replacement while the old directory is being removed.
const detachEntry = entry => {
    const detached = `${entry}.tmp-${randomUUID()}`;
    try { renameSync(entry, detached); }
    catch (error) {
        if (error.code !== 'ENOENT') warnRemoval(error);
        return;
    }
    return removeDirectory(detached);
};

const readMetadata = entry => {
    try { return JSON.parse(readFileSync(path.join(entry, 'meta.json'), 'utf8')); }
    catch (error) {
        if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
        throw error;
    }
};

export const readPersistentDependencyEntry = async (root, key) => {
    const entry = path.join(root, key);
    if (!existsSync(entry)) return null;
    const metadata = readMetadata(entry);
    if (!metadata) {
        await detachEntry(entry);
        return null;
    }
    const locks = readDependencyLocks(path.join(entry, 'locks'));
    const updated = path.join(entry, `meta-${randomUUID()}.tmp`);
    try {
        writeFileSync(updated, JSON.stringify({ ...metadata, lastUsedAt:new Date().toISOString() }));
        renameSync(updated, path.join(entry, 'meta.json'));
    } finally {
        try { rmSync(updated, { force:true }); }
        catch (error) { warnRemoval(error); }
    }
    return { directory:path.join(entry, 'node_modules'), locks, entry, createdAt:metadata.createdAt };
};

export const discardPersistentDependencyEntry = async cached => {
    try {
        if (readMetadata(cached.entry)?.createdAt === cached.createdAt) await detachEntry(cached.entry);
    } catch (error) { warnRemoval(error); }
};

const evictPersistentDependencyEntries = async root => {
    const configured = process.env.COVAI_DEPENDENCY_CACHE_MAX_ENTRIES;
    const parsed = Number(configured);
    const limit = configured?.trim() && Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 16;
    const removals = [];
    const entries = [];
    for (const name of readdirSync(root)) {
        if (!/^[a-f0-9]{64}$/.test(name)) continue;
        const entry = path.join(root, name);
        const metadata = readMetadata(entry);
        if (!metadata) {
            removals.push(detachEntry(entry));
            continue;
        }
        const timestamp = metadata.lastUsedAt;
        entries.push({ entry, lastUsedAt:(typeof timestamp === 'number' ? timestamp : Date.parse(timestamp)) || 0 });
    }
    entries.sort((a, b) => b.lastUsedAt - a.lastUsedAt);
    const cutoff = Date.now() - recentUseMs;
    for (const { entry, lastUsedAt } of entries.slice(limit)) {
        if (lastUsedAt < cutoff) removals.push(detachEntry(entry));
    }
    await Promise.all(removals);
};

export const savePersistentDependencyEntry = async (root, key, modules, locks, excluded = []) => {
    const entry = path.join(root, key);
    if (readMetadata(entry)) {
        await evictPersistentDependencyEntries(root);
        return;
    }
    if (existsSync(entry) && !readMetadata(entry)) await detachEntry(entry);
    const temporary = `${entry}.tmp-${randomUUID()}`;
    try {
        await fs.mkdir(path.join(temporary, 'locks'), { recursive:true });
        const target = path.join(temporary, 'node_modules');
        await copyDependencyTree(modules, target, ['.vite', '.cache', '.prisma', ...excluded]);
        for (const [name, content] of locks) await fs.writeFile(path.join(temporary, 'locks', name), content);
        const files = await fs.readdir(target, { recursive:true, withFileTypes:true });
        const sizeHintFiles = files.filter(file => file.isFile()).length;
        const now = new Date().toISOString();
        await fs.writeFile(path.join(temporary, 'meta.json'), JSON.stringify({ createdAt:now, lastUsedAt:now, sizeHintFiles }));
        try { await fs.rename(temporary, entry); }
        catch (error) {
            if (!readMetadata(entry)) throw error;
        }
    } finally { await removeDirectory(temporary); }
    await evictPersistentDependencyEntries(root);
};
