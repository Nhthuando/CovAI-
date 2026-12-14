import fs from "node:fs";
import path from "node:path";
import { parse } from "@babel/parser";
import _traverse from "@babel/traverse";
import { extractValidEndpoints } from "./apiEndpointParser.service.js";
import { explainIstanbulCoverageGaps } from "./coverageGapExplainer.service.js";

const traverse = _traverse.default || _traverse;

const parseJson = (value) => {
  if (value && typeof value === "object") return value;
  try {
    return JSON.parse(value || "null");
  } catch {
    return null;
  }
};

const NON_APP_OR_FRONTEND_RE =
  /(?:^|\/)(?:node_modules|coverage|dist|build|out|\.next|\.nuxt|\.turbo|\.git|\.cache|\.covai[^/]*|tests?|__tests__|e2e|cypress|playwright(?:-report)?|test-results|client|frontend|web|ui|public|extension|mobile)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i;

const NON_HTTP_BACKEND_INFRA_RE =
  /(?:^|\/)(?:cron|migrations|scripts|sockets?|ws)\/|(?:^|\/)(?:(?:config|db|lib|database)\/)?(?:prisma|db|database|connection)\.[cm]?[jt]sx?$|(?:\.|\/|^)(?:worker|mailWorker|seed|swagger|socket)\.[cm]?[jt]sx?$|\.(?:cron|worker|seed)\.[cm]?[jt]sx?$/i;

/**
 * Returns true if the normalized relative path belongs to an application file
 * reachable by backend HTTP integration requests (excluding frontend/browser/extension,
 * tests, build artifacts, and standalone non-HTTP workers/cron/seed/WebSocket setup).
 */
export const isBackendHttpIntegrationFile = (
  filePath,
  { allowNonHttpInfra = false } = {},
) => {
  const norm = String(filePath || "")
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/^\/+/, "")
    .trim();
  if (!norm) return false;
  if (!/\.[cm]?[jt]sx?$/i.test(norm)) return false;
  if (NON_APP_OR_FRONTEND_RE.test(norm)) return false;
  if (!allowNonHttpInfra && NON_HTTP_BACKEND_INFRA_RE.test(norm)) return false;
  return true;
};

const toProjectRelPath = (rawPath, rootDir = "") => {
  const str = String(rawPath || "").trim();
  if (!str) return "";
  if (rootDir && path.isAbsolute(str)) {
    const normRoot = path.resolve(rootDir).replace(/\\/g, "/");
    const normAbs = path.resolve(str).replace(/\\/g, "/");
    if (normAbs.toLowerCase().startsWith(`${normRoot.toLowerCase()}/`)) {
      return normAbs.slice(normRoot.length + 1);
    }
    const rel = path.relative(rootDir, str);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel.replace(/\\/g, "/");
    }
  }
  return str.replace(/\\/g, "/").replace(/^\.\/+/, "");
};

const HTTP_REACHABLE_CACHE = new Map();
const HTTP_REACHABLE_TTL_MS = 15_000;
const SOURCE_EXTS = [".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx"];

const collectBackendDiskFiles = (baseDir, curDir = baseDir, acc = []) => {
  let entries;
  try {
    entries = fs.readdirSync(curDir, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    const name = entry.name;
    if (
      name === "node_modules" ||
      name === ".git" ||
      name === "coverage" ||
      name === "dist" ||
      name === "build" ||
      name.startsWith(".covai")
    ) {
      continue;
    }
    const full = path.join(curDir, name);
    if (entry.isDirectory()) {
      collectBackendDiskFiles(baseDir, full, acc);
    } else if (entry.isFile()) {
      const rel = path.relative(baseDir, full).replace(/\\/g, "/");
      if (!isBackendHttpIntegrationFile(rel)) continue;
      try {
        const stat = fs.statSync(full);
        if (stat.size <= 512 * 1024) {
          acc.push({ path: rel, fullPath: full, content: fs.readFileSync(full, "utf8") });
        }
      } catch {}
    }
  }
  return acc;
};

const resolveRelativeModuleInMap = (fromRel, spec, byRelLower) => {
  if (!spec || !spec.startsWith(".")) return null;
  const fromDir = path.posix.dirname(fromRel);
  const joined = path.posix.normalize(path.posix.join(fromDir, spec)).replace(/^\/+/, "");
  const candidates = [
    joined,
    ...SOURCE_EXTS.map((ext) => `${joined}${ext}`),
    ...SOURCE_EXTS.map((ext) => `${joined}/index${ext}`),
  ];
  for (const cand of candidates) {
    const hit = byRelLower.get(cand.toLowerCase());
    if (hit) return hit;
  }
  return null;
};

const extractAllRelativeSpecifiers = (content = "") => {
  const specs = new Set();
  const re = /(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)(['"])(\.\.?\/[^'"\r\n]+)\1/g;
  let m;
  while ((m = re.exec(content)) !== null) {
    if (m[2]) specs.add(m[2]);
  }
  return Array.from(specs);
};

/**
 * Extracts only the relative module specifiers from an HTTP entry file (`app.js` / `server.js` / `index.js`)
 * whose bindings participate in the mounted HTTP request pipeline (`app.use`, `app.<verb>`, `createServer`),
 * excluding dead/unmounted subsystems instantiated in the entry file but never mounted on any route.
 */
const extractEntryMountedRelativeSpecifiers = (content = "") => {
  let ast;
  try {
    ast = parse(content, {
      sourceType: "unambiguous",
      plugins: ["jsx", "typescript", "topLevelAwait"],
    });
  } catch {
    return extractAllRelativeSpecifiers(content);
  }

  const HTTP_MOUNT_METHODS = new Set([
    "use",
    "all",
    "get",
    "post",
    "put",
    "patch",
    "delete",
    "options",
    "head",
  ]);
  const liveIds = new Set();
  const declDeps = new Map();
  const importBindings = []; // { ids: string[], spec: string, sideEffect: boolean }

  const collectIdentifiersInNode = (targetNode) => {
    const ids = new Set();
    if (!targetNode || typeof targetNode !== "object") return ids;
    const visit = (n) => {
      if (!n || typeof n !== "object") return;
      if (n.type === "Identifier" && n.name) ids.add(n.name);
      for (const k of Object.keys(n)) {
        if (k === "loc" || k === "start" || k === "end" || k === "leadingComments" || k === "trailingComments") continue;
        const v = n[k];
        if (Array.isArray(v)) v.forEach(visit);
        else if (v && typeof v === "object" && v.type) visit(v);
      }
    };
    visit(targetNode);
    return ids;
  };

  const extractPatternIds = (pat, out = []) => {
    if (!pat) return out;
    if (pat.type === "Identifier") out.push(pat.name);
    else if (pat.type === "ObjectPattern") {
      for (const prop of pat.properties || []) {
        extractPatternIds(prop.value || prop.argument, out);
      }
    } else if (pat.type === "ArrayPattern") {
      for (const el of pat.elements || []) extractPatternIds(el, out);
    } else if (pat.type === "AssignmentPattern") {
      extractPatternIds(pat.left, out);
    } else if (pat.type === "RestElement") {
      extractPatternIds(pat.argument, out);
    }
    return out;
  };

  traverse(ast, {
    ImportDeclaration(p) {
      const spec = p.node.source?.value;
      if (!spec || !spec.startsWith(".")) return;
      const ids = (p.node.specifiers || [])
        .map((s) => s.local?.name)
        .filter(Boolean);
      importBindings.push({ ids, spec, sideEffect: ids.length === 0 });
    },
    VariableDeclarator(p) {
      const boundIds = extractPatternIds(p.node.id);
      const init = p.node.init;
      if (
        init?.type === "CallExpression" &&
        init.callee?.type === "Identifier" &&
        init.callee.name === "require" &&
        init.arguments?.[0]?.type === "StringLiteral" &&
        init.arguments[0].value.startsWith(".")
      ) {
        importBindings.push({
          ids: boundIds,
          spec: init.arguments[0].value,
          sideEffect: boundIds.length === 0,
        });
        return;
      }
      const depIds = collectIdentifiersInNode(init);
      for (const id of boundIds) {
        const existing = declDeps.get(id) || new Set();
        for (const d of depIds) {
          if (d !== id) existing.add(d);
        }
        declDeps.set(id, existing);
      }
    },
    FunctionDeclaration(p) {
      const fnName = p.node.id?.name;
      if (!fnName) return;
      const depIds = collectIdentifiersInNode(p.node.body);
      const existing = declDeps.get(fnName) || new Set();
      for (const d of depIds) {
        if (d !== fnName) existing.add(d);
      }
      declDeps.set(fnName, existing);
    },
    CallExpression(p) {
      const callee = p.node.callee;
      const isHttpMount =
        (callee?.type === "MemberExpression" &&
          callee.property?.type === "Identifier" &&
          HTTP_MOUNT_METHODS.has(callee.property.name)) ||
        (callee?.type === "Identifier" && callee.name === "createServer") ||
        (callee?.type === "MemberExpression" &&
          callee.property?.type === "Identifier" &&
          callee.property.name === "createServer");
      if (!isHttpMount) return;
      for (const arg of p.node.arguments || []) {
        for (const id of collectIdentifiersInNode(arg)) {
          liveIds.add(id);
        }
      }
    },
  });

  if (liveIds.size === 0) {
    return extractAllRelativeSpecifiers(content);
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const id of Array.from(liveIds)) {
      const deps = declDeps.get(id);
      if (!deps) continue;
      for (const d of deps) {
        if (!liveIds.has(d)) {
          liveIds.add(d);
          changed = true;
        }
      }
    }
  }

  const mountedSpecs = new Set();
  for (const b of importBindings) {
    if (b.sideEffect || b.ids.some((id) => liveIds.has(id))) {
      mountedSpecs.add(b.spec);
    }
  }
  return mountedSpecs.size > 0
    ? Array.from(mountedSpecs)
    : extractAllRelativeSpecifiers(content);
};

/**
 * Computes the set of backend relative file paths reachable from the mounted HTTP
 * application entry & discovered HTTP endpoints (excluding dead unmounted route modules
 * and unreferenced subsystems). Returns `null` when static files are unavailable on disk.
 */
export const resolveHttpReachableBackendFiles = (rootDir) => {
  if (!rootDir || typeof rootDir !== "string") return null;
  let resolvedRoot;
  try {
    resolvedRoot = path.resolve(rootDir);
    if (!fs.existsSync(resolvedRoot)) return null;
  } catch {
    return null;
  }

  const cacheKey = resolvedRoot.replace(/\\/g, "/").toLowerCase();
  const cached = HTTP_REACHABLE_CACHE.get(cacheKey);
  if (cached && Date.now() - cached.at < HTTP_REACHABLE_TTL_MS) {
    return cached.files;
  }

  const diskFiles = collectBackendDiskFiles(resolvedRoot);
  if (diskFiles.length <= 2) {
    HTTP_REACHABLE_CACHE.set(cacheKey, { files: null, at: Date.now() });
    return null;
  }

  const endpoints = extractValidEndpoints(diskFiles);
  if (!Array.isArray(endpoints) || endpoints.length === 0) {
    HTTP_REACHABLE_CACHE.set(cacheKey, { files: null, at: Date.now() });
    return null;
  }

  const byRelLower = new Map();
  for (const f of diskFiles) {
    byRelLower.set(f.path.toLowerCase(), f);
  }

  const entryFiles = diskFiles.filter(
    (f) =>
      /(?:^|\/)(?:src\/)?(?:app|server|index|main)\.[cm]?[jt]sx?$/i.test(f.path) &&
      /\b(?:express|createServer|createApp)\s*\(/.test(f.content),
  );

  const reachable = new Set();
  const bfsQueue = [];
  const enqueue = (fileObj) => {
    if (!fileObj) return;
    const key = fileObj.path.toLowerCase();
    if (!reachable.has(key)) {
      reachable.add(key);
      bfsQueue.push(fileObj);
    }
  };

  for (const ep of endpoints) {
    for (const rawP of [ep?.routerFile, ep?.sourceFile, ep?.controllerFile]) {
      if (!rawP) continue;
      const norm = String(rawP).replace(/\\/g, "/").replace(/^\.\/+/, "").toLowerCase();
      const direct = byRelLower.get(norm);
      if (direct) enqueue(direct);
    }
  }

  for (const ef of entryFiles) {
    reachable.add(ef.path.toLowerCase());
    const mountedSpecs = extractEntryMountedRelativeSpecifiers(ef.content);
    for (const spec of mountedSpecs) {
      const target = resolveRelativeModuleInMap(ef.path, spec, byRelLower);
      if (target) enqueue(target);
    }
  }

  while (bfsQueue.length > 0) {
    const cur = bfsQueue.shift();
    for (const spec of extractAllRelativeSpecifiers(cur.content)) {
      const target = resolveRelativeModuleInMap(cur.path, spec, byRelLower);
      if (target) enqueue(target);
    }
  }

  const result = reachable.size >= 2 ? reachable : null;
  HTTP_REACHABLE_CACHE.set(cacheKey, { files: result, at: Date.now() });
  return result;
};

const safeInt = (val) => {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string") {
    const parsed = Number.parseInt(val, 10);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
};

/**
 * Computes exact, uninflated Integration Code Coverage totals and per-file rows
 * strictly over HTTP-reachable backend source files in coverage-summary.json.
 * Files with 0 branches or 0 functions contribute 0/0 (never +100/+100 fake denominators).
 */
export const computeFilteredIntegrationCoverage = (
  rawCoverageSummary,
  rootDir = "",
) => {
  if (!rawCoverageSummary || typeof rawCoverageSummary !== "object") {
    return null;
  }
  const allEntries = Object.entries(rawCoverageSummary)
    .filter(
      ([key, val]) =>
        key !== "total" &&
        key !== "summary" &&
        key !== "metadata" &&
        val &&
        typeof val === "object" &&
        val.lines,
    )
    .map(([rawKey, val]) => ({
      filePath: toProjectRelPath(rawKey, rootDir),
      data: val,
    }))
    .filter((item) => Boolean(item.filePath));

  let selected = allEntries.filter((item) =>
    isBackendHttpIntegrationFile(item.filePath, { allowNonHttpInfra: false }),
  );
  const reachableSet = rootDir ? resolveHttpReachableBackendFiles(rootDir) : null;
  if (reachableSet && selected.length > 0) {
    const reachableSelected = selected.filter((item) => {
      const norm = item.filePath.replace(/\\/g, "/").replace(/^\.\/+/, "").toLowerCase();
      return (
        reachableSet.has(norm) ||
        reachableSet.has(norm.replace(/^(?:server|backend|api)\//, ""))
      );
    });
    if (reachableSelected.length > 0) {
      selected = reachableSelected;
    }
  }
  if (selected.length === 0) {
    selected = allEntries.filter((item) =>
      isBackendHttpIntegrationFile(item.filePath, { allowNonHttpInfra: true }),
    );
  }
  if (selected.length === 0) {
    return null;
  }

  let lCov = 0,
    lTot = 0,
    bCov = 0,
    bTot = 0,
    fCov = 0,
    fTot = 0,
    sCov = 0,
    sTot = 0;
  const files = [];

  for (const { filePath, data } of selected) {
    const lc = safeInt(data.lines?.covered);
    const lt = safeInt(data.lines?.total);
    const bc = safeInt(data.branches?.covered);
    const bt = safeInt(data.branches?.total);
    const fc = safeInt(data.functions?.covered);
    const ft = safeInt(data.functions?.total);
    const sc = safeInt(data.statements?.covered);
    const st = safeInt(data.statements?.total);

    lCov += lc;
    lTot += lt;
    bCov += bc;
    bTot += bt;
    fCov += fc;
    fTot += ft;
    sCov += sc;
    sTot += st;

    const linesPct = lt > 0 ? Number(((lc / lt) * 100).toFixed(2)) : 0;
    const isCoveredFile = lc > 0;
    const branchesPct =
      bt > 0 ? Number(((bc / bt) * 100).toFixed(2)) : isCoveredFile ? 100 : 0;
    const funcsPct =
      ft > 0 ? Number(((fc / ft) * 100).toFixed(2)) : isCoveredFile ? 100 : 0;
    const stmtsPct = st > 0 ? Number(((sc / st) * 100).toFixed(2)) : 0;

    files.push({
      filePath,
      linesPct,
      branchesPct,
      funcsPct,
      stmtsPct,
    });
  }

  const linesPct = lTot > 0 ? Number(((lCov / lTot) * 100).toFixed(1)) : 0;
  const stmtsPct = sTot > 0 ? Number(((sCov / sTot) * 100).toFixed(1)) : 0;
  const branchesPct =
    bTot > 0
      ? Number(((bCov / bTot) * 100).toFixed(1))
      : lTot > 0 && lCov === lTot
        ? 100
        : 0;
  const funcsPct =
    fTot > 0
      ? Number(((fCov / fTot) * 100).toFixed(1))
      : lTot > 0 && lCov === lTot
        ? 100
        : 0;

  return {
    total: {
      lines: { total: lTot, covered: lCov, skipped: 0, pct: linesPct },
      branches: { total: bTot, covered: bCov, skipped: 0, pct: branchesPct },
      functions: { total: fTot, covered: fCov, skipped: 0, pct: funcsPct },
      statements: { total: sTot, covered: sCov, skipped: 0, pct: stmtsPct },
    },
    files,
  };
};

/**
 * Extracts strictly the per-file coverages measured by Integration Test jobs
 * (SUPERTEST_COVERAGE / PLAYWRIGHT_API_COVERAGE), never leaking Unit Test files.
 */
export const extractMeasuredIntegrationFileCoverages = (jobs = []) => {
  const measured = new Map();
  const canonicalKey = (fp) =>
    String(fp || "")
      .replace(/\\/g, "/")
      .replace(/^\.\/+/, "")
      .replace(/^\/+/, "")
      .replace(/^(?:server|backend|api)\//i, "")
      .toLowerCase();

  for (const job of jobs || []) {
    if (
      !["SUPERTEST_COVERAGE", "PLAYWRIGHT_API_COVERAGE"].includes(job?.type) ||
      job?.status !== "SUCCESS"
    ) {
      continue;
    }
    const parsed = parseJson(job.resultJson);
    const rows = parsed?.fileCoverages;
    if (!Array.isArray(rows) || rows.length === 0) continue;
    for (const row of rows) {
      const key = canonicalKey(row?.filePath);
      if (
        key &&
        !measured.has(key) &&
        isBackendHttpIntegrationFile(row.filePath)
      ) {
        measured.set(key, { ...row });
      }
    }
    const analyzed = parsed?.analyzedEndpoints;
    const isFullSuiteRun =
      !Array.isArray(analyzed) || analyzed.length === 0 || analyzed.includes("*");
    if (isFullSuiteRun && measured.size > 0) {
      break;
    }
  }
  return Array.from(measured.values());
};

/**
 * Extracts or computes Integration coverage gap explanations (`coverageGaps`) from the latest
 * completed `SUPERTEST_COVERAGE` job resultJson, falling back to `coverage/integration/coverage-final.json`
 * on disk when inspecting older snapshots that ran prior to gap persistence.
 */
export const extractMeasuredIntegrationCoverageGaps = (
  jobs = [],
  { rootDir = null, allowedFiles = null } = {},
) => {
  for (const job of jobs || []) {
    if (
      !["SUPERTEST_COVERAGE", "PLAYWRIGHT_API_COVERAGE"].includes(job?.type) ||
      job?.status !== "SUCCESS"
    ) {
      continue;
    }
    const parsed = parseJson(job.resultJson);
    if (parsed?.coverageGaps && Array.isArray(parsed.coverageGaps.files)) {
      return parsed.coverageGaps;
    }
    const analyzed = parsed?.analyzedEndpoints;
    const isFullSuiteRun =
      !Array.isArray(analyzed) || analyzed.length === 0 || analyzed.includes("*");
    if (isFullSuiteRun) {
      break;
    }
  }

  if (rootDir) {
    const intFinalCandidates = [
      path.join(rootDir, "coverage", "integration", "coverage-final.json"),
    ];
    for (const candidate of intFinalCandidates) {
      try {
        if (fs.existsSync(candidate)) {
          const covFinal = JSON.parse(fs.readFileSync(candidate, "utf8"));
          if (covFinal && typeof covFinal === "object") {
            return explainIstanbulCoverageGaps({
              coverageFinal: covFinal,
              rootDir,
              pillar: "integration",
              allowedFiles,
            });
          }
        }
      } catch (err) {
        console.warn(
          "[extractMeasuredIntegrationCoverageGaps] Disk fallback read warning:",
          err?.message,
        );
      }
    }
  }

  return null;
};

/**
 * Replaces shared CoverageFile values with the per-file numbers measured by the
 * integration runs of the same snapshot. Jobs are ordered newest first; a file
 * takes the newest run that measured it. Older jobs without stored files leave
 * the shared rows unchanged.
 */
export const applyIntegrationFileCoverage = (coverageFiles = [], jobs = []) => {
  const measured = new Map();
  for (const job of jobs || []) {
    if (job?.type !== "SUPERTEST_COVERAGE" || job?.status !== "SUCCESS") continue;
    const rows = parseJson(job.resultJson)?.fileCoverages;
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (row?.filePath && !measured.has(row.filePath)) measured.set(row.filePath, row);
    }
  }
  if (measured.size === 0) return coverageFiles || [];
  const result = (coverageFiles || []).map((file) => {
    const row = measured.get(file.filePath);
    if (!row) return file;
    measured.delete(file.filePath);
    return {
      ...file,
      linesPct: row.linesPct,
      branchesPct: row.branchesPct,
      funcsPct: row.funcsPct,
      stmtsPct: row.stmtsPct,
    };
  });
  for (const row of measured.values()) result.push({ ...row });
  return result;
};
