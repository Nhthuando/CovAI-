import { extractValidationFacts, buildTestDesignChecklist } from './systemValidationFacts.service.js';
import fs from 'node:fs';
import path from 'node:path';
import { parse as babelParse } from '@babel/parser';
import {startFullSystem} from './fullSystemLifecycle.service.js';
import {containedPath, readFullSystemConfig, resolveSystemRepositoryRoot} from './fullSystemConfig.service.js';
import {extractValidEndpoints} from './apiEndpointParser.service.js';
import {ServiceError} from '../utils/serviceError.js';
import {runtimeIgnoredDirectories} from './projectRuntimePlan.service.js';
import {fileURLToPath} from 'node:url';
import {prepareHardcodedBackendForwarding} from './hardcodedBackendOrigins.service.js';

const ignored = new Set([
  ...runtimeIgnoredDirectories,
  'node_modules',
  '.git',
  'dist',
  'build',
  'coverage',
  '.covai-temp',
  '.covai-system-test',
  'test-results',
]);

const sourceExtensions = new Set([
  '.js',
  '.jsx',
  '.ts',
  '.tsx',
  '.mjs',
  '.cjs',
  '.vue',
  '.svelte',
  '.html',
  // Server-rendered view templates (Express + EJS/Handlebars/Nunjucks).
  '.ejs',
  '.hbs',
  '.handlebars',
  '.njk',
  '.sql',
  '.prisma',
  '.json',
]);

const isStaticAsset = (pathStr) =>
  /\.(?:svg|png|jpe?g|gif|ico|webp|avif|css|js|mjs|cjs|map|json|woff2?|ttf|eot|otf|pdf|zip|gz|xml|txt)$/i.test(pathStr);

const isTestFile = (filePath) =>
  /(^|\/)(tests?|__tests__|e2e|cypress|playwright)\//i.test(filePath) ||
  /\.(test|spec|cy)\.[cm]?[jt]sx?$/i.test(filePath);

const uiExtensions = ['.jsx', '.tsx', '.js', '.ts', '.vue', '.svelte'];
const aliasExtensions = ['', '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.vue', '.svelte', '/index.js', '/index.jsx', '/index.ts', '/index.tsx', '/index.mjs'];
const appEntry = /\b(createRoot|ReactDOM\.render|hydrateRoot|createApp|new Vue)\s*\(/;
const mutationCall = /\b[\w$]*(?:axios|api|http|client|request|fetcher|apiRequest|fetchServerApi)[\w$]*\.(?:post|put|patch|delete)\s*\(|method\s*:\s*["'](?:POST|PUT|PATCH|DELETE)["']/i;

/**
 * Parses a Next.js App Router `app/.../page.{js,jsx,ts,tsx}` path into its URL route.
 * Supports root `app/page.jsx` -> `/`, route groups `(group)` (omitted from URL),
 * and skips private `_folder` or intercepting `(.)` routes.
 */
export const parseNextAppRoute = (rawFilePath = '') => {
  const norm = String(rawFilePath || '').replace(/\\/g, '/');
  const match = norm.match(/(?:^|\/)app(?:\/(.+))?\/page\.[cm]?[jt]sx?$/i);
  if (!match) return null;
  const rawMiddle = match[1] || '';
  if (!rawMiddle) return '/';
  const segments = rawMiddle.split('/').filter(Boolean);
  const urlSegments = [];
  for (const seg of segments) {
    if (seg.startsWith('_') || /^\(\.+\)/.test(seg)) return null;
    if (/^\([^)]+\)$/.test(seg) || seg.startsWith('@')) continue;
    urlSegments.push(seg);
  }
  return urlSegments.length === 0 ? '/' : `/${urlSegments.join('/')}`;
};

/**
 * Resolves relative (`./`, `../`) and common frontend workspace alias (`@/`, `~/`) imports
 * against a `hasFile(candidatePath)` predicate.
 */
export const resolveLocalOrAliasImport = (fromPath, specifier, hasFile) => {
  if (!specifier || typeof specifier !== 'string' || typeof hasFile !== 'function') return null;
  const normFrom = String(fromPath || '').replace(/\\/g, '/');
  const candidateBases = [];
  if (specifier.startsWith('.')) {
    candidateBases.push(path.posix.normalize(path.posix.join(path.posix.dirname(normFrom), specifier)));
  } else if (specifier.startsWith('@/') || specifier.startsWith('~/')) {
    const rest = specifier.slice(2);
    const srcIdx = normFrom.indexOf('/src/');
    if (srcIdx >= 0) {
      const pkgRoot = normFrom.slice(0, srcIdx);
      candidateBases.push(`${pkgRoot}/src/${rest}`, `${pkgRoot}/${rest}`);
    } else if (normFrom.startsWith('src/')) {
      candidateBases.push(`src/${rest}`, rest);
    }
    for (const prefix of ['src', 'apps/web/src', 'apps/frontend/src', 'apps/client/src', 'client/src', 'frontend/src', 'web/src', 'apps/web', 'client', 'frontend', 'web', '']) {
      const base = prefix ? `${prefix}/${rest}` : rest;
      if (!candidateBases.includes(base)) candidateBases.push(base);
    }
  } else {
    return null;
  }
  for (const base of candidateBases) {
    for (const ext of aliasExtensions) {
      const candidate = base + ext;
      if (hasFile(candidate)) return candidate;
    }
  }
  return null;
};

/**
 * Extracts literal pre-seeded test user credentials (`{ email, password, role }`)
 * from any repository `seed.{js,ts,mjs,cjs}` script without project-specific hardcoding.
 */
export const extractSeededAccounts = (rootDir) => {
  if (!rootDir || !fs.existsSync(rootDir)) return [];
  const seedCandidates = [
    'prisma/seed.js', 'prisma/seed.ts', 'prisma/seed.mjs', 'prisma/seed.cjs',
    'apps/api/prisma/seed.js', 'apps/api/prisma/seed.ts', 'apps/api/prisma/seed.mjs',
    'server/prisma/seed.js', 'server/prisma/seed.ts', 'backend/prisma/seed.js', 'backend/prisma/seed.ts',
    'src/seed.js', 'src/seed.ts', 'db/seed.js', 'db/seed.ts', 'seed.js', 'seed.ts',
  ];
  const accounts = [];
  const seenEmails = new Set();
  const propKeyName = (prop) =>
    prop?.type === 'ObjectProperty'
      ? prop.key?.name ?? prop.key?.value ?? null
      : null;
  const stringVal = (node) =>
    node?.type === 'StringLiteral'
      ? node.value
      : node?.type === 'TemplateLiteral' && node.expressions.length === 0
        ? node.quasis[0]?.value?.cooked ?? null
        : null;
  const extractHashCallArg = (node) => {
    const target = node?.type === 'AwaitExpression' ? node.argument : node;
    if (target?.type !== 'CallExpression') return null;
    const calleeName =
      target.callee?.type === 'Identifier'
        ? target.callee.name
        : target.callee?.type === 'MemberExpression'
          ? target.callee.property?.name ?? target.callee.property?.value
          : null;
    if (!calleeName || !/^(?:hash|hashSync)$/i.test(calleeName)) return null;
    return stringVal(target.arguments?.[0]);
  };

  for (const rel of seedCandidates) {
    const full = path.join(rootDir, rel);
    if (!fs.existsSync(full)) continue;
    let content = '';
    try {
      const stat = fs.statSync(full);
      if (!stat.isFile() || stat.size > 250_000) continue;
      content = fs.readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    let ast;
    try {
      ast = babelParse(content, { sourceType: 'unambiguous', plugins: ['typescript', 'jsx'] });
    } catch {
      continue;
    }

    const passwordVars = new Map();
    const objectNodes = [];
    const walkAst = (node) => {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && node.init) {
        const hashed = extractHashCallArg(node.init);
        const plain = stringVal(node.init);
        if (hashed && hashed.length >= 3) {
          passwordVars.set(node.id.name, hashed);
        } else if (plain && plain.length >= 3 && /(?:password|pass|pwd)/i.test(node.id.name)) {
          passwordVars.set(node.id.name, plain);
        }
      }
      if (node.type === 'ObjectExpression') {
        objectNodes.push(node);
      }
      for (const val of Object.values(node)) {
        if (Array.isArray(val)) for (const item of val) walkAst(item);
        else if (val?.type) walkAst(val);
      }
    };
    walkAst(ast.program);

    const readUserFields = (obj) => {
      let email = null;
      let password = null;
      let role = null;
      for (const prop of obj?.properties || []) {
        const k = propKeyName(prop);
        if (!k) continue;
        if (k === 'email') {
          const v = stringVal(prop.value);
          if (v && v.includes('@')) email = v.trim();
        } else if (k === 'role') {
          const v = stringVal(prop.value);
          if (v) role = v.trim();
        } else if (/^(?:password|passwordHash|hashedPassword|pass)$/i.test(k)) {
          const direct = stringVal(prop.value) || extractHashCallArg(prop.value);
          if (direct) password = direct;
          else if (prop.value?.type === 'Identifier' && passwordVars.has(prop.value.name)) {
            password = passwordVars.get(prop.value.name);
          }
        }
      }
      return { email, password, role };
    };

    // Pass 1: Direct user objects (`create: { email, passwordHash, role }` or seed arrays `[{ email, password, role }]`)
    for (const obj of objectNodes) {
      const { email, password, role } = readUserFields(obj);
      if (email && password && !seenEmails.has(email)) {
        seenEmails.add(email);
        accounts.push({ email, password, ...(role ? { role } : {}), source: rel });
      }
    }
    // Pass 2: `upsert({ where: { email }, update: { passwordHash, role }, create: { ... } })` where email is only in `where`
    for (const obj of objectNodes) {
      let whereObj = null;
      let dataObj = null;
      for (const prop of obj.properties || []) {
        const k = propKeyName(prop);
        if (k === 'where' && prop.value?.type === 'ObjectExpression') whereObj = prop.value;
        if ((k === 'create' || k === 'update' || k === 'data') && prop.value?.type === 'ObjectExpression') {
          dataObj = prop.value;
        }
      }
      if (!whereObj || !dataObj) continue;
      const w = readUserFields(whereObj);
      const d = readUserFields(dataObj);
      const email = d.email || w.email;
      const password = d.password;
      const role = d.role;
      if (email && password && !seenEmails.has(email)) {
        seenEmails.add(email);
        accounts.push({ email, password, ...(role ? { role } : {}), source: rel });
      }
    }
    if (accounts.length >= 8) break;
  }
  return accounts.slice(0, 8);
};

const cleanControlLabel = (label) => {
  const text = label?.replace(/\s+/g, ' ').trim();
  return text && text.length <= 40 && !/[{}]/.test(text) ? text : null;
};

const quotedAttribute = String.raw`"[^"]*"|'[^']*'`;
const expressionToken = String.raw`[^{}"'\x60]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\x60[^\x60]*\x60`;
const jsxAttribute = String.raw`\{(?:${expressionToken}|\{(?:${expressionToken}|\{(?:${expressionToken})*\})*\})*\}`;
const actionTags = new RegExp(
  String.raw`<([A-Za-z][\w.:-]*)(?=[\s/>])((?:[^<>"'{]|${quotedAttribute}|${jsxAttribute})*?)(/?>)`,
  'g',
);
const tagAttributes = new RegExp(
  String.raw`(?:^|\s)([^\s=]+)\s*=\s*(${quotedAttribute}|${jsxAttribute}|[^\s]+)`,
  'g',
);
const actionEvents = {
  click: 'onClick', submit: 'onSubmit', dblclick: 'onDoubleClick', input: 'onInput', change: 'onChange',
};

const harvestComponentActions = (content, isSvelte) => {
  const actions = new Map();
  for (const tag of content.matchAll(actionTags)) {
    const [, name, attributes, end] = tag;
    const attributesWithValues = [...attributes.matchAll(tagAttributes)];
    for (const [, attribute, value] of attributesWithValues) {
      const event = /^(?:onClick|onSubmit|onDoubleClick)$/.test(attribute)
        ? attribute
        : actionEvents[attribute.match(/^(?:@|v-on:|on:)(click|submit|dblclick)(?:[.|].*)?$/)?.[1]
          ?? (isSvelte ? attribute.match(/^on(click|submit|dblclick)$/)?.[1] : undefined)];
      if (!event) continue;

      const expression = value.replace(/^\{([\s\S]*)\}$|^(["'])([\s\S]*)\2$/, '$1$3').trim();
      const callback = expression.replace(/^(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*=>\s*/, '');
      const reference = expression.match(/^(?:[\w$]+\s*\.\s*)*([A-Za-z_$][\w$]*)$/)?.[1];
      const call = callback.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\x60[^\x60]*\x60/g, ' ')
        .match(/(?<![\w$])(?!(?:if|for|while|switch|catch|with|function|await|return|typeof)\b)([A-Za-z_$][\w$]*)\s*\(/);
      const handler = reference ?? call?.[1];
      if (!handler || actions.has(handler)) continue;

      const body = end === '>' && /^(?:button|a)$/i.test(name)
        ? content.slice(tag.index + tag[0].length).match(/^((?:(?!<\/)[\s\S])*)<\/(button|a)\s*>/i)
        : undefined;
      const buttonText = body?.[2].toLowerCase() === name.toLowerCase() ? body[1].replace(/<[^>]+>/g, '') : null;
      const aria = attributesWithValues.find(([, key]) => key.toLowerCase() === 'aria-label')?.[2];
      const ariaLabel = aria?.match(/^(["'])([\s\S]*)\1$/)?.[2];
      const label = cleanControlLabel(buttonText) ?? cleanControlLabel(ariaLabel);
      actions.set(handler, { handler, event, label });
      if (actions.size === 12) return [...actions.values()];
    }
  }
  return [...actions.values()];
};

// Plain HTML + JavaScript apps attach behaviour with addEventListener instead of JSX props.
const scriptExtensions = new Set(['.js', '.mjs', '.cjs', '.ts']);
const domListener = /([A-Za-z_$][\w$]*|document\s*\.\s*(?:querySelector|getElementById)\(\s*(["'`])([^"'`]+)\2\s*\))\s*(?:\?\.|\.)\s*addEventListener\(\s*(["'`])(click|submit|dblclick|input|change)\4\s*,\s*(async\s+)?(?:function\s*([A-Za-z_$][\w$]*)?|([A-Za-z_$][\w$]*)\s*[,)])?/g;
const toIdentifier = (text) => {
  const words = String(text || '').replace(/^[#.]/, '').split(/[^A-Za-z0-9]+/).filter(Boolean);
  return words.map(word => word[0].toUpperCase() + word.slice(1)).join('');
};

const harvestVanillaDomComponents = (files, alreadyHarvested) => {
  const htmlHasForm = [...files.values()].some(({ path: filePath, content }) =>
    /\.html?$/i.test(filePath) && !isTestFile(filePath.replace(/\\/g, '/')) && /<(?:input|textarea|select|form)\b/i.test(content));
  const components = [];
  const extensionRoots = browserExtensionRoots(files);
  for (const [filePath, { content, path: sourcePath }] of files) {
    if (!scriptExtensions.has(path.posix.extname(filePath).toLowerCase())) continue;
    if (alreadyHarvested.has(filePath) || isTestFile(filePath) || /(^|\/)(server|backend)\/|^api\//i.test(filePath)) continue;
    if (insideAny(filePath, extensionRoots)) continue;
    if (!/addEventListener\(/.test(content) || !/\bdocument\b/.test(content)) continue;
    const actions = new Map();
    for (const match of content.matchAll(domListener)) {
      const [, target, , selector, , event, , namedFunction, reference] = match;
      if (target === 'window') continue;
      const handler = reference || namedFunction || `${event}${toIdentifier(selector || target) || 'Page'}`;
      if (!/^[A-Za-z_$][\w$]*$/.test(handler) || actions.has(handler)) continue;
      actions.set(handler, { handler, event: actionEvents[event], label: selector ? cleanControlLabel(selector) : null });
      if (actions.size === 12) break;
    }
    if (!actions.size) continue;
    components.push({
      name: path.posix.basename(filePath, path.posix.extname(filePath)),
      filePath: sourcePath,
      handlers: [...new Set([...actions.values()].map(action => action.event))].sort(),
      controls: [],
      actions: [...actions.values()],
      hasForm: htmlHasForm || /\.value\b|FormData\(/.test(content),
      mutationApi: mutationCall.test(content),
    });
  }
  return components;
};

// HTML pages and server-rendered templates: inline on* handlers and <form> submissions.
const markupExtensions = new Set(['.html', '.htm', '.ejs', '.hbs', '.handlebars', '.njk']);
const inlineHandler = /\bon(click|submit|dblclick)\s*=\s*["']\s*(?:return\s+)?([A-Za-z_$][\w$.]*)\s*\(/gi;
const formTag = /<form\b([^>]*)>/gi;
const attributeValue = (attributes, name) =>
  attributes.match(new RegExp(String.raw`\b${name}\s*=\s*(["'])(.*?)\1`, 'i'))?.[2];

// Browser extensions (a folder with a manifest.json declaring manifest_version) are not part of the web app.
const browserExtensionRoots = (files) => [...files]
  .filter(([filePath, { content }]) => path.posix.basename(filePath) === 'manifest.json' && /"manifest_version"\s*:/.test(content))
  .map(([filePath]) => path.posix.dirname(filePath));
const insideAny = (filePath, roots) => roots.some(root => root === '.' || filePath.startsWith(root + '/'));

const harvestMarkupComponents = (files, { scriptHandlesSubmit = false, hasVanillaComponents = false } = {}) => {
  const components = [];
  const extensionRoots = browserExtensionRoots(files);
  for (const [filePath, { content, path: sourcePath }] of files) {
    if (!markupExtensions.has(path.posix.extname(filePath).toLowerCase()) || isTestFile(filePath)) continue;
    if (insideAny(filePath, extensionRoots)) continue;
    const actions = new Map();
    for (const [, event, callee] of content.matchAll(inlineHandler)) {
      const handler = callee.split('.').pop();
      if (!actions.has(handler)) actions.set(handler, { handler, event: actionEvents[event.toLowerCase()], label: null });
    }
    let mutatingForm = false;
    for (const [, attributes] of content.matchAll(formTag)) {
      const action = attributeValue(attributes, 'action');
      const method = (attributeValue(attributes, 'method') || 'get').toLowerCase();
      if (method !== 'get') mutatingForm = true;
      // A form without an action is submitted by page script; that listener is already one action.
      if (!action && scriptHandlesSubmit) continue;
      const handler = `submit${toIdentifier(action && !/[{}<%]/.test(action) ? action : '') || 'Form'}`;
      if (!actions.has(handler)) actions.set(handler, { handler, event: 'onSubmit', label: action && !/[{}<%]/.test(action) ? cleanControlLabel(action) : null });
    }
    const controls = [];
    for (const [, body] of content.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/gi)) {
      const label = cleanControlLabel(body.replace(/<[^>]+>/g, ''));
      if (label && !controls.includes(label)) controls.push(label);
      if (controls.length >= 6) break;
    }
    if (!actions.size && !hasVanillaComponents && /<(?:input|textarea|select|button)\b/i.test(content)) {
      const controlHandler = controls[0] ? `interact${toIdentifier(controls[0]) || 'Page'}` : 'interactPageControls';
      actions.set(controlHandler, { handler: controlHandler, event: 'onClick', label: controls[0] || null });
    }
    if (!actions.size) continue;
    components.push({
      name: path.posix.basename(filePath, path.posix.extname(filePath)),
      filePath: sourcePath,
      handlers: [...new Set([...actions.values()].map(action => action.event))].sort(),
      controls,
      actions: [...actions.values()].slice(0, 12),
      hasForm: /<(?:input|textarea|select|form)\b/i.test(content),
      mutationApi: mutatingForm || /name\s*=\s*["']_method["']/i.test(content) || mutationCall.test(content),
    });
  }
  return components;
};

// Express apps that render pages on the server expose their pages as GET handlers calling res.render/sendFile.
const serverRenderedPageRoutes = (sourceCode, endpoints) => {
  const contents = new Map(sourceCode.map(file => [String(file.path).replace(/\\/g, '/'), file.content || '']));
  const nextRoute = /^\s*(?:router|app|[A-Za-z_$][\w$]*Router)\s*\.\s*(?:get|post|put|patch|delete|use|all|route)\s*\(/;
  const routes = new Set();
  for (const endpoint of endpoints || []) {
    if (String(endpoint?.method || '').toUpperCase() !== 'GET') continue;
    const route = endpoint.fullPath || endpoint.path;
    if (typeof route !== 'string' || !route.startsWith('/') || /^\/api(\/|$)/i.test(route) || route.includes('*')) continue;
    const content = contents.get(String(endpoint.sourceFile || '').replace(/\\/g, '/'));
    const start = Number(endpoint.sourceLine);
    if (!content || !Number.isInteger(start) || start < 1) continue;
    const lines = content.split(/\r?\n/).slice(start - 1, start + 40);
    const end = lines.findIndex((line, index) => index > 0 && nextRoute.test(line));
    const handler = (end === -1 ? lines : lines.slice(0, end)).join('\n');
    if (/\bres\s*\.\s*(?:render|sendFile)\s*\(/.test(handler)) routes.add(route.replace(/\/+$/, '') || '/');
  }
  return [...routes];
};

const harvestInteractiveComponents = (sourceCode) => {
  const files = new Map(sourceCode
    .filter(({ path: filePath, content }) => typeof filePath === 'string' && typeof content === 'string')
    .map(file => [file.path.replace(/\\/g, '/'), file]));
  const uiFiles = new Map([...files].filter(([filePath, { content }]) =>
    uiExtensions.includes(path.posix.extname(filePath).toLowerCase()) &&
    !isTestFile(filePath) &&
    !/(^|\/)(server|backend)\/|^api\//i.test(filePath) &&
    /<[A-Za-z][\w.]*[\s>\/]/.test(content),
  ));
  const importsByFile = new Map();
  const entries = [];
  for (const [filePath, { content }] of uiFiles) {
    if (appEntry.test(content)) entries.push(filePath);
    const imports = [];
    const localOrAliasImport = /\b(?:import\s+[^"'`;()]+?\s+from\s*|(?:import|require)\s*\(\s*)["']((?:\.|@\/|~\/)[^"']+)["']/g;
    for (const [, specifier] of content.matchAll(localOrAliasImport)) {
      const resolved = resolveLocalOrAliasImport(filePath, specifier, (candidate) => files.has(candidate));
      if (resolved && !imports.includes(resolved)) imports.push(resolved);
    }
    importsByFile.set(filePath, imports);
  }

  const reachable = new Set(entries.length ? entries : uiFiles.keys());
  // Set iteration also visits paths added by previously visited files.
  for (const filePath of reachable) {
    for (const importedPath of importsByFile.get(filePath)) {
      if (uiFiles.has(importedPath)) reachable.add(importedPath);
    }
  }

  const isStaticallyUnreachableControlledModal = (targetPath, content) => {
    // Detect controlled modals/drawers that bail out when a visibility prop is falsy.
    const guardMatch = content.match(/\bif\s*\(\s*!\s*(isOpen|open|show|visible)\s*\)\s*return\s+null\b/);
    if (!guardMatch) return false;
    const visProp = guardMatch[1];
    // If the component defaults its visibility prop to true, it is reachable.
    if (new RegExp(`\\b${visProp}\\s*=\\s*true\\b`).test(content)) return false;

    const componentName = path.posix.basename(targetPath, path.posix.extname(targetPath));
    const importers = [];
    for (const [parentPath, deps] of importsByFile.entries()) {
      if (parentPath !== targetPath && deps.includes(targetPath)) {
        importers.push(parentPath);
      }
    }
    if (!importers.length) return false;

    let renderedInAnyParent = false;
      for (const parentPath of importers) {
      const parentContent = uiFiles.get(parentPath)?.content || '';
      const jsxTagRe = new RegExp(`<${componentName}\\b((?:[^>"'{]|"[^"]*"|'[^']*'|\\{(?:[^{}]|\\{[^{}]*\\})*\\})*?)(?:\\/>|>)`, 'g');
      const matches = [...parentContent.matchAll(jsxTagRe)];
      if (!matches.length) continue;
      renderedInAnyParent = true;

      for (const [, attrs] of matches) {
        const propMatch = attrs.match(new RegExp(`\\b${visProp}\\s*=\\s*\\{\\s*([^}]+?)\\s*\\}`));
        if (!propMatch) return false; // Uncontrolled or truthy shorthand prop
        const expr = propMatch[1].trim();
        if (expr === 'false') continue;
        if (!/^[A-Za-z_$][\w$]*$/.test(expr)) return false; // Complex expression — assume reachable

        const stateRe = new RegExp(`const\\s*\\[\\s*${expr}\\s*,\\s*([A-Za-z_$][\\w$]*)\\s*\\]\\s*=\\s*(?:React\\.)?useState\\s*\\(\\s*false\\s*\\)`);
        const stateMatch = parentContent.match(stateRe);
        if (!stateMatch) return false; // Initialized true or from props/context — assume reachable

        const setter = stateMatch[1];
        // Find all calls that could turn the modal open (not setter(false)).
        const openCallRe = new RegExp(`\\b${setter}\\s*\\(\\s*(?!false\\s*\\))[^)]+\\)`, 'g');
        const openCalls = [...parentContent.matchAll(openCallRe)];
        if (!openCalls.length) continue; // Setter is never called with a truthy value

        // Check if every open call only lives inside a callback prop passed to a child
        // component that never references that prop name (e.g. <Navbar onOpenLogin={() => setIsLoginOpen(true)} />).
        let anyReachableOpener = false;
        const parentDeps = importsByFile.get(parentPath) || [];
        for (const call of openCalls) {
          const prefix = parentContent.slice(Math.max(0, call.index - 400), call.index);
          const childPropMatch = prefix.match(/<([A-Z][\w]*)\b(?:[^>"'{]|"[^"]*"|'[^']*'|\{(?:[^{}]|\{[^{}]*\})*\})*?\b([A-Za-z_$][\w$]*)\s*=\s*\{\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*(?:\{\s*)?$/);
          if (!childPropMatch) {
            anyReachableOpener = true;
            break;
          }
          const [, childTag, childPropName] = childPropMatch;
          const childPath = parentDeps.find((dep) => path.posix.basename(dep, path.posix.extname(dep)) === childTag);
          const childContent = childPath ? uiFiles.get(childPath)?.content || '' : '';
          const propUsedInChild = new RegExp(`(?:\\b${childPropName}\\s*(?:\\?\\.)?\\(|=\\s*\\{\\s*${childPropName}\\s*\\}|:\\s*${childPropName}\\b)`).test(childContent);
          if (!childContent || propUsedInChild) {
            anyReachableOpener = true;
            break;
          }
        }
        if (anyReachableOpener) return false;
      }
    }
    return renderedInAnyParent;
  };

  const components = [];
  const unreachableComponentPaths = new Set();
  const nameCounts = new Map();
  for (const filePath of [...reachable].sort()) {
    const { content, path: sourcePath } = uiFiles.get(filePath);
    if (isStaticallyUnreachableControlledModal(filePath, content)) {
      unreachableComponentPaths.add(filePath);
      unreachableComponentPaths.add(sourcePath);
    }
  }

  // Compute general static JSX navigation hints via BFS from app entries so tests
  // know which exact UI buttons switch views/tabs or open drawers/floating widgets.
  const extractFileButtons = (jsxContent) => {
    const found = [];
    const buttonRe = /<button\b((?:[^>"'{]|"[^"]*"|'[^']*'|\{(?:[^{}]|\{[^{}]*\})*\})*?)(?:\/>|>([\s\S]*?)<\/button\s*>)/gi;
    for (const match of jsxContent.matchAll(buttonRe)) {
      const attrs = match[1] || '';
      const body = match[2] || '';
      const before = jsxContent.slice(Math.max(0, match.index - 220), match.index);
      const mobileHidden =
        /\b(?:md|lg|sm):hidden\b/.test(attrs) ||
        /\b(?:md|lg|sm):hidden\b[^<]*(?:<button\b[\s\S]*?<\/button\s*>\s*)*$/i.test(before);
      const onClickAttr = attrs.match(/\bonClick\s*=\s*\{((?:[^{}]|\{[^{}]*\})*)\}/)?.[1] || '';
      const textLabel = cleanControlLabel(body.replace(/<[^>]+>/g, ' '));
      const ariaLabel = cleanControlLabel(attrs.match(/\baria-label\s*=\s*(["'])(.*?)\1/i)?.[2] || '');
      const titleLabel = cleanControlLabel(attrs.match(/\btitle\s*=\s*(["'])(.*?)\1/i)?.[2] || '');
      const label = textLabel || ariaLabel || titleLabel || '';
      if (!label || !onClickAttr) continue;
      found.push({ label, hasText: Boolean(textLabel), mobileHidden, onClick: onClickAttr });
    }
    // Prefer visible desktop buttons with text over mobile-only icon buttons.
    found.sort((a, b) => Number(a.mobileHidden) - Number(b.mobileHidden) || Number(b.hasText) - Number(a.hasText));
    return found;
  };

  const parseUseStates = (jsxContent) => {
    const map = new Map();
    const re = /\bconst\s*\[\s*([A-Za-z_$][\w$]*)\s*,\s*([A-Za-z_$][\w$]*)\s*\]\s*=\s*(?:React\.)?useState\s*\(\s*(?:(['"])([^'"]*)\3|(true|false|null))\s*\)/g;
    for (const [, stateVar, setter, , strVal, kwVal] of jsxContent.matchAll(re)) {
      const initial = strVal !== undefined ? strVal : kwVal === 'true' ? true : kwVal === 'false' ? false : null;
      map.set(stateVar, { setter, initial });
    }
    return map;
  };

  const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const buttonsCache = new Map();
  const getButtons = (fp) => {
    if (!buttonsCache.has(fp)) buttonsCache.set(fp, extractFileButtons(uiFiles.get(fp)?.content || ''));
    return buttonsCache.get(fp);
  };

  const findTriggerStep = (parentPath, stateVar, setter, targetVal) => {
    const parentContent = uiFiles.get(parentPath)?.content || '';
    const parentDeps = importsByFile.get(parentPath) || [];
    const escSetter = escapeRegex(setter);

    if (typeof targetVal === 'string') {
      const escVal = escapeRegex(targetVal);
      const wrappers = [setter];
      const wrapperRe = new RegExp(`(?:const|function)\\s+([a-z_$][\\w$]*)\\s*(?:=\\s*(?:async\\s*)?\\([^)]*\\)\\s*=>|\\([^)]*\\))\\s*\\{[\\s\\S]{0,400}?\\b${escSetter}\\s*\\(`, 'g');
      for (const [, fnName] of parentContent.matchAll(wrapperRe)) {
        if (!wrappers.includes(fnName)) wrappers.push(fnName);
      }
      const triggerPattern = wrappers.map(escapeRegex).join('|');
      const directRe = new RegExp(`\\b(?:${triggerPattern})\\s*\\(\\s*(['"])${escVal}\\1\\s*\\)`);
      const directBtn = getButtons(parentPath).find((b) => directRe.test(b.onClick));
      if (directBtn) return `click button "${directBtn.label}"`;

      const childPropRe = new RegExp(`<([A-Z][\\w]*)\\b((?:[^>"'{]|"[^"]*"|'[^']*'|\\{(?:[^{}]|\\{[^{}]*\\})*\\})*?)\\b([A-Za-z_$][\\w$]*)\\s*=\\s*\\{\\s*(?:${triggerPattern})\\s*\\}`, 'g');
      for (const [, childTag, , propName] of parentContent.matchAll(childPropRe)) {
        const childPath = parentDeps.find((dep) => path.posix.basename(dep, path.posix.extname(dep)) === childTag);
        if (!childPath || !uiFiles.has(childPath)) continue;
        const childContent = uiFiles.get(childPath).content;
        const escProp = escapeRegex(propName);
        const childTriggers = [propName];
        const childHelperRe = new RegExp(`(?:const|function)\\s+([a-z_$][\\w$]*)\\s*(?:=\\s*(?:async\\s*)?\\([^)]*\\)\\s*=>|\\([^)]*\\))\\s*\\{[\\s\\S]{0,400}?\\b${escProp}\\s*\\(\\s*(['"])${escVal}\\2`, 'g');
        for (const [, fnName] of childContent.matchAll(childHelperRe)) {
          if (!childTriggers.includes(fnName)) childTriggers.push(fnName);
        }
        const childDirectRe = new RegExp(`\\b${escProp}\\s*\\(\\s*(['"])${escVal}\\1\\s*\\)`);
        const childBtn = getButtons(childPath).find((b) => childDirectRe.test(b.onClick))
          || (childTriggers.length > 1
            ? getButtons(childPath).find((b) => new RegExp(`\\b(?:${childTriggers.slice(1).map(escapeRegex).join('|')})\\s*\\(\\s*(['"])${escVal}\\1\\s*\\)`).test(b.onClick))
            : null);
        if (childBtn) return `click button "${childBtn.label}"`;
      }
      return null;
    }

    if (targetVal === true) {
      const escVar = escapeRegex(stateVar);
      const openers = [setter];
      const openFnRe = new RegExp(`(?:const|function)\\s+([a-z_$][\\w$]*)\\s*(?:=\\s*(?:async\\s*)?\\([^)]*\\)\\s*=>|\\([^)]*\\))\\s*\\{[\\s\\S]{0,500}?\\b${escSetter}\\s*\\(\\s*(?:true|!\\s*${escVar}|\\(?\\s*[A-Za-z_$][\\w$]*\\s*\\)?\\s*=>\\s*!)`, 'g');
      for (const [, fnName] of parentContent.matchAll(openFnRe)) {
        if (!openers.includes(fnName)) openers.push(fnName);
      }
      const directOpenRe = new RegExp(`\\b${escSetter}\\s*\\(\\s*(?:true|!\\s*${escVar}|\\(?\\s*[A-Za-z_$][\\w$]*\\s*\\)?\\s*=>\\s*!)`);
      const openerRefRe = openers.length > 1
        ? new RegExp(`(?:^\\s*(?:${openers.slice(1).map(escapeRegex).join('|')})\\s*$|\\b(?:${openers.slice(1).map(escapeRegex).join('|')})\\s*\\()`)
        : null;
      const directBtn = getButtons(parentPath).find((b) => directOpenRe.test(b.onClick) || (openerRefRe && openerRefRe.test(b.onClick)));
      if (directBtn) return `click button "${directBtn.label}"`;

      const siblingPropRe = new RegExp(`<([A-Z][\\w]*)\\b((?:[^>"'{]|"[^"]*"|'[^']*'|\\{(?:[^{}]|\\{[^{}]*\\})*\\})*?)\\b([A-Za-z_$][\\w$]*)\\s*=\\s*\\{\\s*(?:(?:\\([^)]*\\)|[A-Za-z_$][\\w$]*)\\s*=>\\s*\\{?\\s*${escSetter}\\s*\\(\\s*true\\s*\\)|(?:${openers.slice(1).map(escapeRegex).join('|') || '__covai_none__'}))`, 'g');
      for (const [, siblingTag, , propName] of parentContent.matchAll(siblingPropRe)) {
        const siblingPath = parentDeps.find((dep) => path.posix.basename(dep, path.posix.extname(dep)) === siblingTag);
        if (!siblingPath || !uiFiles.has(siblingPath)) continue;
        const escProp = escapeRegex(propName);
        const siblingBtnRe = new RegExp(`(?:^\\s*${escProp}\\s*$|\\b${escProp}\\s*\\()`);
        const siblingBtn = getButtons(siblingPath).find((b) => siblingBtnRe.test(b.onClick));
        if (siblingBtn) return `click button "${siblingBtn.label}"`;
      }
      return null;
    }
    return null;
  };

  const stepsByPath = new Map();
  if (entries.length) {
    const navQueue = [];
    for (const entry of entries) {
      stepsByPath.set(entry, []);
      navQueue.push(entry);
    }
    for (let qi = 0; qi < navQueue.length && qi < 200; qi++) {
      const parentPath = navQueue[qi];
      const parentSteps = stepsByPath.get(parentPath) || [];
      const parentContent = uiFiles.get(parentPath)?.content || '';
      const states = parseUseStates(parentContent);
      for (const childPath of importsByFile.get(parentPath) || []) {
        if (!uiFiles.has(childPath) || unreachableComponentPaths.has(childPath)) continue;
        const childTag = path.posix.basename(childPath, path.posix.extname(childPath));
        const tagRe = new RegExp(`<${escapeRegex(childTag)}\\b((?:[^>"'{]|"[^"]*"|'[^']*'|\\{(?:[^{}]|\\{[^{}]*\\})*\\})*?)(?:\\/>|>)`, 'g');
        const tagMatch = tagRe.exec(parentContent);
        let edgeStep = null;
        if (tagMatch) {
          const attrs = tagMatch[1] || '';
          const visMatch = attrs.match(/\b(?:isOpen|open|show|visible)\s*=\s*\{\s*([A-Za-z_$][\w$]*)\s*\}/);
          if (visMatch && states.get(visMatch[1])?.initial === false) {
            edgeStep = findTriggerStep(parentPath, visMatch[1], states.get(visMatch[1]).setter, true);
          } else {
            const beforeTag = parentContent.slice(Math.max(0, tagMatch.index - 350), tagMatch.index);
            const eqMatches = [...beforeTag.matchAll(/\b([A-Za-z_$][\w$]*)\s*===\s*(['"])([^'"]+)\2\s*(?:&&|\?)/g)];
            const lastEq = eqMatches.at(-1);
            if (lastEq && states.has(lastEq[1])) {
              const st = states.get(lastEq[1]);
              if (st.initial !== lastEq[3]) {
                edgeStep = findTriggerStep(parentPath, lastEq[1], st.setter, lastEq[3]);
              }
            } else {
              const boolMatches = [...beforeTag.matchAll(/\{\s*([A-Za-z_$][\w$]*)\s*(?:&&|\?)/g)];
              const lastBool = boolMatches.at(-1);
              if (lastBool && states.get(lastBool[1])?.initial === false) {
                edgeStep = findTriggerStep(parentPath, lastBool[1], states.get(lastBool[1]).setter, true);
              }
            }
          }
        }
        const candidateSteps = edgeStep ? [...parentSteps, edgeStep] : [...parentSteps];
        const existing = stepsByPath.get(childPath);
        if (!existing || candidateSteps.length < existing.length) {
          stepsByPath.set(childPath, candidateSteps);
          navQueue.push(childPath);
        }
      }
    }
  }

  const rootDefaultViews = [];
  for (const filePath of [...reachable].sort()) {
    const { content, path: sourcePath } = uiFiles.get(filePath);
    if (unreachableComponentPaths.has(filePath)) {
      continue;
    }
    const handlers = new Set();
    for (const [, handler] of content.matchAll(/(?:^|\s)(onClick|onSubmit|onChange|onInput|onKeyDown|onBlur)\s*=/g)) {
      handlers.add(handler);
    }
    for (const [, event] of content.matchAll(/(?:^|\s)(?:@|v-on:|on:)(click|submit|change|input)(?=[\s=>.]|$)/g)) {
      handlers.add('on' + event[0].toUpperCase() + event.slice(1));
    }
    const actions = harvestComponentActions(content, /\.svelte$/i.test(filePath));
    if (!handlers.size && !actions.length) {
      const navSteps = stepsByPath.get(filePath);
      if (Array.isArray(navSteps) && navSteps.length === 0) {
        const headings = [];
        for (const [, rawHeading] of content.matchAll(/<h[12]\b[^>]*>([^<{]+)<\/h[12]>/gi)) {
          const cleaned = cleanControlLabel(rawHeading);
          if (cleaned && !headings.includes(cleaned)) headings.push(cleaned);
          if (headings.length === 2) break;
        }
        if (headings.length > 0) {
          rootDefaultViews.push({
            name: path.posix.basename(filePath, path.posix.extname(filePath)),
            filePath: sourcePath,
            headings,
          });
        }
      }
      continue;
    }

    const controls = new Set();
    const buttons = /<button\b((?:[^>"'{]|"[^"]*"|'[^']*'|\{(?:[^{}]|\{[^{}]*\})*\})*?)(?:\/>|>([\s\S]*?)<\/button\s*>|>)/gi;
    for (const [, attributes, body] of content.matchAll(buttons)) {
      const label = attributes.match(/\saria-label\s*=\s*(["'])(.*?)\1/i)?.[2];
      for (const candidate of [body?.replace(/<[^>]+>/g, ''), label]) {
        const control = cleanControlLabel(candidate);
        if (control) controls.add(control);
        if (controls.size === 6) break;
      }
      if (controls.size === 6) break;
    }

    const name = path.posix.basename(filePath, path.posix.extname(filePath));
    nameCounts.set(name, (nameCounts.get(name) || 0) + 1);
    const navSteps = stepsByPath.get(filePath);
    components.push({
      name,
      filePath: sourcePath,
      handlers: [...handlers].sort(),
      controls: [...controls],
      actions,
      hasForm: /<(?:input|textarea|select|form)\b|\bcontentEditable\b/i.test(content),
      mutationApi: mutationCall.test(content) ||
        importsByFile.get(filePath).some(importedPath => mutationCall.test(files.get(importedPath).content)),
      ...(navSteps
        ? {
            navigationSteps: navSteps,
            navigationHint: navSteps.length > 0 ? navSteps.join(' -> ') : 'rendered on "/" by default',
          }
        : {}),
    });
  }

  // SPA projects (React/Vue entry found) keep all UI in components; stray HTML pages or scripts
  // (extension popups, demos) are not part of the app. Plain HTML/JS and server-rendered apps use the scanners below.
  if (!entries.length) {
    const vanilla = harvestVanillaDomComponents(files, new Set(components.map(component => component.filePath.replace(/\\/g, '/'))));
    components.push(...vanilla);
    components.push(...harvestMarkupComponents(files, {
      scriptHandlesSubmit: vanilla.some(component => component.actions.some(action => action.event === 'onSubmit')),
      hasVanillaComponents: vanilla.length > 0,
    }));
  }
  nameCounts.clear();
  for (const component of components) nameCounts.set(component.name, (nameCounts.get(component.name) || 0) + 1);

  const finalComponents = components.slice(0, 40).map(component => {
    if (nameCounts.get(component.name) === 1) return component;
    const parent = path.posix.basename(path.posix.dirname(component.filePath.replace(/\\/g, '/')));
    return { ...component, name: parent + '/' + component.name };
  });
  Object.defineProperty(finalComponents, 'unreachablePaths', {
    value: unreachableComponentPaths,
    enumerable: false,
  });
  Object.defineProperty(finalComponents, 'rootDefaultViews', {
    value: rootDefaultViews,
    enumerable: false,
  });
  return finalComponents;
};

/**
 * Scans application source code to harvest frontend routes, UI actions, components, and API calls.
 *
 * @param {Array<{ path: string, content: string }>} sourceCode
 * @returns {{ routes: string[], clientApiCalls: string[], uiActions: Array<Object>, interactiveComponents: Array<Object> }}
 */
export const harvestFrontendContext = (sourceCode = []) => {
  const routes = new Set(['/']);
  const isNextProject = sourceCode.some(({ path: filePath, content }) => {
    if (/(?:^|[\\/])next\.config\.(?:js|mjs|ts|cjs)$/i.test(filePath)) return true;
    if (!/(?:^|[\\/])package\.json$/i.test(filePath)) return false;
    try {
      const { dependencies, devDependencies } = JSON.parse(content) ?? {};
      return Object.hasOwn(dependencies ?? {}, 'next') || Object.hasOwn(devDependencies ?? {}, 'next');
    } catch {
      return false;
    }
  });

  const addCandidateRoute = (candidate) => {
    if (!candidate || typeof candidate !== 'string') return;
    const pathOnly = candidate.split('?')[0].split('#')[0].trim();
    if (
      !pathOnly ||
      pathOnly.startsWith('http') ||
      pathOnly.startsWith('//') ||
      pathOnly.startsWith('/api') ||
      pathOnly.startsWith('api/') ||
      pathOnly.includes('*') ||
      pathOnly.startsWith(':') ||
      // Template placeholders (`/todos/edit/{{id}}`, `<%= id %>`, `${id}`) are not navigable routes.
      /\{\{|<%|\$\{/.test(pathOnly) ||
      isStaticAsset(pathOnly)
    ) {
      return;
    }
    const route = pathOnly.startsWith('/') ? pathOnly : `/${pathOnly}`;
    // `/index.html` is the same page as `/`; keep one route per page.
    routes.add(route.replace(/\/index\.html?$/i, '') || '/');
  };
  const clientApiCalls = new Set();
  const uiActions = [];

  for (const file of sourceCode) {
    const { path: filePath, content } = file;
    if (!content || typeof content !== 'string') continue;

    // 1. Detect Routes:
    const routeFilePath = typeof filePath === 'string' ? filePath.replace(/\\/g, '/') : '';
    const testFile = isTestFile(routeFilePath);
    const addRoute = (candidate) => {
      if (!testFile) addCandidateRoute(candidate);
    };
    if (!testFile) {
      const pathnamePrefix = /\bpathname\.startsWith\(\s*["'`](\/[^"'`]*)["'`]/g;
      const manualRoutes = [
        /\bpathname\s*(?:===|==)\s*["'`](\/[^"'`]*)["'`]/g,
        pathnamePrefix,
        /\b(?:navigate|history\.push|history\.replace|router\.push|router\.replace)\(\s*["'`](\/[^"'`]*)["'`]/g,
        /\blocation\.(?:href|pathname)\s*=\s*["'`](\/[^"'`]*)["'`]/g,
      ];
      for (const pattern of manualRoutes) {
        for (const [, route] of content.matchAll(pattern)) {
          if (!route.includes('${')) addRoute(pattern === pathnamePrefix ? route.replace(/\/$/, '') || '/' : route);
        }
      }
    }
    // React Router: <Route path="/login" ... /> or path: "/login" or path: '/login'
    const routeRegex =
      /(?:<Route\s+[^>]*path=["']([^"']+)["']|path\s*:\s*["']([^"']+)["'])/g;
    let match;
    while ((match = routeRegex.exec(content)) !== null) {
      const route = match[1] || match[2];
      if (
        route &&
        !route.startsWith('http') &&
        !route.includes('*') &&
        !route.startsWith(':')
      ) {
        addRoute(route);
      }
    }

    // Next.js pages/app router structure
    if (isNextProject && /(?:^|\/)pages\/(.+)\.(?:jsx|tsx|js|ts)$/i.test(routeFilePath)) {
      const pageMatch = routeFilePath.match(/(?:^|\/)pages\/(.+)\.(?:jsx|tsx|js|ts)$/i);
      if (
        pageMatch &&
        pageMatch[1] &&
        !pageMatch[1].startsWith('_') &&
        !pageMatch[1].startsWith('api/')
      ) {
        const routePath =
          pageMatch[1] === 'index'
            ? '/'
            : `/${pageMatch[1].replace(/\/index$/, '')}`;
        addRoute(routePath);
      }
    }
    if (isNextProject) {
      const nextAppRoute = parseNextAppRoute(routeFilePath);
      if (nextAppRoute) addRoute(nextAppRoute);
    }

    // Component Link navigation: <Link to="/...">, <Link href="/...">, <router-link to="/...">, <NuxtLink to="/...">
    // (Notice: case-sensitive tag name so it won't match HTML <link rel="icon" href="...">)
    const componentLinkRegex =
      /<(?:router-link|NuxtLink|Link)\s+[^>]*(?:to|href)=["']([^"']+)["']/g;
    while ((match = componentLinkRegex.exec(content)) !== null) {
      addRoute(match[1]);
    }

    // HTML anchor navigation: <a href="/...">
    const anchorRegex = /<a\s+[^>]*href=["']([^"']+)["']/gi;
    while ((match = anchorRegex.exec(content)) !== null) {
      addRoute(match[1]);
    }

    // 2. Detect Client API calls (including wrapper helpers like apiRequest('/api/...'), fetchServerApi('/api/...')):
    const apiRegex =
      /(?:fetch|fetchServerApi|apiRequest|apiFetch|request|axios(?:\.get|\.post|\.put|\.delete|\.patch)?|(?:api|http|client)(?:\.get|\.post|\.put|\.delete|\.patch)?)\s*\(\s*[`"']([^`"']+)[`"']/g;
    while ((match = apiRegex.exec(content)) !== null) {
      const endpoint = match[1];
      if (
        endpoint &&
        (endpoint.startsWith('/api') ||
          endpoint.startsWith('api/') ||
          endpoint.includes('/api/'))
      ) {
        clientApiCalls.add(endpoint);
      }
    }

    // 3. Detect UI Actions (buttons, inputs, forms)
    if (
      /\.(?:jsx?|tsx?|vue|svelte|html)$/i.test(filePath)
    ) {
      const buttons = [];
      const inputs = [];

      const buttonRegex = /<button[^>]*>([\s\S]*?)<\/button>/gi;
      while ((match = buttonRegex.exec(content)) !== null) {
        const text = match[1].replace(/<[^>]+>/g, '').trim();
        if (text && text.length < 40 && !buttons.includes(text)) {
          buttons.push(text);
        }
      }

      const inputRegex =
        /<input[^>]+(?:placeholder|name)=["']([^"']+)["'][^>]*>/gi;
      while ((match = inputRegex.exec(content)) !== null) {
        const inputField = match[1].trim();
        if (inputField && !inputs.includes(inputField)) {
          inputs.push(inputField);
        }
      }

      if (buttons.length > 0 || inputs.length > 0) {
        uiActions.push({
          component: path.basename(filePath),
          filePath,
          buttons: buttons.slice(0, 8),
          inputs: inputs.slice(0, 8),
        });
      }
    }
  }

  const interactiveComponents = harvestInteractiveComponents(sourceCode);
  const unreachablePaths = interactiveComponents?.unreachablePaths;
  const reachableUiActions = unreachablePaths?.size
    ? uiActions.filter((action) => !unreachablePaths.has(action.filePath) && !unreachablePaths.has(String(action.filePath || '').replace(/\\/g, '/')))
    : uiActions;

  return {
    routes: Array.from(routes).sort(),
    clientApiCalls: Array.from(clientApiCalls).sort(),
    uiActions: reachableUiActions.slice(0, 20),
    interactiveComponents,
  };
};

/**
 * Collects application context for system test generation from a repository snapshot.
 *
 * @param {string} rootDir
 * @param {number} maxCharacters
 * @returns {Object} Harvested context with sourceCode, routes, uiActions, backendEndpoints
 */
export const collectSystemGenerationContext = (
  rootDir,
  maxCharacters = 900000,
) => {
  if (typeof rootDir !== 'string' || !fs.existsSync(rootDir)) {
    throw new ServiceError(
      'The imported snapshot is not ready for system-test generation.',
      409,
    );
  }

  rootDir = resolveSystemRepositoryRoot(rootDir);

  // Gracefully read configuration if present, otherwise auto-detect
  let configuration = null;
  try {
    configuration = readFullSystemConfig(rootDir);
  } catch {
    const hasClient = fs.existsSync(path.join(rootDir, 'client'));
    configuration = {
      isAutoDetected: true,
      frontend: { directory: hasClient ? 'client' : '.' },
      backend: { directory: fs.existsSync(path.join(rootDir, 'server')) ? 'server' : '.' },
    };
  }

  const files = [];
  const walk = (directory) => {
    let entries;
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (
        entry.isSymbolicLink() ||
        ignored.has(entry.name) ||
        entry.name.startsWith('.env')
      )
        continue;
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(file);
        continue;
      }
      const relative = path.relative(rootDir, file).replace(/\\/g, '/');
      if (['package-lock.json','yarn.lock','pnpm-lock.yaml','bun.lock','bun.lockb'].includes(entry.name)) continue;
      if (/^(?:playwright|cypress)\.config\./.test(entry.name)) continue;
      if (/\.(test|spec|cy)\./.test(entry.name) || !entry.isFile()) continue;
      if (
        !sourceExtensions.has(path.extname(file)) &&
        entry.name !== 'package.json' &&
        relative !== '.covai/system-test.json'
      )
        continue;
      try {
        files.push({ path: relative, size: fs.statSync(file).size });
      } catch {
        // Ignore file stat errors
      }
    }
  };
  walk(rootDir);

  // Tiered priority so Frontend pages/layouts/components/i18n are never starved by backend modules or raw SQL migrations
  const hasPrismaSchema = files.some((f) => /\.prisma$/i.test(f.path));
  const priority = (file) => {
    const p = file.path;
    if (hasPrismaSchema && /(?:^|\/)migrations\/.+\.sql$/i.test(p)) return 4;
    if (
      /(?:^|\/)(?:package\.json|\.covai\/system-test\.json)$/i.test(p) ||
      /(?:^|\/)(?:app\/(?:.+\/)?(?:page|layout)|pages\/.+|views\/.+|screens\/.+|App)\.[cm]?[jt]sx?$/i.test(p)
    ) {
      return 0;
    }
    if (
      /\.(?:jsx|tsx|vue|svelte|html|htm|ejs|hbs|handlebars|njk)$/i.test(p) ||
      /(?:^|\/)(?:i18n|locales?|dictionaries)\/[^/]+\.[cm]?[jt]s$/i.test(p) ||
      /(?:^|\/)(?:lib|utils)\/(?:api-client|api|auth)[^/]*\.[cm]?[jt]s$/i.test(p)
    ) {
      return 1;
    }
    if (/(?:route|controller)s?\.[cm]?[jt]s$|\.prisma$|(?:^|\/)seed\.[cm]?[jt]s$/i.test(p)) {
      return 2;
    }
    if (/\.sql$/i.test(p)) return 4;
    return 3;
  };
  files.sort((a, b) => priority(a) - priority(b) || a.path.localeCompare(b.path));

  const sourceCode = [];
  const omittedFiles = [];
  let characters = 0;

  for (const file of files) {
    if (file.size > maxCharacters || characters + file.size > maxCharacters) {
      omittedFiles.push(file.path);
      continue;
    }
    try {
      const full = path.join(rootDir, file.path);
      const content = fs.readFileSync(full, 'utf8');
      characters += content.length;
      sourceCode.push({ path: file.path, content });
    } catch {
      omittedFiles.push(file.path);
    }
  }

  if (!sourceCode.length) {
    throw new ServiceError(
      'No application source was found in the imported snapshot.',
      422,
    );
  }

  // Harvest frontend UI context & backend endpoints
  const frontendHarvest = harvestFrontendContext(sourceCode);
  const unreachablePaths = frontendHarvest.interactiveComponents?.unreachablePaths;
  const reachableSourceForValidation = unreachablePaths?.size
    ? sourceCode.filter((file) => !unreachablePaths.has(file.path) && !unreachablePaths.has(file.path.replace(/\\/g, '/')))
    : sourceCode;
  let validationFacts = [];
  let testDesign = [];
  try {
    validationFacts = extractValidationFacts({ files: reachableSourceForValidation });
    testDesign = buildTestDesignChecklist({ facts: validationFacts });
  } catch (error) {
    console.warn('[systemGenerationContext] Validation fact extraction failed:', error);
    validationFacts = [];
    testDesign = [];
  }
  let backendEndpoints = [];
  try {
    backendEndpoints = extractValidEndpoints(sourceCode);
  } catch (error) {
    console.warn('[systemGenerationContext] Backend endpoint extraction failed:', error);
    backendEndpoints = [];
  }
  const routes = [...new Set([...frontendHarvest.routes, ...serverRenderedPageRoutes(sourceCode, backendEndpoints)])].sort();
  const seededAccounts = extractSeededAccounts(rootDir);

  return {
    configuration,
    sourceCode,
    omittedFiles,
    contextComplete: omittedFiles.length === 0,
    routes,
    uiActions: frontendHarvest.uiActions,
    interactiveComponents: frontendHarvest.interactiveComponents,
    clientApiCalls: frontendHarvest.clientApiCalls,
    backendEndpoints,
    validationFacts,
    testDesign,
    seededAccounts,
  };
};

export const observeSystemApplication = async ({ rootDir, jobId, environmentRoot, signal }) => {
  const stack = await startFullSystem({ rootDir, jobId, environmentRoot, signal });
  let browser;
  try {
    const {preparePlaywrightBrowsers}=await import('./systemTestRunner.service.js');
    const browserEnv=await preparePlaywrightBrowsers(fileURLToPath(new URL('../../',import.meta.url)),jobId,{signal});
    const { chromium } = await import('@playwright/test');
    const executable=chromium.executablePath().split(path.sep),revision=executable.findIndex(part=>/^chromium-\d+$/.test(part));
    const executablePath=revision<0?chromium.executablePath():path.join(browserEnv.PLAYWRIGHT_BROWSERS_PATH,...executable.slice(revision));
    browser = await chromium.launch({ headless: true,executablePath });
    const { backendUrl, frontendPort, frontendRoot = rootDir } = stack;
    const origins = prepareHardcodedBackendForwarding({ rootDir: frontendRoot, backendUrl, frontendPort });
    const frontendUrl = `http://127.0.0.1:${frontendPort}`;
    const context = await browser.newContext(origins.length ? { serviceWorkers: 'block' } : {});
    await context.route('**/api/**', (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== frontendUrl) return route.continue();
      return route.continue({
        url: backendUrl + url.pathname + url.search,
      });
    });
    for (const origin of origins) {
      await context.route(origin + '/**', route => route.continue({
        url: route.request().url().replace(origin, backendUrl),
      }));
    }
    const page = await context.newPage();
    const requests = [];
    page.on('response', (response) => {
      const url = new URL(response.url());
      if (url.pathname.startsWith('/api/'))
        requests.push({
          path: url.pathname,
          status: response.status(),
          method: response.request().method(),
        });
    });
    await page.goto(`${frontendUrl}/`, {
      waitUntil: 'load',
      timeout: 30000,
    });
    await page
      .waitForLoadState('networkidle', { timeout: 5000 })
      .catch(() => {});
    return {
      title: await page.title(),
      accessibility: await page.locator('body').ariaSnapshot(),
      controls: await page
        .locator('button,input,select,textarea,a')
        .evaluateAll((elements) =>
          elements.map((element) => ({
            tag: element.tagName.toLowerCase(),
            text: element.innerText?.slice(0, 200),
            label: element.getAttribute('aria-label'),
            placeholder: element.getAttribute('placeholder'),
            type: element.getAttribute('type'),
            href: element.getAttribute('href'),
          })),
        ),
      requests,
    };
  } finally {
    try {
      await browser?.close();
    } finally {
      await stack.cleanup();
    }
  }
};
