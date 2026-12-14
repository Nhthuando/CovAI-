import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { prepareFullSystemPackage, readAssessmentTestEnvironment } from './fullSystemRuntime.service.js';
import { prepareProjectDependencies } from './projectDependencies.service.js';
import { spawn } from 'node:child_process';
import { startAutServer, stopAutServer, runSeedDataIfPresent } from './autLifecycle.service.js';
import { applicationSourceFingerprint, prepareWarmAutWorkspace } from './warmAutWorkspace.service.js';
import { ServiceError } from '../utils/serviceError.js';
import { redactDeep, redactSystemTestSecrets } from './systemTestSecrets.service.js';

import { containedPath } from './fullSystemConfig.service.js';
import { ensureFullSystemSetup, inspectSystemPackageSource } from './fullSystemSetup.service.js';
import { validateStartupEnvironment, buildAutomaticTestEnvironment, managedEnvironmentNames } from './fullSystemEnvironment.service.js';
import {readEnvironmentSources} from '../utils/environmentSources.js';
import {warmFrontend} from '../utils/frontendWarmup.js';
import {isLiveDatabaseReady, provisionSystemResources} from './systemRuntimeResources.service.js';
import {reserveSystemPorts} from './systemRuntimePorts.service.js';
import { startSystemStaticFrontend } from './systemStaticFrontend.service.js';
export { containedPath, readFullSystemConfig } from './fullSystemConfig.service.js';

const writeSql = (container, engine, password, sql) => new Promise((resolve,reject) => {
  const args = engine === 'mysql'
    ? ['exec','-i','-e',`MYSQL_PWD=${password}`,container,'mysql','-ucovai','covai_test']
    : ['exec','-i','-e',`PGPASSWORD=${password}`,container,'psql','-U','covai','-d','covai_test','-v','ON_ERROR_STOP=1'];
  const child = spawn('docker',args,{windowsHide:true,stdio:['pipe','ignore','pipe']});
  let error='';
  child.stderr.on('data',chunk => {error += chunk.toString();});
  child.once('error',reject);
  child.stdin.on('error',() => {});
  child.stdin.end(sql);
  const timer = setTimeout(() => {child.kill();reject(new ServiceError('Test database initialization timed out',408));},30000);
  child.once('close',code => {clearTimeout(timer);code === 0 ? resolve() : reject(new ServiceError(`Test database initialization failed: ${redactSystemTestSecrets(error).replaceAll(password,'[redacted]')}`,422));});
});

const WARM_AUT_POOL = new Map();
const WARM_AUT_MAX_ENTRIES = 2;
const WARM_AUT_IDLE_TTL_MS = Number(process.env.COVAI_WARM_AUT_TTL_MS || 5 * 60 * 1000);

const probeWarmHttpHealth = (port, pathName = '/', timeoutMs = 1500) => new Promise((resolve) => {
  let timer;
  const finish = (result) => { clearTimeout(timer); resolve(result); };
  const req = http.get({ host: '127.0.0.1', port, path: pathName, timeout: timeoutMs }, (res) => {
    res.resume();
    const status = res.statusCode || 200;
    finish({ healthy: status >= 200 && status < 500, status });
  });
  timer = setTimeout(() => { req.destroy(); finish({ healthy: false, status: 0 }); }, timeoutMs);
  timer.unref?.();
  req.once('timeout', () => { req.destroy(); finish({ healthy: false, status: 0 }); });
  req.once('error', () => finish({ healthy: false, status: 0 }));
});

const callMockDbControl = (port, action) => new Promise((resolve) => {
  const req = http.get({ host: '127.0.0.1', port, path: `/__covai_mock_db/${action}`, timeout: 1500 }, (res) => {
    res.resume();
    resolve(res.statusCode === 200);
  });
  req.once('timeout', () => { req.destroy(); resolve(false); });
  req.once('error', () => resolve(false));
});

const evictWarmAutEntry = async (key) => {
  const entry = WARM_AUT_POOL.get(key);
  if (!entry) return;
  WARM_AUT_POOL.delete(key);
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  try { await entry.realCleanup(); } catch (err) {
    console.warn(`[fullSystemLifecycle] Warm AUT eviction cleanup failed (${key}):`, err?.message || err);
  }
};

const cleanupAllWarmAuts = () => {
  for (const [key, entry] of WARM_AUT_POOL.entries()) {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    WARM_AUT_POOL.delete(key);
    void entry.realCleanup().catch(() => {});
  }
};
process.once('exit', cleanupAllWarmAuts);
process.once('SIGINT', cleanupAllWarmAuts);
process.once('SIGTERM', cleanupAllWarmAuts);

/**
 * Start the app on a real isolated database when possible. A database that cannot start or take
 * the schema here must not block the run, so that case continues on the built-in emulation.
 */
export const startFullSystem = async (options) => {
  try {
    return await startSystem(options);
  } catch (error) {
    if (!error.liveDatabaseFailed || options.signal?.aborted) throw error;
    console.warn(`[fullSystemLifecycle] The isolated database was not usable; continuing with the emulated one: ${error.message}`);
    await options.onProgress?.(26, 'The isolated database was not usable here; continuing with the emulated database');
    return startSystem({ ...options, emulateDatabase: true });
  }
};

import { parse } from '@babel/parser';
import _traverse from '@babel/traverse';
const traverse = _traverse.default || _traverse;

const PLAYWRIGHT_CONFIG_NAMES = [
  'playwright.config.mjs',
  'playwright.config.ts',
  'playwright.config.js',
  'playwright.config.cjs',
  'playwright.config.mts',
];

const MANAGED_OR_SENSITIVE_PW_ENV_RE =
  /^(?:PORT|HOST|HOSTNAME|DATABASE_URL|DIRECT_URL|REDIS_URL|MONGODB_URI|MONGO_URL|NODE_OPTIONS|PATH)$/i;

/**
 * Extracts literal test-mode environment flags declared inside a project's own
 * `playwright.config.*` `webServer` configuration (e.g. mock OAuth/payment toggles,
 * callback URLs, cookie flags) and rewrites any static local server origins to CovAI's
 * isolated `backendUrl` / `frontendUrl`. User `.env.test` values always take precedence.
 */
export const extractPlaywrightWebServerEnv = (rootDir, { backendUrl, frontendUrl } = {}) => {
  if (!rootDir || !fs.existsSync(rootDir)) return { backend: {}, frontend: {} };
  const cfgName = PLAYWRIGHT_CONFIG_NAMES.find((name) => fs.existsSync(path.join(rootDir, name)));
  if (!cfgName) return { backend: {}, frontend: {} };

  let ast;
  try {
    const raw = fs.readFileSync(path.join(rootDir, cfgName), 'utf8');
    ast = parse(raw, { sourceType: 'unambiguous', plugins: ['typescript', 'jsx'] });
  } catch {
    return { backend: {}, frontend: {} };
  }

  const topConsts = new Map();
  for (const stmt of ast.program?.body || []) {
    if (stmt.type !== 'VariableDeclaration') continue;
    for (const decl of stmt.declarations || []) {
      if (decl.id?.type === 'Identifier' && decl.init?.type === 'StringLiteral') {
        topConsts.set(decl.id.name, decl.init.value);
      }
    }
  }

  const evalStringNode = (node) => {
    if (!node) return null;
    if (node.type === 'StringLiteral') return node.value;
    if (node.type === 'NumericLiteral' || node.type === 'BooleanLiteral') return String(node.value);
    if (node.type === 'Identifier' && topConsts.has(node.name)) return topConsts.get(node.name);
    if (node.type === 'TemplateLiteral') {
      let out = '';
      for (let i = 0; i < node.quasis.length; i++) {
        out += node.quasis[i].value.cooked ?? node.quasis[i].value.raw ?? '';
        if (i < node.expressions.length) {
          const part = evalStringNode(node.expressions[i]);
          if (part === null) return null;
          out += part;
        }
      }
      return out;
    }
    return null;
  };

  const serverBlocks = [];
  traverse(ast, {
    ObjectProperty(p) {
      const key = p.node.key?.name || p.node.key?.value;
      if (key !== 'webServer') return;
      if (p.node.value?.type === 'ObjectExpression') serverBlocks.push(p.node.value);
      else if (p.node.value?.type === 'ArrayExpression') {
        for (const el of p.node.value.elements || []) {
          if (el?.type === 'ObjectExpression') serverBlocks.push(el);
        }
      }
    },
  });
  if (serverBlocks.length === 0) return { backend: {}, frontend: {} };

  const parsedEntries = serverBlocks.map((obj) => {
    let url = null;
    let cmd = '';
    const envMap = {};
    for (const prop of obj.properties || []) {
      if (prop.type !== 'ObjectProperty') continue;
      const k = prop.key?.name || prop.key?.value;
      if (k === 'url') url = evalStringNode(prop.value);
      else if (k === 'command') cmd = evalStringNode(prop.value) || '';
      else if (k === 'env' && prop.value?.type === 'ObjectExpression') {
        for (const ep of prop.value.properties || []) {
          if (ep.type !== 'ObjectProperty') continue;
          const envKey = ep.key?.name || ep.key?.value;
          const envVal = evalStringNode(ep.value);
          if (envKey && envVal !== null && !MANAGED_OR_SENSITIVE_PW_ENV_RE.test(envKey)) {
            envMap[envKey] = envVal;
          }
        }
      }
    }
    let origin = null;
    if (url) {
      try { origin = new URL(url).origin; } catch {}
    }
    const isFrontend = /\b(?:web|client|frontend|next|vite)\b/i.test(cmd) || (!/\b(?:api|server|backend|health)\b/i.test(`${cmd} ${url || ''}`) && serverBlocks.length === 1);
    return { origin, isFrontend, envMap };
  });

  const originReplacements = [];
  for (const entry of parsedEntries) {
    if (!entry.origin) continue;
    const replacement = entry.isFrontend ? frontendUrl : backendUrl;
    if (replacement) {
      originReplacements.push([entry.origin, replacement]);
      try {
        const u = new URL(entry.origin);
        if (u.hostname === 'localhost') {
          originReplacements.push([`${u.protocol}//127.0.0.1${u.port ? `:${u.port}` : ''}`, replacement]);
        } else if (u.hostname === '127.0.0.1') {
          originReplacements.push([`${u.protocol}//localhost${u.port ? `:${u.port}` : ''}`, replacement]);
        }
      } catch {}
    }
  }

  const rewriteOrigins = (val) => {
    let next = String(val);
    for (const [from, to] of originReplacements) {
      if (from && to) next = next.split(from).join(to);
    }
    return next;
  };

  const backend = {};
  const frontend = {};
  for (const entry of parsedEntries) {
    const bucket = entry.isFrontend ? frontend : backend;
    for (const [k, v] of Object.entries(entry.envMap)) {
      bucket[k] = rewriteOrigins(v);
    }
  }
  return { backend, frontend };
};

const computeEnvironmentFingerprint = (rootDir, environmentRoot) => {
  try {
    const baseRoot = environmentRoot || rootDir;
    const dirs = ['.', 'server', 'backend', 'api', 'apps/api', 'apps/server', 'apps/backend', 'client', 'frontend', 'web', 'apps/web', 'apps/frontend', 'apps/client'];
    const entries = [];
    for (const rel of dirs) {
      const target = rel === '.' ? baseRoot : path.join(baseRoot, rel);
      if (!fs.existsSync(target)) continue;
      const env = readAssessmentTestEnvironment(target);
      for (const [k, v] of Object.entries(env).sort(([a], [b]) => a.localeCompare(b))) {
        entries.push(`${rel}:${k}=${v}`);
      }
    }
    return createHash('sha256').update(entries.join('\n')).digest('hex').slice(0, 16);
  } catch {
    return 'no-env';
  }
};

const startSystem = async ({rootDir,jobId,onProgress,measurementPreparation,signal,environmentRoot,warmPoolKey,emulateDatabase=false}) => {
  const initialRootDir = rootDir;
  const allowWarmPool = Boolean(warmPoolKey) && process.env.NODE_ENV !== 'test' && !measurementPreparation;
  // A pooled application serves the source and test secrets it was started with, so edited source or saved Setup keys need a fresh start.
  const sourceFingerprint = allowWarmPool
    ? `${applicationSourceFingerprint(rootDir)}:${computeEnvironmentFingerprint(rootDir, environmentRoot)}`
    : null;
  if (allowWarmPool && WARM_AUT_POOL.has(warmPoolKey)) {
    const entry = WARM_AUT_POOL.get(warmPoolKey);
    if (!entry.inUse) {
      if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = null; }
      const healthChecks = [probeWarmHttpHealth(entry.backendPort, entry.backendHealthPath || '/', 1500)];
      if (entry.frontendPort && entry.frontendPort !== entry.backendPort) {
        healthChecks.push(probeWarmHttpHealth(entry.frontendPort, '/', 1500));
      }
      const results = await Promise.all(healthChecks);
      if (entry.sourceFingerprint === sourceFingerprint && results.every((r) => r.healthy)) {
        if (entry.usesMockDb) {
          await callMockDbControl(entry.backendPort, 'reset');
        }
        entry.inUse = true;
        entry.lastUsedAt = Date.now();
        await onProgress?.(28, 'Reusing warm application runtime (AUT)');
        const releaseWarm = async () => {
          entry.inUse = false;
          entry.lastUsedAt = Date.now();
          entry.idleTimer = setTimeout(() => { void evictWarmAutEntry(warmPoolKey); }, WARM_AUT_IDLE_TTL_MS);
          entry.idleTimer.unref?.();
        };
        return {
          frontendPort: entry.frontendPort,
          backendUrl: entry.backendUrl,
          frontendRoot: entry.frontendRoot,
          cleanup: releaseWarm,
          egressLogPath: entry.egressLogPath,
          resetData: entry.usesMockDb ? () => callMockDbControl(entry.backendPort, 'reset') : undefined,
          reusedWarmRuntime: true,
        };
      }
      await evictWarmAutEntry(warmPoolKey);
    }
  }

  let warmRoot = null;
  // An entry that is still here is serving another run; this run uses its own job workspace.
  if (allowWarmPool && !WARM_AUT_POOL.has(warmPoolKey)) {
    // Evict oldest idle entry if pool is at capacity before starting a new warm AUT.
    if (WARM_AUT_POOL.size >= WARM_AUT_MAX_ENTRIES) {
      const oldestIdle = [...WARM_AUT_POOL.entries()].find(([, e]) => !e.inUse);
      if (oldestIdle) await evictWarmAutEntry(oldestIdle[0]);
    }
    try {
      warmRoot = prepareWarmAutWorkspace({
        sourceRoot: rootDir,
        key: warmPoolKey,
        isInUse: directory => [...WARM_AUT_POOL.values()].some(entry => entry.warmRoot === directory),
      });
      if (warmRoot) rootDir = warmRoot;
    } catch (warmErr) {
      console.warn('[fullSystemLifecycle] Warm AUT workspace prep failed; falling back to job workspace:', warmErr?.message || warmErr);
      warmRoot = null;
    }
  }

  const setup=await ensureFullSystemSetup({rootDir,onProgress});
  rootDir=setup.rootDir;
  const config=setup.config;
  const staticFrontend=config.frontend.static===true;
  const unified=config.unified && !staticFrontend;
  const original=environmentRoot || measurementPreparation?.workspace?.originalRoot || initialRootDir;
  const environment=directory=>readAssessmentTestEnvironment(containedPath(original || rootDir,directory));
  const backendDir=containedPath(rootDir,config.backend.directory),frontendDir=containedPath(rootDir,config.frontend.directory);
  const inspectPackage=directory=>{
    const inspected=inspectSystemPackageSource(directory);
    const originals=measurementPreparation?.originalSources || new Map();
    const files=inspected.files.map(file=>{const content=originals.get(path.resolve(directory,file.path));return content===undefined?file:{...file,content};});
    const known=new Set(files.map(file=>file.path));
    return {...inspected,files,environmentFiles:[...files,...readEnvironmentSources(directory,originals).filter(file=>!known.has(file.path))]};
  };
  const source=inspectPackage(backendDir);
  const ports=await reserveSystemPorts(unified?1:2);
  const backendPort=ports[0].port,frontendPort=unified?backendPort:ports[1].port;
  const backendUrl=`http://127.0.0.1:${backendPort}`,frontendUrl=`http://127.0.0.1:${frontendPort}`;
  const handles=[];
  let resources;
  let preparingLiveDatabase=false;
  // Installing packages needs no database, so it runs while the database is starting.
  const installing=[];
  const installEarly=options=>{const ready=prepareProjectDependencies({repositoryRoot:rootDir,jobId,signal,...options});installing.push(ready);ready.catch(()=>{/* The step that awaits this promise reports the failure. */});return ready;};
  const cleanup=async()=>{
    const failures=[];
    await Promise.allSettled(installing);
    for(const handle of handles.splice(0).reverse())try{
      if(handle.close) await handle.close();
      else await stopAutServer(handle.pid,handle.port,jobId);
    }catch(error){failures.push(error.message);}
    try{await resources?.cleanup();}catch(error){failures.push(error.message);}
    await Promise.all(ports.map(lease=>lease.release()));
    if(failures.length)throw new ServiceError(failures.join('; '),500);
  };
  try {
    const pwDefaults=extractPlaywrightWebServerEnv(rootDir,{backendUrl,frontendUrl});
    const mergedBackendUserEnv={...pwDefaults.backend,...environment(config.backend.directory)};
    const preliminary=buildAutomaticTestEnvironment({files:source.environmentFiles,env:mergedBackendUserEnv,port:backendPort,backendUrl,frontendUrl});
    const backendPackage=source.packages.find(pkg=>pkg.directory==='.');
    validateStartupEnvironment({files:source.files,env:preliminary,directory:config.backend.directory,scripts:backendPackage?.scripts,entryFile:config.frontendOnly?undefined:backendPackage?.entryFile,managedVariables:managedEnvironmentNames(source.files,config),preferStart:!unified});
    let frontendEnv;
    if(!unified && !staticFrontend) {
      const frontendSource=inspectPackage(frontendDir);
      const mergedFrontendUserEnv={...pwDefaults.frontend,...environment(config.frontend.directory)};
      frontendEnv=buildAutomaticTestEnvironment({files:frontendSource.environmentFiles,env:mergedFrontendUserEnv,port:frontendPort,backendUrl,frontendUrl});
      validateStartupEnvironment({files:frontendSource.files,env:frontendEnv,directory:config.frontend.directory,scripts:frontendSource.packages.find(pkg=>pkg.directory==='.')?.scripts,preferStart:false});
    }
    await onProgress?.(26,'Preparing isolated application services and automatic test environment');
    // A Prisma schema is enough to build the tables, so run the app on a real isolated database when one
    // can start here. The file-backed emulation knows no relations, ordering or constraints.
    const preferLiveDatabase=!emulateDatabase && process.env.NODE_ENV!=='test' && Boolean(config.database?.prismaSchema)
      && ['postgres','mysql'].includes(config.database.engine)
      && await isLiveDatabaseReady({engine:config.database.engine,services:config.services});
    preparingLiveDatabase=preferLiveDatabase;
    const backendInstalled=installEarly({directory:backendDir,env:preliminary});
    const frontendInstalled=frontendEnv && installEarly({directory:frontendDir,env:frontendEnv});
    resources=await provisionSystemResources({rootDir,database:config.database,services:config.services,signal,preferLiveDatabase});
    const backendEnv=buildAutomaticTestEnvironment({files:source.environmentFiles,env:preliminary,resources:resources.environment,port:backendPort,backendUrl,frontendUrl});
    // Imported env cannot opt into substituting a different database driver.
    delete backendEnv.COVAI_SQLITE_FALLBACK_PATH;
    const metadata=JSON.parse(fs.readFileSync(path.join(backendDir,'package.json'),'utf8'));
    const usesPrisma=Boolean(metadata.dependencies?.['@prisma/client'] || metadata.devDependencies?.['@prisma/client']);
    if(config.database?.prismaSchema && !usesPrisma)throw new ServiceError('Configured Prisma schema requires @prisma/client in the selected backend package',422);
    const initSql=config.database?.initSql;
    if(initSql && !usesPrisma) {
      if(config.database.engine!=='sqlite' && (resources.mode==='mock' || !resources.sqlContainer)) {
        console.warn('[fullSystemLifecycle] Skipping init SQL for the in-memory database mock:', config.database.initSql);
      } else {
        const sql=fs.readFileSync(containedPath(rootDir,initSql),'utf8');
        if(config.database.engine==='sqlite') {
          if(/\b(?:ATTACH|DETACH|VACUUM|load_extension)\b/i.test(sql))throw new ServiceError('SQLite initialization cannot access files outside its owned test database',422);
          const {DatabaseSync}=await import('node:sqlite');const db=new DatabaseSync(backendEnv.SQLITE_DB_PATH);try{db.exec(sql);}finally{db.close();}
        } else await writeSql(resources.sqlContainer,config.database.engine,backendEnv.DB_PASSWORD,sql);
      }
    }
    await onProgress?.(28,'Installing application dependencies and preparing the isolated schema');
    const backendPrepPromise = (async () => {
      await prepareFullSystemPackage({dependenciesReady:backendInstalled,directory:backendDir,repositoryRoot:rootDir,env:backendEnv,jobId,database:Boolean(config.database),signal,schemaStrategy:config.database?.schemaStrategy,prismaSchema:config.database?.prismaSchema?containedPath(rootDir,config.database.prismaSchema):undefined});
      if(config.database)await runSeedDataIfPresent({snapshotDir:backendDir,repositoryRoot:rootDir,jobId,signal,env:backendEnv,isolatedDatabase:true});
    })();
    const frontendPrepPromise = (!unified && !staticFrontend)
      ? prepareFullSystemPackage({dependenciesReady:frontendInstalled,directory:frontendDir,repositoryRoot:rootDir,env:frontendEnv,jobId,signal})
      : Promise.resolve();
    await Promise.all([backendPrepPromise, frontendPrepPromise]);
    preparingLiveDatabase=false;
    const preload=fileURLToPath(new URL('../utils/autPortOverride.cjs',import.meta.url)).replaceAll('\\','/');
    const recorder=fileURLToPath(new URL('../utils/externalCallRecorder.cjs',import.meta.url)).replaceAll('\\','/');
    const egressDir=path.join(rootDir,'.covai-system-test','egress');
    fs.mkdirSync(egressDir,{recursive:true});
    const egressLogPath=path.join(egressDir,`${randomUUID()}.jsonl`);
    fs.writeFileSync(egressLogPath,'',{flag:'wx'});
    backendEnv.COVAI_EGRESS_LOG=egressLogPath;
    backendEnv.COVAI_AUT_PORT=String(backendPort);
    const resourceNodeOptions=resources?.environment?.NODE_OPTIONS;
    const hasIpv4First=/(?:^|\s)--dns-result-order(?:=|\s+)ipv4first(?=\s|$)/.test(resourceNodeOptions);
    backendEnv.NODE_OPTIONS=[resourceNodeOptions,`--require="${preload}"`,`--require="${recorder}"`,!hasIpv4First && '--dns-result-order=ipv4first'].filter(Boolean).join(' ');
    if(measurementPreparation?.backendPreload)backendEnv.NODE_OPTIONS+=` --require="${measurementPreparation.backendPreload.replaceAll('\\','/')}"`;
    if(measurementPreparation?.frontendPreload && !measurementPreparation.tiers?.frontend?.status) {
      const fePreloadFlag = `--require="${measurementPreparation.frontendPreload.replaceAll('\\','/')}"`;
      if (frontendEnv) {
        frontendEnv.NODE_OPTIONS = [frontendEnv.NODE_OPTIONS, fePreloadFlag].filter(Boolean).join(' ');
      } else if (unified) {
        backendEnv.NODE_OPTIONS += ` ${fePreloadFlag}`;
      }
    }
    await ports[0].release();
    if(staticFrontend) {
      const backend=await startAutServer({snapshotDir:backendDir,repositoryRoot:rootDir,port:backendPort,jobId,healthPath:config.backend.healthPath,allowHttpNotFound:config.backend.readiness==='http',allowHttpClientError:config.backend.readiness==='http',requireHealthy:true,env:backendEnv,preferStart:!unified,allowNodeEntry:!config.frontendOnly,signal});
      if(!backend.started)throw new ServiceError('No application start script or server entry file (server.js, app.js, index.js) was found.',422);
      handles.push(backend);
      await ports[1].release();
      handles.push(await startSystemStaticFrontend({directory:frontendDir,port:frontendPort,backendUrl}));
    } else if(!unified) {
      await ports[1].release();
      // Temporarily rewrite CRA package.json "proxy" or Vite server.proxy loopback targets in isolated workspaces
      // after dependency prep and restore immediately once the dev server has booted so runtimeHash stays identical.
      let originalFePkgRaw = null;
      let originalViteConfig = null;
      const fePkgPath = path.join(frontendDir, 'package.json');
      if (original && path.resolve(rootDir) !== path.resolve(original)) {
        if (fs.existsSync(fePkgPath)) {
          try {
            const raw = fs.readFileSync(fePkgPath, 'utf8');
            const fePkg = JSON.parse(raw);
            if (typeof fePkg.proxy === 'string' && /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\/?$/i.test(fePkg.proxy.trim())) {
              originalFePkgRaw = raw;
              fePkg.proxy = backendUrl;
              fs.writeFileSync(fePkgPath, JSON.stringify(fePkg, null, 2));
            }
          } catch (err) {
            console.warn('[fullSystemLifecycle] Could not rewrite CRA proxy:', err?.message);
          }
        }
        for (const viteName of ['vite.config.js', 'vite.config.ts', 'vite.config.mjs', 'vite.config.mts', 'vite.config.cjs']) {
          const vitePath = path.join(frontendDir, viteName);
          if (!fs.existsSync(vitePath)) continue;
          try {
            const raw = fs.readFileSync(vitePath, 'utf8');
            const updated = raw.replace(
              /(\btarget\s*:\s*)(['"`])https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\/?\2/gi,
              `$1${JSON.stringify(backendUrl)}`,
            );
            if (updated !== raw) {
              originalViteConfig = { path: vitePath, raw };
              fs.writeFileSync(vitePath, updated, 'utf8');
            }
          } catch (err) {
            console.warn('[fullSystemLifecycle] Could not rewrite Vite proxy target:', err?.message);
          }
          break;
        }
      }
      // Start backend and frontend dev servers concurrently — ports & URLs are already known.
      let backend, frontend;
      try {
        const started = await Promise.allSettled([
          startAutServer({snapshotDir:backendDir,repositoryRoot:rootDir,port:backendPort,jobId,healthPath:config.backend.healthPath,allowHttpNotFound:config.backend.readiness==='http',allowHttpClientError:config.backend.readiness==='http',requireHealthy:true,env:backendEnv,preferStart:true,allowNodeEntry:!config.frontendOnly,signal}),
          startAutServer({snapshotDir:frontendDir,repositoryRoot:rootDir,port:frontendPort,jobId,requireHealthy:true,env:frontendEnv,signal}),
        ]);
        // Register the side that did start before failing, so cleanup stops it too.
        for (const result of started) if (result.status === 'fulfilled' && result.value.started) handles.push(result.value);
        const failure = started.find(result => result.status === 'rejected');
        if (failure) throw failure.reason;
        [backend, frontend] = started.map(result => result.value);
      } finally {
        if (originalFePkgRaw !== null) {
          try { fs.writeFileSync(fePkgPath, originalFePkgRaw); } catch (err) { console.warn('[fullSystemLifecycle] Could not restore package.json:', err?.message); }
        }
        if (originalViteConfig !== null) {
          try { fs.writeFileSync(originalViteConfig.path, originalViteConfig.raw, 'utf8'); } catch (err) { console.warn('[fullSystemLifecycle] Could not restore Vite config:', err?.message); }
        }
      }
      if(!backend.started)throw new ServiceError('No application start script or server entry file (server.js, app.js, index.js) was found.',422);
      if(!frontend.started)throw new ServiceError('No frontend start script found',422);
    } else {
      const backend=await startAutServer({snapshotDir:backendDir,repositoryRoot:rootDir,port:backendPort,jobId,healthPath:config.backend.healthPath,allowHttpNotFound:config.backend.readiness==='http',allowHttpClientError:config.backend.readiness==='http',requireHealthy:true,env:backendEnv,preferStart:false,allowNodeEntry:!config.frontendOnly,signal});
      if(!backend.started)throw new ServiceError('No application start script or server entry file (server.js, app.js, index.js) was found.',422);
      handles.push(backend);
    }
    await onProgress?.(30,'Preparing the application pages for the browser');
    await warmFrontend(`http://127.0.0.1:${frontendPort}/`,{signal});
    const usesMockDb = resources?.mode === 'mock';
    // Only the emulated database can be reset between runs; with a live one every run starts clean.
    if (allowWarmPool && warmRoot && (usesMockDb || !config.database)) {
      if (usesMockDb) {
        // Capture post-seed mock DB baseline so subsequent warm runs restore cleanly.
        await callMockDbControl(backendPort, 'snapshot');
      }
      const entry = {
        backendPort,
        backendHealthPath: config.backend.healthPath || '/',
        frontendPort,
        backendUrl,
        frontendRoot: frontendDir,
        egressLogPath,
        usesMockDb,
        warmRoot,
        sourceFingerprint,
        realCleanup: cleanup,
        inUse: true,
        lastUsedAt: Date.now(),
        idleTimer: null,
      };
      WARM_AUT_POOL.set(warmPoolKey, entry);
      const releaseWarm = async () => {
        entry.inUse = false;
        entry.lastUsedAt = Date.now();
        entry.idleTimer = setTimeout(() => { void evictWarmAutEntry(warmPoolKey); }, WARM_AUT_IDLE_TTL_MS);
        entry.idleTimer.unref?.();
      };
      return {frontendPort,backendUrl,frontendRoot:frontendDir,cleanup:releaseWarm,egressLogPath,resetData:usesMockDb?()=>callMockDbControl(backendPort,'reset'):undefined};
    }
    return {frontendPort,backendUrl,frontendRoot:frontendDir,cleanup,egressLogPath};
  } catch(error){await cleanup().catch(cleanupError=>console.warn('[fullSystemLifecycle] Cleanup failed:',redactSystemTestSecrets(cleanupError.message)));let message=redactSystemTestSecrets(error.message);for(const [key,value] of Object.entries(resources?.environment || {}))if(value && /PASSWORD|SECRET|TOKEN|KEY|URL/.test(key))message=message.replaceAll(value,'[redacted]');const failure=new ServiceError(`Full system setup failed: ${message}`,error.statusCode || 422);failure.code=error.code || 'SYSTEM_RUNTIME_START_FAILED';failure.details=redactDeep(error.details);failure.liveDatabaseFailed=preparingLiveDatabase;throw failure;}
};
