import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runtimeIgnoredDirectories } from './projectRuntimePlan.service.js';

const DEFAULT_BASE = fileURLToPath(new URL('../../.covai-temp/warm-aut', import.meta.url));
const OWNER_FILE = '.covai-owner.json';
const MAX_KEPT_WORKSPACES = 4;
const RUNTIME_DIRECTORY = '.covai-system-test';
const DEPENDENCY_RECEIPT = 'runtime-dependencies.json';
const TEST_FILE = /\.(?:test|spec|cy)\.[cm]?[jt]sx?$|(?:^|\/)(?:playwright|cypress|jest|vitest)\.config\./i;

const isCopied = source => {
    const name = path.basename(source);
    if (name === 'node_modules' || name === '.git' || runtimeIgnoredDirectories.has(name)) return false;
    return !fs.lstatSync(source).isSymbolicLink();
};

/**
 * Digest of the application source that decides what a running app serves. Test files
 * are left out: adding a generated test must not restart the application.
 */
export const applicationSourceFingerprint = root => {
    const hash = crypto.createHash('sha256');
    const visit = directory => {
        const entries = fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1);
        for (const entry of entries) {
            const file = path.join(directory, entry.name);
            const relative = path.relative(root, file).replaceAll('\\', '/');
            if (TEST_FILE.test(relative) || !isCopied(file)) continue;
            if (entry.isDirectory()) visit(file);
            else if (entry.isFile()) hash.update(`${relative}\0`).update(fs.readFileSync(file)).update('\0');
        }
    };
    visit(root);
    return hash.digest('hex');
};

const isProcessAlive = pid => {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return error.code === 'EPERM';
    }
};

const isOwnedByAnotherProcess = directory => {
    try {
        const { pid } = JSON.parse(fs.readFileSync(path.join(directory, OWNER_FILE), 'utf8'));
        return pid !== process.pid && isProcessAlive(pid);
    } catch (error) {
        if (error.code !== 'ENOENT') console.warn(`[warmAutWorkspace] Could not read the owner of ${directory}: ${error.message}`);
        return false;
    }
};

const remove = target => fs.rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });

// Drop what the previous run left. Installed packages stay, with the bundler caches inside
// them (node_modules/.cache, node_modules/.vite), and so does the dependency receipt.
const removeLeftovers = (source, target) => {
    for (const entry of fs.readdirSync(target, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === OWNER_FILE) continue;
        const from = path.join(source, entry.name);
        const to = path.join(target, entry.name);
        if (entry.name === RUNTIME_DIRECTORY) {
            for (const name of fs.readdirSync(to)) if (name !== DEPENDENCY_RECEIPT) remove(path.join(to, name));
            continue;
        }
        const original = fs.lstatSync(from, { throwIfNoEntry: false });
        if (entry.isDirectory() && original?.isDirectory()) removeLeftovers(from, to);
        else if (!original || entry.isDirectory() !== original.isDirectory() || entry.isSymbolicLink()) remove(to);
    }
};

// Files with the same content are left alone: bundlers compare modification times to
// decide which modules to compile again.
const copySources = (source, target) => {
    fs.mkdirSync(target, { recursive: true });
    for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
        const from = path.join(source, entry.name);
        const to = path.join(target, entry.name);
        if (!isCopied(from)) continue;
        if (entry.isDirectory()) copySources(from, to);
        else if (entry.isFile()) {
            const existing = fs.statSync(to, { throwIfNoEntry: false });
            if (existing && existing.size === fs.statSync(from).size && fs.readFileSync(to).equals(fs.readFileSync(from))) continue;
            fs.copyFileSync(from, to);
        }
    }
};

const removeOldWorkspaces = (base, current, isInUse) => {
    const others = fs.readdirSync(base, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && entry.name !== current && !isInUse(path.join(base, entry.name)))
        .map(entry => ({ directory: path.join(base, entry.name), usedAt: fs.statSync(path.join(base, entry.name)).mtimeMs }))
        .filter(({ directory }) => !isOwnedByAnotherProcess(directory))
        .sort((a, b) => b.usedAt - a.usedAt);
    for (const { directory } of others.slice(MAX_KEPT_WORKSPACES - 1)) {
        fs.rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }, error => {
            if (error) console.warn(`[warmAutWorkspace] Could not remove ${directory}: ${error.message}`);
        });
    }
};

/**
 * Copy the application into a directory whose path stays the same for a snapshot, so
 * installed packages and bundler caches (which store absolute paths) survive between runs.
 * Returns null when another CovAI process is using that directory.
 */
export const prepareWarmAutWorkspace = ({ sourceRoot, key, base = DEFAULT_BASE, isInUse = () => false }) => {
    const warmRoot = path.join(base, key);
    if (isOwnedByAnotherProcess(warmRoot)) return null;
    fs.mkdirSync(warmRoot, { recursive: true });
    fs.writeFileSync(path.join(warmRoot, OWNER_FILE), JSON.stringify({ pid: process.pid }));
    removeLeftovers(sourceRoot, warmRoot);
    copySources(sourceRoot, warmRoot);
    const now = new Date();
    fs.utimesSync(warmRoot, now, now);
    removeOldWorkspaces(base, key, isInUse);
    return warmRoot;
};
