import fs from 'node:fs';
import path from 'node:path';
import {containedPath} from '../services/fullSystemConfig.service.js';
import {ServiceError} from './serviceError.js';

const isInsideRealRoot = (realRoot, targetReal) => {
    const rel = path.relative(realRoot, targetReal);
    return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
};

const findPnpmVirtualStorePrismaCli = (nodeModulesDir) => {
    const pnpmDir = path.join(nodeModulesDir, '.pnpm');
    if (!fs.existsSync(pnpmDir)) return null;
    try {
        for (const ent of fs.readdirSync(pnpmDir, { withFileTypes: true })) {
            if (!ent.isDirectory() || !ent.name.startsWith('prisma@')) continue;
            const cand = path.join(pnpmDir, ent.name, 'node_modules', 'prisma', 'build', 'index.js');
            if (fs.existsSync(cand)) return cand;
        }
    } catch {}
    return null;
};

export const resolveProjectPrismaCli = (directory,repositoryRoot) => {
    const absRepoRoot = path.resolve(repositoryRoot);
    const allowedRealRoots = [fs.realpathSync(absRepoRoot)];
    // CovAI collaboration-operations workspaces junction `node_modules` to the snapshot's own
    // `uploads/snapshots/<id>/.../node_modules`. Allow targets inside that snapshot node_modules root
    // while still blocking symlinks escaping into arbitrary host paths.
    const rootNm = path.join(absRepoRoot, 'node_modules');
    if (fs.existsSync(rootNm)) {
        try {
            const realRootNm = fs.realpathSync(rootNm);
            const normNm = realRootNm.replace(/\\/g, '/');
            if (isInsideRealRoot(allowedRealRoots[0], realRootNm) || normNm.includes('/uploads/snapshots/')) {
                allowedRealRoots.push(realRootNm);
            }
        } catch {}
    }

    let current=containedPath(repositoryRoot,path.relative(repositoryRoot,directory));
    while(true) {
        // Prisma 6 declares a bin entry without a package main. Resolving the
        // module name as JavaScript incorrectly reports an installed CLI absent.
        const directCli = path.join(current,'node_modules/prisma/build/index.js');
        const cli = fs.existsSync(directCli)
            ? directCli
            : findPnpmVirtualStorePrismaCli(path.join(current, 'node_modules'));
        if (cli && fs.existsSync(cli)) {
            const realCli = fs.realpathSync(cli);
            if (!allowedRealRoots.some((root) => isInsideRealRoot(root, realCli))) {
                throw new ServiceError('System configuration symlink escapes the snapshot', 422);
            }
            return isInsideRealRoot(allowedRealRoots[0], realCli) ? realCli : cli;
        }
        if(current===absRepoRoot)break;
        const parent=path.dirname(current);if(parent===current)break;
        current=containedPath(repositoryRoot,path.relative(repositoryRoot,parent));
    }
    throw new ServiceError('Prisma CLI is missing. Add prisma to the application dependencies or devDependencies.',422);
};
