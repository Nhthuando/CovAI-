import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { parse } from '@babel/parser';
import traverseModule from '@babel/traverse';
import { pathToFileURL } from 'node:url';
import { containedPath } from './fullSystemLifecycle.service.js';
import { ServiceError } from '../utils/serviceError.js';
import { ensurePlaywrightExecutionSteps } from './playwrightExecutionSteps.service.js';
import { instrumentReviewedAssertions } from './systemAssertionEvidence.service.js';
import { relocateSystemTestNavigation } from '../utils/systemTestNavigation.js';
import { currentProjectOperation } from './projectOperationWorkspace.service.js';
import { resolveSystemRepositoryRoot } from './fullSystemConfig.service.js';

const traverse = traverseModule.default || traverseModule;
const moduleExtensions = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const mockMethods = new Set(['fulfill', 'abort', 'routeFromHAR', 'route', 'addInitScript', 'intercept']);
const fullSystemMockMessage = 'Full-system tests must call the real backend. API mocks, request routes, HAR replay and init-script replacements are not allowed; regenerate tests in full-system mode.';
const playwrightTestMethods = new Set([
  'step', 'info', 'describe', 'beforeEach', 'afterEach', 'beforeAll', 'afterAll',
  'skip', 'fixme', 'fail', 'slow', 'setTimeout', 'use', 'extend', 'only', 'expect',
]);
const memberName = node => node?.computed ? node.property?.value : node?.property?.name;
const requiresPlaywright = node => node?.type === 'CallExpression' && node.callee?.name === 'require' &&
  node.arguments[0]?.value === '@playwright/test';

const isPlaywrightTestBinding = (scope, receiver) => {
  if (receiver?.type !== 'Identifier') return false;
  const binding = scope.getBinding(receiver.name)?.path;
  if (binding?.isImportSpecifier()) {
    return (binding.node.imported.name || binding.node.imported.value) === 'test' &&
      binding.parent.source.value === '@playwright/test';
  }
  if (!binding?.isVariableDeclarator() || binding.scope.getBinding('require')) return false;
  const { id, init } = binding.node;
  if (id.type === 'Identifier') return memberName(init) === 'test' && requiresPlaywright(init.object);
  return id.type === 'ObjectPattern' && requiresPlaywright(init) && id.properties.some(property =>
    property.type === 'ObjectProperty' && (property.key.name || property.key.value) === 'test' &&
    property.value.name === receiver.name);
};

const hasFullSystemMock = (ast, validateTest = false) => {
  let mocked = false;
  traverse(ast, {
    'CallExpression|OptionalCallExpression'(call) {
      const { callee } = call.node;
      const method = memberName(callee);
      if (validateTest && method && !playwrightTestMethods.has(method) && isPlaywrightTestBinding(call.scope, callee.object)) {
        throw new ServiceError(`Use page.${method}() instead of test.${method}() in Playwright tests`,422);
      }
      if (validateTest && call.isCallExpression() && callee.type === 'MemberExpression' && method === 'step' &&
          callee.object.type === 'Identifier' && callee.object.name === 'test') {
        const callback = call.node.arguments.slice(1).find(argument =>
          argument.type === 'FunctionExpression' || argument.type === 'ArrowFunctionExpression');
        if (callback?.params[0]?.type === 'ObjectPattern') {
          throw new ServiceError('test.step callbacks do not receive fixtures such as page or request. Destructure fixtures in the test function, e.g. test(title, async ({ page, request }) => { ... }), and use them inside steps.', 422);
        }
      }
      if (['describe', 'step'].includes(memberName(callee?.object)) &&
          isPlaywrightTestBinding(call.scope, callee.object.object)) return;
      if (call.isCallExpression() && mockMethods.has(callee?.property?.name || callee?.property?.value)) {
        mocked = true;
        call.stop();
      }
    },
  });
  return mocked;
};

const parseTestModule = (code, sourceType = 'module') => parse(code, { sourceType, plugins: ['typescript', 'jsx'] });

export const validateFullSystemTest = (code) => {
  if (hasFullSystemMock(parseTestModule(code), true)) throw new ServiceError(fullSystemMockMessage, 422);
};

const resolveRelativeModule = (file, specifier) => {
  if (!/^\.{1,2}(?:[\\/]|$)/.test(specifier)) return;
  const target = path.resolve(path.dirname(file), specifier);
  const candidates = [target, ...moduleExtensions.map(ext => target + ext), ...moduleExtensions.map(ext => path.join(target, `index${ext}`))];
  return candidates.find(candidate => {
    try { return fs.statSync(candidate, { throwIfNoEntry: false })?.isFile(); }
    catch (error) { if (error.code !== 'ENOTDIR') throw error; }
  });
};

const moduleReferences = (ast, visit) => {
  traverse(ast, {
    enter({ node }) {
      const isImport = node.type === 'ImportDeclaration';
      const isExport = node.type === 'ExportNamedDeclaration' || node.type === 'ExportAllDeclaration';
      const isCall = node.type === 'CallExpression';
      const isRequire = isCall && node.callee.type === 'Identifier' && node.callee.name === 'require' && node.arguments.length === 1;
      const isDynamic = node.type === 'ImportExpression' || (isCall && node.callee.type === 'Import');
      if (!isImport && !isExport && !isRequire && !isDynamic) return;
      const source = isCall ? node.arguments[0] : node.source;
      if (source?.type === 'StringLiteral') visit(source, { isRequire, isDynamic, isImport });
    },
  });
};

const isLocalModule = (root, file) => {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && !relative.split(path.sep).some(part => part === '..' || part.toLowerCase() === 'node_modules');
};

export const analyzeFullStackCompatibility = ({ filePath, rootDir }) => {
  const root = path.resolve(rootDir);
  const realRoot = fs.realpathSync(root);
  const spec = path.resolve(root, filePath);
  const queue = [{ file: spec, depth: 0 }];
  const visited = new Set([fs.realpathSync(spec)]);
  for (const { file, depth } of queue) {
    const isSpec = depth === 0;
    const ast = parseTestModule(fs.readFileSync(file, 'utf8'), isSpec ? 'module' : 'unambiguous');
    if (hasFullSystemMock(ast, isSpec)) {
      const relative = path.relative(root, file).replaceAll('\\', '/');
      return { compatible: false, offendingFile: file, reason: isSpec ? fullSystemMockMessage : `Uses API mocks via ${relative} (frontend-only test)` };
    }
    if (depth >= 3) continue;
    moduleReferences(ast, source => {
      const resolved = resolveRelativeModule(file, source.value);
      if (!resolved || !isLocalModule(root, resolved)) return;
      const extension = path.extname(resolved).toLowerCase();
      if (extension && !moduleExtensions.includes(extension)) return;
      const realFile = fs.realpathSync(resolved);
      if (!isLocalModule(realRoot, realFile) || visited.has(realFile)) return;
      visited.add(realFile);
      queue.push({ file: resolved, depth: depth + 1 });
    });
  }
  return { compatible: true };
};

export const validateFullSystemTestFile = ({ filePath, rootDir }) => {
  const result = analyzeFullStackCompatibility({ filePath, rootDir });
  if (!result.compatible) {
    const message = result.reason === fullSystemMockMessage ? result.reason : `${fullSystemMockMessage} ${result.reason}.`;
    throw new ServiceError(message, 422);
  }
};

// Playwright transpiles import syntax to require() in CommonJS packages.
// Preserve each source file's module mode even when copying it out of a nested package.
const isModuleFile = file => {
  if (/\.(mjs|mts)$/.test(file)) return true;
  if (/\.(cjs|cts)$/.test(file)) return false;
  let directory=path.dirname(file);
  while (true) {
    const metadata=path.join(directory,'package.json');
    if (fs.existsSync(metadata)) {
      try { return JSON.parse(fs.readFileSync(metadata,'utf8')).type === 'module'; }
      catch { return false; }
    }
    const parent=path.dirname(directory);
    if (parent === directory) return false;
    directory=parent;
  }
};

export const prepareSystemPlaywright = ({rootDir,execution,executionMode,backendUrl,frontendPort,runKey,testFile,configPath,managedServer=false,measurementPreparation,assertionBindings=[],headed=false}) => {
  const watch = execution.watch === true;
  const skipLiveStream = execution.watch === false && !headed && !execution?.headed;
  const directory=path.join(rootDir,'.covai-system-test','runs',runKey);
  const specs=path.join(directory,'specs');
  fs.mkdirSync(specs,{recursive:true});
  const fixture=path.join(directory,'fixture.mjs');
  const commonJsFixture=path.join(directory,'fixture.cjs');
  const liveStreamFixture = skipLiveStream ? '' : `
  _covaiLiveStream: [async ({page}, use) => {
    let cdp = null, frameTimer = null, capturing = false, closed = false;
    let screencasting = false, screencastTimer = null, latestFrame = null, lastFrameAt = 0;
    let lastMeta, width = null, height = null;
    const frameFile = path.join(${JSON.stringify(directory)}, 'live-frame.b64');
    const frameTmpFile = frameFile + '.tmp';
    const metaFile = path.join(${JSON.stringify(directory)}, 'live-meta.json');
    const metaTmpFile = metaFile + '.tmp';
    try {
      await page.addInitScript(() => {
        if (window.__covaiCursorInstalled) return;
        window.__covaiCursorInstalled = true;
        const mount = () => {
          const root = document.body || document.documentElement;
          if (!root) {
            window.addEventListener('DOMContentLoaded', mount, { once: true });
            return;
          }
          if (document.getElementById('covai-live-cursor')) return;
          const c = document.createElement('div');
          c.id = 'covai-live-cursor';
          c.style.cssText = 'position:fixed;top:0;left:0;width:22px;height:22px;border-radius:50%;background:#ef4444;border:2.5px solid #ffffff;box-shadow:0 0 12px rgba(239,68,68,0.8),0 0 4px rgba(0,0,0,0.5);pointer-events:none;z-index:2147483647;transition:transform ${watch ? '0.18s' : '0.1s'} cubic-bezier(0.2,0.8,0.2,1),background 0.1s;transform:translate(-50px,-50px);';
          root.appendChild(c);
          const ring = document.createElement('div');
          ring.style.cssText = 'position:fixed;top:0;left:0;width:40px;height:40px;margin-left:-9px;margin-top:-9px;border-radius:50%;border:2px solid #ef4444;opacity:0;pointer-events:none;z-index:2147483646;transition:transform 0.25s ease-out,opacity 0.25s ease-out;transform:translate(-50px,-50px) scale(0.5);';
          root.appendChild(ring);
          window.addEventListener('mousemove', e => {
            c.style.transform = 'translate(' + (e.clientX - 11) + 'px,' + (e.clientY - 11) + 'px)';
            ring.style.transform = 'translate(' + (e.clientX - 11) + 'px,' + (e.clientY - 11) + 'px) scale(0.5)';
          }, { passive: true, capture: true });
          window.addEventListener('mousedown', e => {
            c.style.transform = 'translate(' + (e.clientX - 11) + 'px,' + (e.clientY - 11) + 'px) scale(0.8)';
            c.style.background = '#10b981';
            ring.style.borderColor = '#10b981';
            ring.style.opacity = '1';
            ring.style.transform = 'translate(' + (e.clientX - 11) + 'px,' + (e.clientY - 11) + 'px) scale(1.6)';
          }, { passive: true, capture: true });
          window.addEventListener('mouseup', e => {
            c.style.transform = 'translate(' + (e.clientX - 11) + 'px,' + (e.clientY - 11) + 'px) scale(1)';
            c.style.background = '#ef4444';
            ring.style.borderColor = '#ef4444';
            ring.style.opacity = '0';
            ring.style.transform = 'translate(' + (e.clientX - 11) + 'px,' + (e.clientY - 11) + 'px) scale(0.5)';
          }, { passive: true, capture: true });
        };
        mount();
      }).catch(() => {});
    } catch {}

    const writeLiveMeta = (force = false) => {
      try {
        if (closed || page.isClosed()) return;
        const url = page.url();
        if (!force && url === lastMeta?.url && width === lastMeta.width && height === lastMeta.height) return;
        const meta = { url, width, height, at: Date.now() };
        fs.writeFileSync(metaTmpFile, JSON.stringify(meta), 'utf8');
        fs.renameSync(metaTmpFile, metaFile);
        lastMeta = meta;
      } catch {}
    };

    const writeLiveFrame = (data) => {
      writeLiveMeta();
      try {
        fs.writeFileSync(frameTmpFile, data, 'utf8');
        fs.renameSync(frameTmpFile, frameFile);
      } catch {
        fs.writeFileSync(frameFile, data, 'utf8');
      }
    };

    const captureFrame = async () => {
      if (closed || capturing || page.isClosed() || !/^https?:\\/\\//i.test(page.url() || '')) return;
      capturing = true;
      try {
        if (!cdp) cdp = await page.context().newCDPSession(page);
        const snap = await Promise.race([
          cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 72 }),
          new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 1200))
        ]);
        if (!closed && !page.isClosed() && snap?.data) writeLiveFrame(snap.data);
      } catch {} finally {
        capturing = false;
      }
    };

    const writeLatestFrame = () => {
      screencastTimer = null;
      try {
        if (closed || page.isClosed() || !/^https?:\\/\\//i.test(page.url() || '')) {
          latestFrame = null;
          return;
        }
        if (latestFrame) {
          writeLiveFrame(latestFrame);
          lastFrameAt = Date.now();
          latestFrame = null;
        }
      } catch {}
    };
    try {
      cdp = await page.context().newCDPSession(page);
      cdp.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
        try {
          if (!closed && !page.isClosed() && /^https?:\\/\\//i.test(page.url() || '')) {
            latestFrame = data;
            width = metadata?.deviceWidth ?? width;
            height = metadata?.deviceHeight ?? height;
            if (!screencastTimer) {
              const delay = Math.max(0, 50 - (Date.now() - lastFrameAt));
              if (!delay) writeLatestFrame();
              else {
                screencastTimer = setTimeout(writeLatestFrame, delay);
                if (screencastTimer.unref) screencastTimer.unref();
              }
            }
          } else latestFrame = null;
        } catch {} finally {
          cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
        }
      });
      await Promise.race([
        cdp.send('Page.startScreencast', { format: 'jpeg', quality: 55, maxWidth: 1280, maxHeight: 800, everyNthFrame: 1 }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('screencast timeout')), 2500)),
      ]);
      screencasting = true;
    } catch {
      frameTimer = setInterval(() => { void captureFrame(); }, 150);
      if (frameTimer.unref) frameTimer.unref();
    }

    const onLoad = () => { if (!screencasting) void captureFrame(); };
    const onNavigate = (frame) => { if (frame === page.mainFrame()) writeLiveMeta(); };
    const metaTimer = setInterval(() => writeLiveMeta(true), 1000);
    if (metaTimer.unref) metaTimer.unref();
    writeLiveMeta();
    page.on('load', onLoad);
    page.on('framenavigated', onNavigate);

    try {
      await use();
      await captureFrame();
      ${watch ? 'if (!page.isClosed()) await page.waitForTimeout(250).catch(() => {});' : ''}
    } finally {
      closed = true;
      page.off('load', onLoad);
      page.off('framenavigated', onNavigate);
      clearInterval(metaTimer);
      if (frameTimer) clearInterval(frameTimer);
      if (screencastTimer) clearTimeout(screencastTimer);
      if (cdp) {
        await cdp.send('Page.stopScreencast').catch(() => {});
        try { await cdp.detach(); } catch {}
      }
    }
  }, {auto:true${watch ? ',timeout:5000' : ''}}],`;
  const fixtureBody=`const backend=${JSON.stringify(backendUrl || null)};
// A page is loaded only when images and fonts of other hosts arrive, so a slow third party would
// fail a test of this application. Each worker fetches such a file once and waits a bounded time.
const externalAssets=new Map();
const serveExternalAsset=async route=>{
  const request=route.request(),url=request.url();
  if(!externalAssets.has(url)) externalAssets.set(url,route.fetch({timeout:4000,maxRetries:0}).then(async response=>({status:response.status(),headers:response.headers(),body:await response.body()})).catch(()=>null));
  const asset=await externalAssets.get(url);
  try { if(asset) await route.fulfill(asset); else await route.abort('timedout'); } catch { /* The page was closed or left meanwhile. */ }
};
const isExternalAsset=(request,url)=>request.method()==='GET' && ['image','font','stylesheet','media'].includes(request.resourceType()) && ['http:','https:'].includes(url.protocol) && !['localhost','127.0.0.1','[::1]'].includes(url.hostname);
const test=base.extend({${liveStreamFixture}
  _covaiInteractionEvidence: [async ({page}, use, testInfo) => {
    const requests=new Map(),apiCalls=[],pageErrors=[];
    const pageFailed=error=>{if(pageErrors.length<5)pageErrors.push(String(error?.message||error).slice(0,400));};
    page.on('pageerror',pageFailed);
    const requestStarted=request=>{try{const url=new URL(request.url());if(requests.size<30)requests.set(request,{url:url.origin+url.pathname,type:request.resourceType(),startedAt:Date.now()});}catch{}};
    const responseRecorded=response=>{try{const request=response.request(),start=requests.get(request),url=new URL(request.url());if(start&&url.pathname.startsWith('/api/')&&apiCalls.length<50)apiCalls.push({method:request.method(),path:url.pathname.slice(0,300),status:response.status(),durationMs:Math.max(0,Date.now()-start.startedAt),requestId:String(response.headers()['x-request-id']||'').slice(0,100)||null});}catch{}};
    const requestFinished=request=>requests.delete(request);
    page.on('request',requestStarted);page.on('response',responseRecorded);page.on('requestfinished',requestFinished);page.on('requestfailed',requestFinished);
    try { await use(); } finally {
      if (apiCalls.length) try { await testInfo.attach('covai-api-evidence',{body:Buffer.from(JSON.stringify(apiCalls)),contentType:'application/json'}); } catch { /* API observation must not change test status. */ }
      if (testInfo.status !== testInfo.expectedStatus && !page.isClosed()) {
        try {
          const controls=await page.locator('button,input,select,textarea,a').evaluateAll(elements=>elements.slice(0,100).map(element=>({
            tag:element.tagName.toLowerCase(),text:element.innerText?.slice(0,160),
            label:element.getAttribute('aria-label'),placeholder:element.getAttribute('placeholder'),
            type:element.getAttribute('type'),name:element.getAttribute('name'),
            class:element.getAttribute('class'),icons:Array.from(element.querySelectorAll('svg')).map(svg=>svg.getAttribute('class')),
            formClass:element.closest('form')?.getAttribute('class')
          })));
          await testInfo.attach('covai-interaction-evidence',{body:Buffer.from(JSON.stringify({controls,pendingRequests:[...requests.values()],pageErrors})),contentType:'application/json'});
        } catch { /* Evidence collection must not replace the original test failure. */ }
      }
      page.off('pageerror',pageFailed);page.off('request',requestStarted);page.off('response',responseRecorded);page.off('requestfinished',requestFinished);page.off('requestfailed',requestFinished);
    }
  }, {auto:true}],
  ...(backend ? {request: async ({playwright, extraHTTPHeaders, httpCredentials, ignoreHTTPSErrors}, use, testInfo) => {
    const request=await playwright.request.newContext({baseURL:backend,extraHTTPHeaders,httpCredentials,ignoreHTTPSErrors});
    for (const method of ['get','post','put','patch','delete','head','fetch']) {
      const original=request[method].bind(request);
      request[method]=async (...args) => {
        let routedToFrontendStatic = false;
        if (typeof args[0] === 'string' && URL.canParse(args[0])) {
          const target = new URL(args[0]);
          const port = Number(target.port || (target.protocol === 'https:' ? 443 : 80));
          if (['http:', 'https:'].includes(target.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname) && port !== Number(${JSON.stringify(frontendPort)})) {
            args[0] = backend + target.pathname + target.search;
          } else if (['http:', 'https:'].includes(target.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname) && port === Number(${JSON.stringify(frontendPort)})) {
            routedToFrontendStatic = true;
          }
        } else if (typeof args[0] === 'string' && args[0].startsWith('/') && !args[0].startsWith('//') && !args[0].startsWith('/api/') && ${JSON.stringify(Boolean(frontendPort))} && /\.(?:svg|png|jpe?g|gif|ico|webp|avif|webmanifest|css|woff2?|ttf|txt|xml)(?:[?#]|$)/i.test(args[0])) {
          args[0] = ${JSON.stringify(`http://127.0.0.1:${frontendPort}`)} + args[0];
          routedToFrontendStatic = true;
        }
        const response=await original(...args);
        ${measurementPreparation ? `if(!routedToFrontendStatic && response.headers()['x-covai-measurement-id'] !== ${JSON.stringify(measurementPreparation.manifest.measurementId)}) throw new Error('Backend response does not belong to this AUT measurement');` : ''}
        if(response.status() >= 400) {
          const errBody=(await response.text().catch(()=>'')).replace(/\s+/g,' ').trim().slice(0,180);
          testInfo.annotations.push({type:'api-failure',description:method.toUpperCase()+' '+new URL(response.url()).pathname+': HTTP '+response.status()+(errBody?' — '+errBody:'')});
        }
        return response;
      };
    }
    try {await use(request);} finally {await request.dispose();}
  }} : {}),
  _covaiRealBackend: [async ({page, context, request}, use) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});
    await context.addInitScript(() => {
      if (window.__covaiClipboardReady) return;
      window.__covaiClipboardReady = true;
      let fallbackText = '';
      const nativeClip = navigator.clipboard;
      const origWrite = nativeClip && typeof nativeClip.writeText === 'function' ? nativeClip.writeText.bind(nativeClip) : null;
      const origRead = nativeClip && typeof nativeClip.readText === 'function' ? nativeClip.readText.bind(nativeClip) : null;
      const shim = {
        writeText: async (text) => {
          const val = String(text ?? '');
          fallbackText = val;
          if (origWrite) {
            try { await origWrite(val); } catch {}
          }
        },
        readText: async () => {
          if (origRead) {
            try { return await origRead(); } catch {}
          }
          return fallbackText;
        },
      };
      try {
        if (nativeClip) {
          Object.defineProperty(nativeClip, 'writeText', { value: shim.writeText, configurable: true });
          Object.defineProperty(nativeClip, 'readText', { value: shim.readText, configurable: true });
        } else {
          Object.defineProperty(navigator, 'clipboard', { value: shim, configurable: true });
        }
      } catch {}
    });
    if (backend) {
      const bindBackendRequest = target => {
        if (target) Object.defineProperty(target, 'request', { value: request, configurable: true });
      };
      bindBackendRequest(context);
      bindBackendRequest(page);
      context.on('page', bindBackendRequest);
      ${measurementPreparation ? `page.on('response',response=>{if(new URL(response.url()).pathname.startsWith('/api/') && response.headers()['x-covai-measurement-id'] !== ${JSON.stringify(measurementPreparation.manifest.measurementId)}){fs.writeFileSync(path.join(${JSON.stringify(measurementPreparation.directory)},'runtime-integrity-'+crypto.randomUUID()+'.json'),JSON.stringify({tier:'backend',measurementId:${JSON.stringify(measurementPreparation.manifest.measurementId)},sourceHash:${JSON.stringify(measurementPreparation.manifest.sourceHash)},coverage:{},incompleteReasons:['AUT_IDENTITY_MISMATCH']}));}});` : ''}
      await context.route('**/*', route => {
        const original=new URL(route.request().url());
        const isLocalBackend=['localhost','127.0.0.1'].includes(original.hostname) && original.port && Number(original.port)!==Number(${JSON.stringify(frontendPort)}) && ['fetch','xhr'].includes(route.request().resourceType());
        if(original.pathname.startsWith('/api/') || isLocalBackend) return route.continue({url:backend+original.pathname+original.search});
        if(isExternalAsset(route.request(),original)) return serveExternalAsset(route);
        return route.continue();
      });
      await context.addInitScript(({ backendOrigin, fePort }) => {
        if (window.__covaiWsRouted) return;
        window.__covaiWsRouted = true;
        const backendUrl = new URL(backendOrigin);
        const wsProto = backendUrl.protocol === 'https:' ? 'wss:' : 'ws:';
        const rewriteWsUrl = (raw) => {
          try {
            const parsed = new URL(String(raw), window.location.href);
            if (!['ws:', 'wss:', 'http:', 'https:'].includes(parsed.protocol)) return raw;
            const port = Number(parsed.port || (parsed.protocol === 'wss:' || parsed.protocol === 'https:' ? 443 : 80));
            const isLoopback = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
            if (isLoopback && (parsed.pathname.startsWith('/socket.io/') || parsed.pathname.startsWith('/api/') || (parsed.port && port !== Number(fePort)))) {
              return wsProto + '//' + backendUrl.host + parsed.pathname + parsed.search;
            }
          } catch {}
          return raw;
        };
        const NativeWebSocket = window.WebSocket;
        if (typeof NativeWebSocket === 'function') {
          const PatchedWebSocket = function (url, protocols) {
            const target = rewriteWsUrl(url);
            return protocols !== undefined ? new NativeWebSocket(target, protocols) : new NativeWebSocket(target);
          };
          PatchedWebSocket.prototype = NativeWebSocket.prototype;
          Object.setPrototypeOf(PatchedWebSocket, NativeWebSocket);
          for (const key of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) {
            if (key in NativeWebSocket) PatchedWebSocket[key] = NativeWebSocket[key];
          }
          window.WebSocket = PatchedWebSocket;
        }
      }, { backendOrigin: backend, fePort: Number(${JSON.stringify(frontendPort)}) });
      const forbidden=()=>{throw new Error('API mocking is prohibited in full-system mode');};
      page.route=forbidden; context.route=forbidden; page.routeFromHAR=forbidden; context.routeFromHAR=forbidden;
    }
    ${measurementPreparation ? `const archiveKey=${JSON.stringify('__covaiCoverageArchive_' + measurementPreparation.manifest.measurementId)};
    const allowedFrontendFiles=${Array.isArray(measurementPreparation.tiers?.frontend?.inventory) ? `new Set(${JSON.stringify(measurementPreparation.tiers.frontend.inventory)})` : 'null'};
    const filterFrontendCoverage=raw=>{if(!raw||typeof raw!=='object')return null;if(!allowedFrontendFiles)return Object.keys(raw).length?raw:null;const out={};let n=0;for(const [k,v] of Object.entries(raw)){if(allowedFrontendFiles.has(k)){out[k]=v;n++;}}return n?out:null;};
    await context.addInitScript(key=>{const documentId=Math.random().toString(36);globalThis.__covaiCoverageDocumentId=documentId;addEventListener('pagehide',()=>{try{const cur=globalThis.__coverage__;if(!cur||!Object.keys(cur).length)return;const merged=JSON.parse(sessionStorage.getItem(key)||'{}');for(const [fp,entry] of Object.entries(cur)){if(!entry||typeof entry!=='object')continue;const prev=merged[fp];if(!prev){merged[fp]=entry;continue;}for(const [sk,sv] of Object.entries(entry.s||{}))prev.s[sk]=(prev.s[sk]||0)+(Number(sv)||0);for(const [fk,fv] of Object.entries(entry.f||{}))prev.f[fk]=(prev.f[fk]||0)+(Number(fv)||0);for(const [bk,bv] of Object.entries(entry.b||{}))if(Array.isArray(bv)&&Array.isArray(prev.b?.[bk]))for(let i=0;i<bv.length;i++)prev.b[bk][i]=(prev.b[bk][i]||0)+(Number(bv[i])||0);}sessionStorage.setItem(key,JSON.stringify(merged));}catch{globalThis.__covaiCoverageArchiveFailed=true;}});},archiveKey);
    const collect=async p=>{if(!p||p.isClosed()||!/^https?:\\/\\//i.test(p.url()||''))return;try{const sample=await Promise.race([p.evaluate(key=>{const rawArchive=sessionStorage.getItem(key);if(rawArchive)sessionStorage.removeItem(key);return {current:globalThis.__coverage__ || null,archivedMerged:rawArchive?JSON.parse(rawArchive):null,failed:Boolean(globalThis.__covaiCoverageArchiveFailed),documentId:globalThis.__covaiCoverageDocumentId,origin:location.origin};},archiveKey),new Promise((_,reject)=>setTimeout(()=>reject(new Error('timeout')),2500))]);for(const rawCov of [sample.archivedMerged,sample.current].filter(Boolean)){const coverage=filterFrontendCoverage(rawCov);if(!coverage&&!sample.failed)continue;const file=path.join(${JSON.stringify(measurementPreparation.directory)},'runtime-frontend-'+crypto.randomUUID()+'.json');fs.writeFileSync(file,JSON.stringify({tier:'frontend',measurementId:${JSON.stringify(measurementPreparation.manifest.measurementId)},sourceHash:${JSON.stringify(measurementPreparation.manifest.sourceHash)},coverage:coverage||{},incompleteReasons:sample.failed ? ['NAVIGATION_ARCHIVE_FAILED'] : []}));}}catch{}};
    const pages=new Set();const watch=p=>{pages.add(p);for(const method of ['goto','reload','close']){const original=p[method].bind(p);p[method]=async(...args)=>{await collect(p);return original(...args);};}};watch(page);context.on('page',watch);
    try {await use();} finally {await Promise.all([...pages].map(collect));}` : 'await use();'}
  }, {auto:true}]
});`;
  const helperBody = measurementPreparation ? `async function __covaiAssertion(binding,callback){let outcome='passed';try{await callback();if(base.info().errors.length)outcome='failed';}catch(error){outcome='failed';throw error;}finally{fs.writeFileSync(path.join(${JSON.stringify(measurementPreparation.directory)},'assertion-'+crypto.randomUUID()+'.json'),JSON.stringify({...binding,measurementId:${JSON.stringify(measurementPreparation.manifest.measurementId)},outcome,scenarioTitle:base.info().title}));}}` : '';
  fs.writeFileSync(fixture,`import {test as base} from '@playwright/test';
import fs from 'node:fs';import path from 'node:path';import crypto from 'node:crypto';
export * from '@playwright/test';
${fixtureBody}
${helperBody}
export {test${measurementPreparation ? ',__covaiAssertion' : ''}};`, 'utf8');
  fs.writeFileSync(commonJsFixture,`const playwright=require('@playwright/test');
const base=playwright.test;
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
${fixtureBody}
${helperBody}
module.exports={...playwright,test${measurementPreparation ? ',__covaiAssertion' : ''}};`, 'utf8');
  const files=[];
  const fileMap={};
  const walk=directory => {
    if(!fs.existsSync(directory)) return;
    for(const item of fs.readdirSync(directory,{withFileTypes:true})) {
      if(item.isSymbolicLink() || ['node_modules','.git','.covai-system-test'].includes(item.name)) continue;
      const file=path.join(directory,item.name);
      if(item.isDirectory()) walk(file);
      else if(/\.(spec|test)\.([cm]?[jt]s)$/.test(item.name)) files.push(file);
    }
  };
  if(execution.selectedFiles?.length) files.push(...execution.selectedFiles); else if(testFile) files.push(testFile); else walk(containedPath(rootDir,execution.testDirectory || 'tests/e2e'));
  if(!files.length) throw new ServiceError('No E2E test files were found for this run',422);
  const helperCache = new Map();
  const helpersDir = path.join(directory, 'helpers');
  const rewriteRelativeHelperModule = (resolvedPath, depth = 0) => {
    if (helperCache.has(resolvedPath)) return helperCache.get(resolvedPath);
    if (depth > 4 || !isLocalModule(rootDir, resolvedPath)) {
      const passthrough = { targetPath: resolvedPath, usesPlaywright: false };
      helperCache.set(resolvedPath, passthrough);
      return passthrough;
    }
    const ext = path.extname(resolvedPath).toLowerCase();
    if (!moduleExtensions.includes(ext)) {
      const passthrough = { targetPath: resolvedPath, usesPlaywright: false };
      helperCache.set(resolvedPath, passthrough);
      return passthrough;
    }
    // Guard against cyclic helper imports before recursing
    const placeholder = { targetPath: resolvedPath, usesPlaywright: false };
    helperCache.set(resolvedPath, placeholder);

    const helperEsm = isModuleFile(resolvedPath);
    let helperCode = fs.readFileSync(resolvedPath, 'utf8');
    let helperAst;
    try {
      helperAst = parseTestModule(helperCode, 'unambiguous');
    } catch {
      return placeholder;
    }
    const helperReplacements = [];
    let usesPlaywright = false;
    moduleReferences(helperAst, (source, { isRequire, isDynamic, isImport }) => {
      if (source.value === '@playwright/test' && (isImport || isRequire)) {
        usesPlaywright = true;
        helperReplacements.push([source.start, source.end, JSON.stringify(helperEsm && !isRequire ? pathToFileURL(fixture).href : commonJsFixture)]);
        return;
      }
      const childResolved = resolveRelativeModule(resolvedPath, source.value);
      if (childResolved) {
        const childInfo = rewriteRelativeHelperModule(childResolved, depth + 1);
        if (childInfo.usesPlaywright) usesPlaywright = true;
        const target = childInfo.targetPath;
        const specifier = isDynamic || (helperEsm && !isRequire) ? pathToFileURL(target).href : target;
        helperReplacements.push([source.start, source.end, JSON.stringify(specifier)]);
      }
    });
    if (!usesPlaywright) {
      return placeholder;
    }
    for (const [start, end, value] of helperReplacements.sort((a, b) => b[0] - a[0])) {
      helperCode = helperCode.slice(0, start) + value + helperCode.slice(end);
    }
    fs.mkdirSync(helpersDir, { recursive: true });
    const helperExt = /\.[cm]?ts$/.test(resolvedPath) ? (helperEsm ? '.mts' : '.cts') : (helperEsm ? '.mjs' : '.cjs');
    const targetPath = path.join(helpersDir, `${crypto.randomUUID()}${helperExt}`);
    fs.writeFileSync(targetPath, helperCode, 'utf8');
    const result = { targetPath, usesPlaywright: true };
    helperCache.set(resolvedPath, result);
    return result;
  };
  for(const file of files) {
    const esm=isModuleFile(file);
    if(executionMode === 'full') validateFullSystemTestFile({filePath:file,rootDir});
    let code=fs.readFileSync(file,'utf8');
    if(measurementPreparation && assertionBindings.length) code=instrumentReviewedAssertions({content:code,filePath:path.relative(rootDir,file).replaceAll('\\','/'),bindings:assertionBindings,helperImport:esm ? `import {__covaiAssertion} from ${JSON.stringify(pathToFileURL(fixture).href)};` : `const {__covaiAssertion}=require(${JSON.stringify(commonJsFixture)});`});
    if (!configPath || managedServer) code=relocateSystemTestNavigation(code,`http://127.0.0.1:${frontendPort}`);
    // Record steps in the execution copy; user source and assertions stay intact.
    // Unsupported custom fixtures/dynamic tests still run without a guessed percentage.
    try { code=ensurePlaywrightExecutionSteps(code); } catch { /* Retain original semantics when instrumentation is unsupported. */ }
    const ast=parseTestModule(code);
    const replacements=[];
    let hasPlaywright=false;
    moduleReferences(ast, (source, { isRequire, isDynamic, isImport }) => {
      if(source.value === '@playwright/test' && (isImport || isRequire)) {
        hasPlaywright=true;
        replacements.push([source.start,source.end,JSON.stringify(esm && !isRequire ? pathToFileURL(fixture).href : commonJsFixture)]);
        return;
      }
      const resolved=resolveRelativeModule(file,source.value);
      if(resolved) {
        const helperInfo = rewriteRelativeHelperModule(resolved, 0);
        if (helperInfo.usesPlaywright) hasPlaywright = true;
        const target = helperInfo.targetPath;
        const specifier=isDynamic || (esm && !isRequire) ? pathToFileURL(target).href : target;
        replacements.push([source.start,source.end,JSON.stringify(specifier)]);
      }
    });
    if(!hasPlaywright) throw new ServiceError(`Managed system test ${path.relative(rootDir,file)} must import or require @playwright/test`,422);
    for(const [start,end,value] of replacements.sort((a,b)=>b[0]-a[0])) code=code.slice(0,start)+value+code.slice(end);
    const extension=/\.[cm]?ts$/.test(file) ? (esm ? '.mts' : '.cts') : (esm ? '.mjs' : '.cjs');
    const target=path.join(specs,`${crypto.randomUUID()}.spec${extension}`);
    fileMap[path.basename(target)]=path.relative(rootDir,file).replace(/\\/g,'/');
    fs.writeFileSync(target,code,'utf8');
  }
  const config=path.join(directory,'playwright.config.mjs');
  const selectedTitles = [...new Set((execution.selectedTitles || []).filter(title => typeof title === 'string' && title.trim()))];
  const grepPattern = selectedTitles.length ? `(?:^|\\s)(?:${selectedTitles.map(title => title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})$` : null;
  const inherited=configPath ? `import original from ${JSON.stringify(pathToFileURL(configPath).href)};
import path from 'node:path';
import fs from 'node:fs';
const originalRoot=${JSON.stringify(path.dirname(configPath))};
const server=item=>({...item,cwd:path.resolve(originalRoot,item.cwd || '.')});
const rebase=value=>Array.isArray(value)?value.map(rebase):typeof value==='string'&&!path.isAbsolute(value)&&(value.startsWith('.')||fs.existsSync(path.resolve(originalRoot,value)))?path.resolve(originalRoot,value):value;
const base={...original,globalSetup:rebase(original.globalSetup),globalTeardown:rebase(original.globalTeardown),snapshotDir:rebase(original.snapshotDir),tsconfig:rebase(original.tsconfig)||(fs.existsSync(path.join(originalRoot,'tsconfig.json'))?path.join(originalRoot,'tsconfig.json'):undefined),webServer:${managedServer ? 'undefined' : 'Array.isArray(original.webServer) ? original.webServer.map(server) : original.webServer ? server(original.webServer) : undefined'}};` : 'const base={};';
  const isHeaded = Boolean(headed || execution?.headed);
  // Watch mode paces actions lightly (120ms) so live frames remain readable without stalling the suite.
  const slowMo = isHeaded ? 300 : watch ? 120 : 0;
  const timeoutScale = slowMo >= 300 ? 3 : slowMo > 0 ? 2 : 1;
  const fastFail = execution?.fastFail === true;
  const screenshotLiteral =
    execution.watch === false && !isHeaded ? "'only-on-failure'" : "'on'";
  // Watched runs stay serial so a viewer can follow one browser; otherwise respect explicit
  // project playwright.config workers/fullyParallel settings (e.g. shared seeded DB accounts),
  // and cap default workers on Next.js dev servers to avoid saturating on-demand SWC compilation.
  const isNextApp = ['.', 'apps/web', 'web', 'client', 'frontend'].some((sub) => {
    try {
      const p = JSON.parse(fs.readFileSync(path.join(rootDir, sub, 'package.json'), 'utf8'));
      return Boolean(p?.dependencies?.next || p?.devDependencies?.next);
    } catch {
      return false;
    }
  });
  let configuredWorkers = null;
  let configuredFullyParallel = null;
  if (configPath && fs.existsSync(configPath)) {
    try {
      const rawPwCfg = fs.readFileSync(configPath, 'utf8');
      const wMatch = rawPwCfg.match(/\bworkers\s*:\s*(\d+)\b/);
      if (wMatch) configuredWorkers = Math.max(1, Number(wMatch[1]));
      const fpMatch = rawPwCfg.match(/\bfullyParallel\s*:\s*(true|false)\b/);
      if (fpMatch) configuredFullyParallel = fpMatch[1] === 'true';
    } catch {}
  }
  const defaultWorkers = Math.max(1, Number(process.env.SYSTEM_TEST_WORKERS) || Math.min(8, Math.max(1, Math.floor(os.cpus().length / 2))));
  const workers = slowMo
    ? 1
    : fastFail
      ? (isNextApp ? Math.min(defaultWorkers, 4) : defaultWorkers)
      : (configuredWorkers ?? (isNextApp ? Math.min(defaultWorkers, 2) : defaultWorkers));
  const fullyParallel = workers > 1 && (fastFail || configuredFullyParallel !== false);
  // Only assessments keep traces; recording one that nobody stores slows every browser step.
  const traceMode = execution?.trace === false ? 'off' : 'retain-on-failure';
  const navTimeoutBlock = slowMo
    ? ''
    : isNextApp
      ? (fastFail ? 'actionTimeout:6000,navigationTimeout:20000,' : 'actionTimeout:10000,navigationTimeout:30000,')
      : 'actionTimeout:5000,navigationTimeout:15000,';
  const timeoutExpr = isNextApp
    ? (fastFail ? '25000' : 'Math.max(base.timeout || 30000, 45000)')
    : `Math.min(base.timeout || 30000, ${fastFail ? 15000 : 20000})`;
  const expectTimeoutExpr = isNextApp
    ? (fastFail ? '6000' : 'Math.max(base.expect?.timeout || 10000, 10000)')
    : 'Math.min(base.expect?.timeout || 5000, 5000)';
  fs.writeFileSync(config,`${inherited}
const isChromiumUse=(u,projName='')=>{const bn=u?.browserName||u?.defaultBrowserType;return bn?bn==='chromium':!/firefox|webkit|safari/i.test(String(projName||''));};
const withPerms=(u,projName='')=>isChromiumUse(u,projName)?{...u,permissions:Array.from(new Set([...(u?.permissions||[]),'clipboard-read','clipboard-write']))}:u;
const rawUse={headless:${!isHeaded},...base.use,launchOptions:{...base.use?.launchOptions,slowMo:${slowMo}},${navTimeoutBlock}${!configPath || managedServer ? `baseURL:'http://127.0.0.1:${frontendPort}',` : ''}screenshot:${screenshotLiteral},trace:'${traceMode}'};
const use=base.projects?.length?rawUse:withPerms(rawUse);
export default {...base,testDir:'./specs',testMatch:'**/*.spec.*',grep:${grepPattern ? `new RegExp(${JSON.stringify(grepPattern)})` : 'base.grep'},workers:${workers},fullyParallel:${fullyParallel},retries:0,timeout:${timeoutScale > 1 ? '(' : ''}${timeoutExpr}${timeoutScale > 1 ? `)*${timeoutScale}` : ''},expect:{...base.expect,timeout:${expectTimeoutExpr}},outputDir:'./artifacts',use,
projects:base.projects?.map(project=>({...project,testDir:${JSON.stringify(specs)},testMatch:'**/*.spec.*',${grepPattern ? `grep:new RegExp(${JSON.stringify(grepPattern)}),` : ''}use:withPerms({...use,...project.use,launchOptions:{...use.launchOptions,...project.use?.launchOptions,slowMo:${slowMo}},${managedServer ? `baseURL:'http://127.0.0.1:${frontendPort}',` : ''}screenshot:${screenshotLiteral},trace:'${traceMode}'},project.name)}))};`,'utf8');
  const reportPath=path.join(directory,'results.json');
  const eventPath=path.join(directory,'events.jsonl');
  const reporterPath=path.join(directory,'live-reporter.cjs');
  fs.writeFileSync(reporterPath,`const fs=require('node:fs');
const output=${JSON.stringify(eventPath)};
let count=0;
const send=(type,test={},detail={})=>{if(count++>=2000)return;try{fs.appendFileSync(output,JSON.stringify({type,testId:String(test.id||'').slice(0,150),title:String(test.title||'').slice(0,300),filePath:String(test.location?.file||'').slice(0,500),...detail})+'\\n');}catch{}};
const IGNORED=/^(Close context|Before Hooks|After Hooks|browserContext\.|fixture:|Evaluate$)/i;
const isRelevant=step=>{
  if(!step||!step.title)return false;
  const t=String(step.title).trim();
  if(!t||IGNORED.test(t))return false;
  if(step.category==='hook')return false;
  return ['test.step','expect','pw:api'].includes(step.category);
};
const cleanErr=msg=>String(msg||'').replace(/\x1b\[[0-9;]*m/g,'').trim().slice(0,800);
class CovaiReporter {
  onTestBegin(test){send('SCENARIO_STARTED',test);}
  onStepBegin(test,result,step){if(isRelevant(step))send('STEP_STARTED',test,{stepTitle:String(step.title||'').slice(0,300),stepCategory:step.category});}
  onStepEnd(test,result,step){if(isRelevant(step))send('STEP_ENDED',test,{stepTitle:String(step.title||'').slice(0,300),stepCategory:step.category,status:step.error?'FAILED':'PASSED',...(step.error?{errorMessage:cleanErr(step.error.message||String(step.error))}:{})});}
  onTestEnd(test,result){const image=result.attachments?.find(item=>item.contentType==='image/png'&&item.path);const errMsg=result.error?.message||result.errors?.[0]?.message||'';send('SCENARIO_ENDED',test,{status:result.status,durationMs:result.duration,screenshotPath:image?.path||null,...(errMsg?{errorMessage:cleanErr(errMsg)}:{})});}
  onEnd(result){send('RUN_ENDED',{},{status:result.status});}
}
module.exports=CovaiReporter;`, 'utf8');
  fs.writeFileSync(path.join(directory,'source-map.json'),JSON.stringify(fileMap),'utf8');
  return {directory,reportPath,eventPath,command:`npx playwright test --config "${path.relative(rootDir,config).replace(/\\/g,'/')}" --reporter=json,"${path.relative(rootDir,reporterPath).replace(/\\/g,'/')}" > "${path.relative(rootDir,reportPath).replace(/\\/g,'/')}"`};
};

export const mapSystemExecutionCopyPath = (copyPath, sourceMap) => {
  if (!copyPath) return null;
  const name = path.posix.basename(copyPath.replaceAll('\\','/'));
  return Object.hasOwn(sourceMap, name) ? sourceMap[name] : null;
};

export const storeScenarioScreenshot = ({rootDir,source,runKey}) => {
  if(!source || typeof runKey !== 'string' || !/^[A-Za-z0-9_-]+$/.test(runKey)) return null;
  let data;
  if(typeof source==='object' && typeof source.body==='string') {
    if(source.body.length>20*1024*1024 || !/^[A-Za-z0-9+/]*={0,2}$/.test(source.body)) return null;
    data=Buffer.from(source.body,'base64');
  } else {
    if(typeof source!=='string') return null;
    const safeSource=containedPath(rootDir,path.relative(rootDir,source));
    if(!fs.existsSync(safeSource)) return null;
    data=fs.readFileSync(safeSource);
  }
  if(data.length > 15*1024*1024 || !data.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return null;
  const relative=path.posix.join('.covai-system-test','evidence',runKey,`${crypto.randomUUID()}.png`);
  const target=containedPath(rootDir,relative);
  fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,data);
  const operation = currentProjectOperation();
  if (operation?.flushingPreparedPublications) {
    const original = resolveSystemRepositoryRoot(path.join(operation.originalRootDir,operation.analysisRelative));
    const evidence = containedPath(original,relative);
    fs.mkdirSync(path.dirname(evidence),{recursive:true});
    if (!fs.existsSync(evidence)) fs.writeFileSync(evidence,data,{flag:'wx'});
    else if (!fs.readFileSync(evidence).equals(data)) throw new ServiceError('Screenshot evidence identity collision',409);
  }
  return relative;
};
