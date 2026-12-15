import { buildAuthContext } from "./integrationAuthContext.service.js";
import fs from "fs";
import path from "path";
import { parse } from "@babel/parser";
import { withAgentContext } from "../agents/registry.js";
import _traverse from "@babel/traverse";
const traverse = _traverse.default || _traverse;
import { ServiceError } from "../utils/serviceError.js";
import { extractValidEndpoints } from "./apiEndpointParser.service.js";
import { normalizeFilePath } from "./unifiedCoverageEngine.service.js";
import {
  detectIntegrationLanguage,
  getEndpointRequiredCases,
} from "../../../shared/integrationCaseCoverage.js";

/**
 * Integration AI Test Generator Service (Phase 2 - CovAI)
 *
 * Provides:
 * 1. Deep Context Harvesting: AST controller snippet, branch conditions, validation schemas, database models.
 * 2. Multi-Scenario Prompt Strategy for both Supertest and Playwright API (Happy Path 200/201, Negative 400, Auth 401/403, Not Found 404, Edge Cases).
 * 3. AST Safety Validator: Babel syntax validation & forbidden API quarantine.
 * 4. AI Fix Faulty Test: Repairs broken pre-existing tests based on failure layer diagnostics.
 */

const FORBIDDEN_IDENTIFIERS = ["eval"];
const FORBIDDEN_MODULES = [
  "child_process",
  "node:child_process",
  "cluster",
  "worker_threads",
];
const FORBIDDEN_CALLS = [
  "process.exit",
  "fs.rmSync",
  "fs.rm",
  "rmdirSync",
  "child_process.exec",
];

/**
 * Safely parses JavaScript/TypeScript code into Babel AST.
 */
/**
 * Detects the Node module system of the backend under test. Jest treats `.js`
 * test files as CommonJS unless the nearest package.json declares
 * `"type": "module"`, so a generated ESM test (top-level await,
 * jest.unstable_mockModule) can never load in a CommonJS project.
 *
 * @param {string|null} rootDir
 * @param {string[]} [sourceContents] - backend source snippets used as a fallback signal
 * @returns {"esm"|"commonjs"|null}
 */
export const detectProjectModuleSystem = (rootDir, sourceContents = []) => {
  if (rootDir) {
    for (const dir of [
      rootDir,
      ...[
        "server",
        "backend",
        "api",
        "apps/api",
        "apps/server",
        "apps/backend",
        "packages/api",
      ].map((d) => path.join(rootDir, d)),
    ]) {
      try {
        const pkgPath = path.join(dir, "package.json");
        if (!fs.existsSync(pkgPath)) continue;
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
        if (pkg?.type === "module") return "esm";
      } catch (error) {
        console.warn("[IntegrationAI] Could not read package.json for module detection:", error?.message || error);
      }
    }
    if (fs.existsSync(path.join(rootDir, "package.json"))) {
      const joined = (sourceContents || []).join("\n");
      const usesRequire = /\brequire\s*\(\s*['"]/.test(joined) || /module\.exports\b/.test(joined);
      const usesImport = /^\s*import\s+[\w{*]/m.test(joined) || /^\s*export\s+(default|const|function|class|\{)/m.test(joined);
      if (usesImport && !usesRequire) return "esm";
      return "commonjs";
    }
  }
  return null;
};

/**
 * Throws an AST-style error when ESM-only syntax appears in a test meant for a
 * CommonJS project, so the existing syntax-repair pass rewrites it.
 */
export const assertCommonJsCompatibleTest = (code = "") => {
  const ast = parseCodeToAst(code);
  const problems = [];
  const hasTopLevelAwait = (node) => {
    if (!node || typeof node !== "object") return false;
    if (Array.isArray(node)) return node.some(hasTopLevelAwait);
    if (/Function|ClassMethod|ObjectMethod/.test(node.type || "")) return false;
    if (node.type === "AwaitExpression") return true;
    return Object.keys(node).some(
      (key) => !["loc", "start", "end", "leadingComments", "trailingComments", "innerComments", "extra"].includes(key) &&
        hasTopLevelAwait(node[key]),
    );
  };
  for (const stmt of ast.program.body) {
    if (stmt.type === "ImportDeclaration") problems.push("`import ... from` statements");
    else if (/^Export/.test(stmt.type)) problems.push("`export` statements");
    else if (hasTopLevelAwait(stmt)) problems.push("top-level `await`");
  }
  // babel-jest hoists jest.mock() above every require, so its factory may only
  // use module-level variables prefixed with `mock` (otherwise Jest throws
  // "The module factory of `jest.mock()` is not allowed to reference any
  // out-of-scope variables" and the whole suite fails to load).
  const outOfScope = new Set();
  traverse(ast, {
    CallExpression(callPath) {
      const callee = callPath.node.callee;
      const isJestMock =
        callee?.type === "MemberExpression" &&
        callee.object?.name === "jest" &&
        callee.property?.name === "mock";
      const factory = callPath.get("arguments.1");
      if (!isJestMock || !factory?.node) return;
      factory.traverse({
        ReferencedIdentifier(idPath) {
          const name = idPath.node.name;
          const binding = idPath.scope.getBinding(name);
          if (binding?.scope?.path?.isProgram() && !/^mock/i.test(name)) {
            outOfScope.add(name);
          }
        },
      });
    },
  });
  if (outOfScope.size > 0) {
    problems.push(
      `jest.mock() factories referencing module-level variables (${[...outOfScope].join(", ")}) — inside a factory call require(...) directly (e.g. \`const mongoose = require('mongoose');\` inside the factory) or rename the variable with a \`mock\` prefix`,
    );
  }
  if (problems.length > 0) {
    const unique = [...new Set(problems)].join(", ");
    throw new ServiceError(
      `AST syntax error: this project is CommonJS ("type" is not "module"), so Jest loads the test as CommonJS and cannot run it because of: ${unique}. Rewrite the file in CommonJS: use require(...) for every module, jest.mock(...) (hoisted, not awaited) instead of jest.unstable_mockModule, require the app after the mocks, and no top-level await.`,
      422,
    );
  }
};

export const parseCodeToAst = (code = "") => {
  if (!code || typeof code !== "string" || !code.trim()) {
    throw new ServiceError("Empty code provided for AST parsing", 422);
  }
  try {
    return parse(code, {
      sourceType: "module",
      plugins: [
        "jsx",
        "typescript",
        "classProperties",
        "dynamicImport",
        "objectRestSpread",
      ],
    });
  } catch (err) {
    throw new ServiceError(`AST syntax error: ${err.message}`, 422);
  }
};

/**
 * Extracts conditional branch expressions (if/else, ternary, validation checks)
 * from a controller or router handler code snippet.
 *
 * @param {string} codeSnippet - Controller function source code
 * @returns {Array<Object>} List of branch conditions and testing scenarios
 */
export const harvestBranchConditions = (codeSnippet = "") => {
  if (
    !codeSnippet ||
    typeof codeSnippet !== "string" ||
    codeSnippet.trim().length === 0
  ) {
    return [];
  }

  const branches = [];

  try {
    const ast = parseCodeToAst(codeSnippet);

    traverse(ast, {
      IfStatement(p) {
        const loc = p.node.loc?.start;
        const line = loc ? loc.line : 1;

        // Extract condition string and consequent snippet
        let condText = "condition";
        let bodySnippet = "";
        try {
          const lines = codeSnippet.split("\n");
          if (lines[line - 1]) {
            const m = lines[line - 1].match(/if\s*\((.*?)\)/);
            if (m && m[1]) condText = m[1].trim();
          }
          const start = Math.max(0, line - 1);
          const end = p.node.loc?.end ? p.node.loc.end.line : start + 5;
          bodySnippet = lines.slice(start, end).join("\n");
        } catch (_) {}

        const lowerCond = condText.toLowerCase();

        let category = "VALIDATION_CHECK";
        let suggestedStatus = 400;

        // 1. Direct Ground Truth: check if the if-body explicitly returns a status code
        const statusMatch = bodySnippet.match(/status\(\s*(\d{3})\s*\)/);
        if (statusMatch) {
          suggestedStatus = Number(statusMatch[1]);
          if (suggestedStatus === 401 || suggestedStatus === 403)
            category = "AUTH_OR_PERMISSION";
          else if (suggestedStatus === 404) category = "RESOURCE_NOT_FOUND";
          else if (suggestedStatus === 409) category = "RESOURCE_CONFLICT";
          else if (suggestedStatus === 400 || suggestedStatus === 422)
            category = "VALIDATION_CHECK";
          else category = "EDGE_CASE";
        } else if (
          lowerCond.includes("auth") ||
          lowerCond.includes("token") ||
          lowerCond.includes("role") ||
          lowerCond.includes("admin") ||
          lowerCond.includes("unauthorized") ||
          lowerCond.includes("forbidden")
        ) {
          category = "AUTH_OR_PERMISSION";
          suggestedStatus =
            lowerCond.includes("role") || lowerCond.includes("admin")
              ? 403
              : 401;
        } else if (
          lowerCond.includes("!") &&
          (lowerCond.includes("notfound") ||
            lowerCond.includes("order") ||
            lowerCond.includes("user_id") ||
            lowerCond.includes("exist"))
        ) {
          category = "RESOURCE_NOT_FOUND";
          suggestedStatus = 404;
        } else if (
          lowerCond.includes("duplicate") ||
          lowerCond.includes("conflict")
        ) {
          category = "RESOURCE_CONFLICT";
          suggestedStatus = 409;
        }

        let scenarioTitle = `negative: should return ${suggestedStatus} when ${condText} triggers`;
        if (category === "AUTH_OR_PERMISSION") {
          scenarioTitle = `auth negative: should return ${suggestedStatus} when unauthorized (${condText})`;
        } else if (category === "RESOURCE_NOT_FOUND") {
          scenarioTitle = `not found: should return ${suggestedStatus} when resource does not exist (${condText})`;
        } else if (category === "RESOURCE_CONFLICT") {
          scenarioTitle = `conflict: should return 409 when resource already exists (${condText})`;
        }

        branches.push({
          type: "IF",
          line,
          condition: condText,
          category,
          suggestedStatus,
          scenarioTitle,
        });
      },

      ConditionalExpression(p) {
        const line = p.node.loc?.start?.line || 1;
        branches.push({
          type: "TERNARY",
          line,
          condition: "ternary_branch",
          category: "EDGE_CASE",
          suggestedStatus: 200,
          scenarioTitle: `edge case: should test both branches of ternary expression at line ${line}`,
        });
      },
    });
  } catch (_) {
    // Fallback regex if AST parsing of standalone snippet encounters syntax gaps
    const ifRegex = /if\s*\((.*?)\)/g;
    let match;
    let idx = 1;
    while ((match = ifRegex.exec(codeSnippet)) !== null) {
      const cond = match[1].trim();
      branches.push({
        type: "IF",
        line: idx++,
        condition: cond,
        category: "VALIDATION_CHECK",
        suggestedStatus: 400,
        scenarioTitle: `negative: should trigger validation error for condition (${cond})`,
      });
    }
  }

  return branches;
};

/**
 * Extracts ground-truth database schema models and non-nullable fields.
 *
 * @param {Array<Object>} sourceCode - Source code files
 * @returns {Array<Object>} Discovered models with required fields
 */
export const extractDatabaseSchemaConstraints = (sourceCode = []) => {
  const models = [];
  const prismaFiles = (sourceCode || []).filter((f) => {
    const p = f.path || f.filePath || "";
    return p.endsWith(".prisma") || p.includes("schema.prisma");
  });

  for (const file of prismaFiles) {
    if (!file.content) continue;
    const modelBlocks = file.content.split(/model\s+([A-Za-z0-9_]+)\s*\{/);

    for (let i = 1; i < modelBlocks.length; i += 2) {
      const modelName = modelBlocks[i];
      const body = modelBlocks[i + 1] ? modelBlocks[i + 1].split("}")[0] : "";

      const requiredFields = [];
      const optionalFields = [];

      const fieldLines = body.split("\n");
      for (const line of fieldLines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("@@"))
          continue;

        const parts = trimmed.split(/\s+/);
        if (parts.length >= 2) {
          const fieldName = parts[0];
          const fieldType = parts[1];

          if (
            fieldName === "id" ||
            fieldName === "createdAt" ||
            fieldName === "updatedAt"
          )
            continue;

          const isOptional =
            fieldType.includes("?") || trimmed.includes("@default");
          if (isOptional) {
            optionalFields.push({ name: fieldName, type: fieldType });
          } else {
            requiredFields.push({ name: fieldName, type: fieldType });
          }
        }
      }

      models.push({
        modelName,
        requiredFields,
        optionalFields,
      });
    }
  }

  return models;
};

/**
 * Harvests deep context for an API endpoint.
 * Combines Route definition, Controller snippet, branch conditions, DB models, and Frontend callers.
 *
 * @param {Object} params
 * @param {Object} params.endpoint - API Endpoint metadata
 * @param {Array<Object>} params.sourceCode - Full project source code
 * @returns {Object} Deep context package
 */
export const harvestApiDeepContext = ({
  endpoint = {},
  sourceCode = [],
} = {}) => {
  const method = (endpoint.method || "GET").toUpperCase();
  const routePath = endpoint.path || "/";

  // 1. Controller Code Snippet (fallback to sourceFile for inline route handlers)
  let controllerSnippet = endpoint.controllerSnippet || "";
  const controllerFile = endpoint.controllerFile || endpoint.sourceFile;

  if (!controllerSnippet && controllerFile) {
    const normTarget = normalizeFilePath(controllerFile);
    const fileObj = sourceCode.find((f) => {
      const p = f.path || f.filePath || "";
      return normalizeFilePath(p) === normTarget || p.endsWith(normTarget);
    });
    if (fileObj && fileObj.content) {
      const lines = fileObj.content.split("\n");
      const start = Math.max(
        0,
        (endpoint.controllerLineStart ||
          endpoint.controllerLine ||
          endpoint.sourceLineStart ||
          1) - 1,
      );
      const end = Math.min(
        lines.length,
        endpoint.controllerLineEnd || endpoint.sourceLineEnd || start + 120,
      );
      controllerSnippet = lines.slice(start, end).join("\n");
    }
  }

  // 1.5 Collect locally imported service/validator modules referenced by controller/route (up to 2 hops)
  const importedModules = [];
  const seenImported = new Set();
  const resolveLocalImportsFrom = (sourceContent, baseFilePath, depth = 0) => {
    if (!sourceContent || !baseFilePath || depth > 2) return;
    const normBase = normalizeFilePath(baseFilePath);
    const baseParts = normBase.split("/").slice(0, -1);
    const importRe =
      /(?:import\s+[\s\S]*?from\s+|import\s*\(\s*|require\s*\(\s*)['"](\.[^'"]+)['"]/g;
    let m;
    while ((m = importRe.exec(sourceContent)) !== null) {
      const rel = m[1];
      const stack = [...baseParts];
      for (const seg of rel.split("/")) {
        if (!seg || seg === ".") continue;
        if (seg === "..") stack.pop();
        else stack.push(seg);
      }
      const joined = stack.join("/");
      const targetObj = (sourceCode || []).find((f) => {
        const fp = normalizeFilePath(f.path || f.filePath || "");
        return (
          fp === joined || fp === `${joined}.js` || fp === `${joined}/index.js`
        );
      });
      if (targetObj && targetObj.content) {
        const fp = targetObj.path || targetObj.filePath;
        if (!seenImported.has(fp)) {
          seenImported.add(fp);
          importedModules.push({ filePath: fp, content: targetObj.content });
          resolveLocalImportsFrom(targetObj.content, fp, depth + 1);
        }
      }
    }
  };
  const findSourceFile = (targetPath) => {
    if (!targetPath) return null;
    const norm = normalizeFilePath(targetPath);
    return (sourceCode || []).find((f) => {
      const p = normalizeFilePath(f.path || f.filePath || "");
      return p === norm || p.endsWith(norm);
    });
  };
  const ctrlObj = findSourceFile(controllerFile);
  if (ctrlObj?.content) {
    resolveLocalImportsFrom(
      ctrlObj.content,
      ctrlObj.path || ctrlObj.filePath,
      0,
    );
  }
  const routeFile = endpoint.routerFile || endpoint.sourceFile;
  const routerObj = findSourceFile(routeFile);
  if (routerObj?.content) {
    resolveLocalImportsFrom(
      routerObj.content,
      routerObj.path || routerObj.filePath,
      0,
    );
  }

  // 2. Harvest Branch Conditions from Controller Snippet
  const branchConditions = harvestBranchConditions(controllerSnippet);

  // 3. Database Models & Required Fields
  const allModels = extractDatabaseSchemaConstraints(sourceCode);
  const relatedModels = allModels.filter(
    (m) =>
      (endpoint.databaseModels || []).includes(m.modelName) ||
      controllerSnippet.toLowerCase().includes(m.modelName.toLowerCase()),
  );

  // 4. Frontend Consumer Evidence (fetch/axios calls)
  const frontendCallers = (sourceCode || [])
    .filter((f) => {
      const p = f.path || f.filePath || "";
      return (
        (p.includes("client/") ||
          p.includes("frontend/") ||
          p.includes("src/api/")) &&
        f.content &&
        f.content.includes(routePath)
      );
    })
    .map((f) => {
      const lines = (f.content || "").split("\n");
      const matchingLines = [];
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].includes(routePath)) {
          matchingLines.push(
            lines
              .slice(Math.max(0, i - 2), Math.min(lines.length, i + 5))
              .join("\n"),
          );
        }
      }
      return {
        filePath: f.path || f.filePath || "unknown",
        snippet: matchingLines.join("\n---\n"),
      };
    });

  return {
    method,
    path: routePath,
    controllerFile: endpoint.controllerFile || "unknown",
    controllerSnippet,
    importedModules,
    branchConditions,
    relatedModels,
    frontendCallers,
    middlewares: endpoint.middlewares || [],
    serviceLayer: endpoint.serviceLayer || null,
  };
};

/**
 * Builds a multi-scenario prompt for Supertest or Playwright API testing.
 * Implements the 5 standard testing scenarios:
 * 1. Happy Path (200/201)
 * 2. Negative Validation Error (400)
 * 3. Auth / Permissions (401/403)
 * 4. Not Found / Conflict (404/409)
 * 5. Edge Cases & Boundary Limits
 *
 * @param {Object} params
 * @param {Array<Object>} params.endpoints - Selected API endpoints
 * @param {Array<Object>} params.sourceCode - Project source code files
 * @param {"supertest" | "playwright"} [params.framework] - Target framework
 * @param {Array<Object>} [params.uncoveredBranches] - Specific uncovered branches from plancoverageengine
 * @returns {string} Fully rendered prompt
 */
/**
 * Locate Express entry file(s) and router files from loaded sourceCode so both
 * generation and repair prompts have the exact route mounting prefixes and middlewares.
 */
const collectAppEntryAndRouteFiles = (sourceCode = [], endpoints = []) => {
  const normalizedFiles = (sourceCode || []).map((f) => ({
    path: f.path || f.filePath || "",
    normPath: normalizeFilePath(f.path || f.filePath || ""),
    content: String(f.content || ""),
  }));

  const entryFiles = normalizedFiles
    .filter(
      (f) =>
        /(?:^|\/)(?:src\/)?(?:index|app|server|main)\.[jt]sx?$/i.test(
          f.normPath,
        ) &&
        (/\b(?:express|createServer|Fastify|fastify)\s*\(/.test(f.content) ||
          /\bfrom\s+['"]fastify['"]/.test(f.content)) &&
        !/node_modules|client\/|frontend\/|apps\/web\/|packages\/ui\/|(?:^|\/)tests?\//i.test(
          f.normPath,
        ),
    )
    .slice(0, 2);

  const routePaths = new Set(
    (endpoints || [])
      .map((ep) => ep?.routerFile || ep?.sourceFile)
      .filter(Boolean)
      .map((p) => normalizeFilePath(p)),
  );
  const routeFiles = normalizedFiles
    .filter(
      (f) =>
        routePaths.has(f.normPath) &&
        !entryFiles.some((ef) => ef.normPath === f.normPath),
    )
    .slice(0, 8);

  return { entryFiles, routeFiles };
};

/** Entry candidates of a project without Express, shaped like the files collectAppEntryAndRouteFiles returns. */
const collectPlainServerEntries = (sourceCode = []) =>
  (sourceCode || [])
    .map((f) => ({ path: normalizeFilePath(f.path || f.filePath || ""), content: String(f.content || "") }))
    .filter((f) => /\.[cm]?[jt]s$/i.test(f.path) && !/(?:^|\/)(?:node_modules|client|frontend)\//i.test(f.path));

/**
 * Bootstrap instructions for an entry file that creates a plain http server, starts listening on import and
 * exports nothing. There is no app to pass to supertest, so a model left alone calls a port nobody opened.
 *
 * @param {Array<{path?: string, filePath?: string, content?: string}>} entryFiles
 * @param {string|null} targetFilePath
 * @returns {string} prompt section, empty when the entry exports something or uses Express
 */
export const buildSelfListeningEntryGuide = (entryFiles = [], targetFilePath = null) => {
  const hasExpressOrExportedEntry = entryFiles.some(({ content }) => {
    const code = String(content || "");
    return (
      /\bexpress\s*\(/.test(code) ||
      /^\s*export\s|\bmodule\.exports\b|^\s*exports\./m.test(code)
    );
  });
  if (hasExpressOrExportedEntry) return "";
  const entry = entryFiles.find(({ content }) => {
    const code = String(content || "");
    return (
      /\bcreateServer\s*\(/.test(code) &&
      /\.listen\s*\(/.test(code) &&
      !/\bexpress\s*\(/.test(code) &&
      !/^\s*export\s|\bmodule\.exports\b|^\s*exports\./m.test(code)
    );
  });
  if (!entry) return "";
  const entryPath = String(entry.path || entry.filePath).replace(/\\/g, "/");
  const testDir = path.posix.dirname(
    targetFilePath || "tests/integration/api.test.js",
  );
  let specifier = path.posix.relative(testDir, entryPath);
  if (!specifier.startsWith(".")) specifier = `./${specifier}`;
  const isEsm = /^\s*import\s/m.test(String(entry.content));
  const httpImport = isEsm
    ? "import http from 'node:http';"
    : "const http = require('node:http');";
  const load = isEsm
    ? `const mod = await import('${specifier}'); server = server || mod.default || mod;`
    : `const mod = require('${specifier}'); server = server || mod.default || mod;`;
  return `### SERVER BOOTSTRAP (MANDATORY)
\`${entryPath}\` starts listening when it is imported and exports NOTHING. NEVER call \`request('http://localhost:...')\`: no port is open during the tests. Capture the real server exactly like this and pass it to supertest:
\`\`\`javascript
${httpImport}
let server;
beforeAll(async () => {
  const listen = http.Server.prototype.listen;
  http.Server.prototype.listen = function (...args) {
    server = this;
    const cb = args[args.length - 1];
    if (typeof cb === 'function') cb();
    return this;
  };
  try { ${load} } finally { http.Server.prototype.listen = listen; }
});
// in every test: const res = await request(server).get('/path');
\`\`\`

`;
};

export const buildIntegrationTestPrompt = ({
  endpoints = [],
  sourceCode = [],
  testFiles = [],
  framework = "supertest",
  uncoveredBranches = [],
  language = null,
  targetFilePath = null,
  moduleSystem = null,
  isTargetedBatch = false,
  testRunner = "jest",
} = {}) => {
  const isPlaywright =
    framework === "playwright" ||
    String(framework).toLowerCase().includes("playwright");
  const isVitestRunner =
    !isPlaywright && String(testRunner || "").toLowerCase() === "vitest";
  const frameworkName = isPlaywright
    ? "Playwright API Testing (@playwright/test)"
    : isVitestRunner
      ? "Supertest / Fastify Inject + Vitest"
      : "Supertest + Jest";
  const existingScenarios = (endpoints || []).flatMap((ep) =>
    Array.isArray(ep?.existingScenarios) ? ep.existingScenarios : [],
  );
  const resolvedLanguage =
    language ||
    detectIntegrationLanguage({
      existingScenarios,
      testFiles,
      sourceCode,
    });

  let prompt = `You are a Principal Software Engineer & QA Architect specializing in Node.js API Testing.\n`;
  prompt += `Your task is to generate comprehensive, production-ready integration tests using **${frameworkName}**.\n\n`;
  if (resolvedLanguage === "vi") {
    prompt += `**LANGUAGE RULE (MANDATORY — VIETNAMESE):** Existing project tests and/or controller messages are written in **Vietnamese**. Write all \`describe(...)\` / \`it(...)\` titles and inline comments in natural **Vietnamese**, matching the repository's existing test style.\n\n`;
  }

  prompt += `### 1. TARGET FRAMEWORK SPECIFICATION: ${frameworkName.toUpperCase()}\n\n`;

  if (isPlaywright) {
    prompt += `#### Playwright API Testing Guidelines:\n`;
    prompt += `- Use a SINGLE \`import { test, expect } from '@playwright/test';\` statement at the top of the file.\n`;
    prompt += `- Use the built-in \`request\` fixture in test arguments: \`test('title', async ({ request }) => { ... });\`.\n`;
    prompt += `- Use standard Playwright API methods: \`await request.get(path)\`, \`await request.post(path, { data: payload })\`, \`await request.put(...)\`, \`await request.delete(...)\`.\n`;
    prompt += `- Status assertions: \`expect(res.status()).toBe(200)\` or \`expect(res.ok()).toBeTruthy()\`.\n`;
    prompt += `- Body assertions: assert ONLY fields actually returned by the controller/service below (never invent fields like \`weeklyStats\` unless seen in source code).\n`;
    prompt += `- Target file path MUST start with \`tests/api/\` or the backend's \`tests/api/\` directory (target: \`${targetFilePath || "tests/api/orders.api.spec.js"}\`).\n\n`;
  } else {
    prompt += `#### ${isVitestRunner ? "Supertest / Fastify + Vitest" : "Supertest + Jest"} Guidelines:\n`;
    if (isVitestRunner) {
      prompt += `- **VITEST RUNNER (DETECTED, MANDATORY):** This repository executes integration tests with **Vitest** (NOT Jest). Import test primitives and \`vi\` strictly from \`'vitest'\`: \`import { describe, it, test, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';\`. NEVER import \`@jest/globals\`, NEVER reference \`jest.*\`, and NEVER call \`jest.unstable_mockModule\` — use \`vi.mock('<module>', () => ({ ... }))\` at top level instead!\n`;
    } else if (moduleSystem === "commonjs") {
      prompt += `- **MODULE SYSTEM (DETECTED, MANDATORY): this project is CommonJS** (package.json has no \`"type": "module"\`), so Jest loads the test file as CommonJS. Write the WHOLE file in CommonJS: \`const request = require('supertest');\`, \`jest.mock('<path>', () => ({ ... }))\` at the top (hoisted, never awaited), then \`const { app } = require('<entry>')\` (match the entry's real \`module.exports\` shape). NEVER use \`import\`/\`export\`, \`@jest/globals\` imports, \`jest.unstable_mockModule\`, \`await import(...)\`, or ANY top-level \`await\` (they fail with "await is only valid in async functions"). Translate every ESM example below into this CommonJS form. \`jest.mock\` is hoisted above all \`require\` calls, so a mock factory must NOT reference module-level variables (e.g. \`mongoose\` declared at the top) — call \`require('mongoose')\` inside the factory or name the variable with a \`mock\` prefix (\`mockGenerate\`).\n`;
    } else if (moduleSystem === "esm") {
      prompt += `- **MODULE SYSTEM (DETECTED): this project is ESM** (\`"type": "module"\`). Use \`import\` and \`await jest.unstable_mockModule(...)\` before \`await import(...)\` of the app.\n`;
    }
    prompt += `- Follow the repository's module system and existing integration test mocking pattern shown below (if ESM \`"type": "module"\`, use \`import { jest, describe, it, test, expect, beforeAll, afterAll, beforeEach, afterEach } from '@jest/globals';\` and \`await jest.unstable_mockModule(...)\` BEFORE dynamically importing routes/app; if CommonJS, use \`require\` and \`jest.mock(...)\`).\n`;
    prompt += `- **REAL INTEGRATION BOUNDARY — NEVER MOCK, SPY ON, OR STUB INTERNAL MODULES:** NEVER pass internal application modules (\`services/*\`, \`repositories/*\`, \`integrations/*\`, \`adapters/*\`, \`clients/*\`, \`controllers/*\`, \`routes/*\`, \`middlewares/*\`, \`utils/*\`, \`validators/*\`) to \`jest.unstable_mockModule(...)\`, \`jest.mock(...)\`, or \`jest.spyOn(...)\`, NEVER overwrite methods on internal wrapper/client instances (e.g. NEVER write \`stripeClient.createCheckoutSession = jest.fn()\` or \`jest.spyOn(someService, ...)\`), and NEVER use \`import * as svc\` to mutate or spy on ES module namespaces (which throws \`TypeError: Cannot assign to read only property of '[object Module]'\`)! Internal layers MUST execute for real so HTTP requests cover \`App -> Middleware -> Route -> Controller -> Service/Client -> Mocked External SDK/DB\` (>90% code coverage). Mock ONLY external third-party npm packages (\`@google/generative-ai\`, \`stripe\`, \`openai\`, \`nodemailer\`, \`@sendgrid/mail\`, \`twilio\`, \`axios\`) and leaf DB/daemon infrastructure (\`prisma\`, \`mongoose\`, \`socket.js\`, \`cron\`).\n`;
    prompt += `- **POPULATED DB FIXTURES FOR HIGH SERVICE COVERAGE:** In Happy Path and branch-coverage tests, configure mocked leaf DB queries (\`mockPrisma.<model>.<method>.mockResolvedValueOnce(...)\` or \`.mockRejectedValueOnce(...)\`) to return **populated realistic records** (non-empty arrays/objects with the exact properties, timestamps, and nested relations read by the service, or \`null\` when testing non-duplicate creation / not-found paths) so internal service loops, calculations, aggregations, and conditional branches execute completely!\n`;
    prompt += `- **EXTERNAL SDK MOCK RULE (ESM CRITICAL):** In Jest ESM (\`--experimental-vm-modules\`), ALWAYS mock external network/AI/payment SDKs imported by any service (\`@google/generative-ai\`, \`stripe\`, \`openai\`, \`axios\`, \`nodemailer\`) using \`await jest.unstable_mockModule(...)\` BEFORE \`await import(...app)\` so tests NEVER call real external APIs over the network! When mocking \`@google/generative-ai\`, \`getGenerativeModel()\` MUST implement BOTH \`generateContent\` AND \`startChat: jest.fn(() => ({ sendMessage: jest.fn().mockResolvedValue({ response: { text: () => 'Mock AI reply', usageMetadata: {} } }) }))\`. When mocking \`stripe\`, EVERY returned session/intent object MUST include \`created: Math.floor(Date.now() / 1000)\`, MUST implement \`checkout.sessions.list\` and \`paymentIntents.list\` returning \`{ data: [...] }\`, and \`retrieve(id)\` MUST throw when \`!id || !String(id).trim() || /non_existent|not_found/i.test(id)\`.\n`;
    prompt += `- Use inline chain calls: \`const res = await request(app).post(path).send(payload);\`.\n`;
    prompt += `- **DB ERROR SIMULATION:** query methods such as Mongoose \`Model.find\` / \`findById\` / \`findOne\` return chainable queries (\`.sort()\`, \`.populate()\`, \`.select()\`, \`.lean()\`). To force a 500, NEVER use \`mockRejectedValueOnce\` on them (the route calls \`.sort()\` on a plain Promise and the rejection leaks as an unhandled error that fails the test). Use \`jest.spyOn(Model, 'find').mockImplementationOnce(() => { throw new Error('Simulated DB error'); })\`, and always \`spy.mockRestore()\` afterwards. \`mockRejectedValueOnce\` is fine only for methods the route awaits directly (\`create\`, \`save\`, \`countDocuments\`, \`aggregate\`).\n`;
    prompt += `- Pass \`request()\` the Express app itself: when the entry exports an object (e.g. \`module.exports = { app, server }\`), destructure it (\`const { app } = require('<entry>')\`).\n`;
    prompt += `- Status assertions: \`expect(res.status).toBe(200);\`.\n`;
    prompt += `- Body assertions: assert ONLY fields actually returned by the controller/service below.\n`;
    prompt += `- **NEVER re-implement or duplicate inline app routes (e.g. NEVER write \`app.get("/", ...)\`) inside your test file.** Always import the real \`app\` from the project's entry file (e.g. \`index.js\` / \`app.js\`) or mount the real exported routers AFTER \`jest.unstable_mockModule(...)\` / \`jest.mock(...)\`. CovAI automatically guards \`app.listen()\` / \`server.listen()\` when running in Jest, so importing the real entry module is safe and required for true endpoint line coverage (100% of endpoints).\n`;
    prompt += `- DO NOT call \`app.listen()\` inside tests.\n`;
    prompt += `- Target file path: \`${targetFilePath || "tests/integration/orders.test.js"}\` (MUST reside inside \`tests/integration/\`; calculate all relative \`import\` / \`jest.unstable_mockModule\` paths relative to that exact file location).\n\n`;
  }

  const targetList =
    endpoints.length > 0 ? endpoints : extractValidEndpoints(sourceCode);
  const { entryFiles, routeFiles } = collectAppEntryAndRouteFiles(
    sourceCode,
    targetList,
  );
  if (!isPlaywright) {
    prompt += buildSelfListeningEntryGuide(entryFiles.length ? entryFiles : collectPlainServerEntries(sourceCode), targetFilePath);
    prompt += buildAuthContext(sourceCode, testFiles);
  }

  if (entryFiles.length > 0 || routeFiles.length > 0 || targetList.length > 0) {
    prompt += `### 1.2 APPLICATION ENTRY & EXACT ROUTE MOUNTING MAP (SOURCE OF TRUTH)\n`;
    prompt += `**CRITICAL ROUTING RULE:** Every request path in your tests MUST match the exact mounted URL below. **NEVER invent or prepend \`/api\` unless the Express entry file explicitly mounts that router with \`app.use('/api', router)\`.**\n`;
    if (targetList.length > 0) {
      if (isTargetedBatch) {
        prompt += `**STRICT TARGETED ENDPOINT SCOPE (MANDATORY):** The user explicitly selected ONLY the **${targetList.length}** endpoint(s) listed below. You MUST generate \`${isPlaywright ? "test" : "it"}(...)\` scenarios **EXCLUSIVELY** for these ${targetList.length} endpoint(s). **DO NOT** write any test case whose primary HTTP request targets any unselected endpoint in the project (any out-of-scope endpoint tests will be rejected and stripped)!\n`;
      }
      prompt += `Exact Mounted Endpoints (ALL ${targetList.length} MUST be tested${isTargetedBatch ? " — AND NO OTHERS" : ""}):\n`;
      targetList.forEach((ep, idx) => {
        const epMethod = (ep.method || "GET").toUpperCase();
        const epPath = ep.fullPath || ep.path || "/";
        const reqCases = getEndpointRequiredCases(ep);
        prompt += `  ${idx + 1}. \`${epMethod} ${epPath}\` (Route file: \`${ep.routerFile || ep.sourceFile || "entry"}\`, Required cases: ${reqCases.length} -> ${reqCases.map((c) => c.promptHint).join(", ")})\n`;
      });
      prompt += `\n`;
    }
    const hasFastifyEntry = entryFiles.some(
      (ef) =>
        /\b(?:Fastify|fastify)\s*\(/.test(ef.content || "") ||
        /\bfrom\s+['"]fastify['"]/.test(ef.content || ""),
    );
    const hasRawHttpServerEntry = entryFiles.some(
      (ef) =>
        /\bcreateServer\s*\(/.test(ef.content || "") &&
        !/\bexpress\s*\(/.test(ef.content || "") &&
        !/\b(?:Fastify|fastify)\s*\(/.test(ef.content || ""),
    );
    for (const ef of entryFiles) {
      let relImportExample = "";
      if (targetFilePath && ef.path) {
        const fromParts = normalizeFilePath(targetFilePath)
          .split("/")
          .slice(0, -1);
        const toParts = normalizeFilePath(ef.path).split("/");
        let common = 0;
        while (
          common < fromParts.length &&
          common < toParts.length &&
          fromParts[common] === toParts[common]
        ) {
          common++;
        }
        const ups =
          "../".repeat(Math.max(0, fromParts.length - common)) || "./";
        relImportExample = `${ups}${toParts.slice(common).join("/")}`;
      }
      const isFastify =
        /\b(?:Fastify|fastify)\s*\(/.test(ef.content || "") ||
        /\bfrom\s+['"]fastify['"]/.test(ef.content || "");
      const isRawHttpEntry =
        !isFastify &&
        /\bcreateServer\s*\(/.test(ef.content || "") &&
        !/\bexpress\s*\(/.test(ef.content || "");
      const entryLabel = isFastify
        ? `Fastify Application Entry File (use buildApp() + await app.ready() + app.inject({ method, url, payload }) or request(app.server))`
        : isRawHttpEntry
          ? `Node http.Server Entry File (http.createServer — NOT Express; app.handle does NOT exist)`
          : `Express Entry File (EXACT app.use mounts & imports)`;
      const importHint = relImportExample
        ? isFastify && /\bbuildApp\b/.test(ef.content || "")
          ? `\n// Import in test via: const { buildApp } = await import('${relImportExample}');`
          : `\n// CovAI Runner AUTOMATICALLY patches this entry at runtime to add 'export default app' and guard '.listen()' even if the raw file below only shows named exports (e.g. 'export { io }') or no export.\n// ALWAYS import 'app' in your test via: const { default: app } = await import('${relImportExample}');`
        : "";
      prompt += `\`\`\`javascript\n// ${entryLabel}: ${ef.path}${importHint}\n${ef.content.slice(0, 2500)}\n\`\`\`\n`;
    }
    if (hasFastifyEntry) {
      prompt += `**FASTIFY ENTRY RULE (CRITICAL):** The backend uses **Fastify** (NOT Express). When the entry exports \`buildApp\` (or \`createApp\`), instantiate it in \`beforeAll\` via \`app = await buildApp({ logger: false, ...mockDependencies }); await app.ready();\` and close it in \`afterAll(async () => { await app?.close?.(); })\`. Execute HTTP requests using \`const res = await app.inject({ method: 'GET', url: '/...', headers: {...}, payload: {...} });\` (checking \`res.statusCode\` and \`res.json()\`) OR \`await request(app.server).get('/...')\`. Note: if \`buildApp\` accepts \`{ prismaClient, redisClient, storageAdapter, envOverrides }\` in options, pass your mocked clients directly into \`buildApp(...)\`!\n`;
    }
    if (hasRawHttpServerEntry) {
      prompt += `**NODE HTTP SERVER RULE:** The entry file creates a native \`http.Server\` via \`http.createServer(...)\` (NOT Express). Supertest \`request(app)\` supports \`http.Server\` directly, but \`app.handle\` is \`undefined\`. **NEVER access, bind, or overwrite \`app.handle\` (e.g. NEVER write \`app.handle.bind(app)\`).**\n`;
    }
    for (const rf of routeFiles) {
      prompt += `\`\`\`javascript\n// Route Definition: ${rf.path}\n${rf.content.slice(0, 800)}\n\`\`\`\n`;
    }
    prompt += `\n`;
  }

  const sampleTestFiles = (testFiles || [])
    .filter((tf) => tf?.content && tf.content.trim().length > 0)
    .slice(0, 2);
  if (sampleTestFiles.length > 0) {
    prompt += `### 1.5 EXISTING REPOSITORY TEST PATTERN (AUTH/FIXTURE REFERENCE ONLY — FOLLOW SECTION 1.2 FOR ROUTE MOUNTS, AND DO NOT COPY ANY MOCKING/SPYING/STUBBING OF INTERNAL SERVICES OR INTEGRATION CLIENT CLASSES!)\n`;
    for (const tf of sampleTestFiles) {
      const sanitizedSample = String(tf.content)
        .slice(0, 1500)
        .replace(
          /(?:await\s+)?jest\.(?:unstable_mockModule|mock)\s*\(\s*(['"])[^'"]*\/(?:services|repositories|controllers|integrations|adapters)\/[^'"]*\1[\s\S]*?\)\s*;?/g,
          "// [Note: Do NOT mock internal project services/integrations here — mock only external npm packages]",
        );
      prompt += `\`\`\`javascript\n// Existing test: ${tf.path || "integration.test.js"}\n${sanitizedSample}\n\`\`\`\n\n`;
    }
  }

  prompt += `### 2. REQUIRED CASE CONTRACT & 5-TIER COVERAGE STRATEGY\n`;
  prompt += `- Cover the 5 core API integration tiers across all endpoints: **Tier 1 — Happy Path (200 / 201)**, **Tier 2 — Negative Validation (400 Bad Request)**, **Tier 3 — Authentication & Authorization**, **Tier 4 — Not Found & Conflicts**, and **Tier 5 — Edge Cases & Boundary Limits**.\n`;
  prompt += `- Generate at least one dedicated \`${isPlaywright ? "test" : "it"}(...)\` block for EVERY item under **Required Cases to Generate** across ALL **${targetList.length}** endpoints (never skip any endpoint!), plus additional distinct \`${isPlaywright ? "test" : "it"}(...)\` blocks where needed to exercise uncovered branch conditions in the controller/service (e.g. distinct query params, event types, modes, empty vs non-empty DB results, or fallback branches).\n`;
  prompt += `- Existing user/project scenarios are authoritative for the required case they already cover. Existing tests must remain untouched.\n`;
  prompt += `- **STRICT STATUS ASSERTION:** Assert ONE exact HTTP status code per test (e.g. \`expect(res.status).toBe(200)\`, \`400\`, \`404\`, \`500\`). NEVER hedge with \`expect([200, 201, 404]).toContain(res.status)\`. Always inspect the controller's \`catch\` block in Section 3 to know the exact status code returned (e.g. if a Required Case label says \`Not Found / Conflict (404 / 409)\` or \`Validation (400)\` but the controller actually returns \`400\` or \`500\` for that path, still generate the test case and assert the controller's REAL HTTP status code — never treat status label mismatches as a blocker!).\n`;
  prompt += `- **UNIQUE TEST TITLES RULE:** Every \`${isPlaywright ? "test" : "it"}(...)\` title MUST be globally unique across the entire file by including the endpoint/resource context (e.g. \`"Validation Error [POST /summarize]: returns 400 when content is missing"\` instead of generic \`"Validation Error: returns 400 when content is missing"\`).\n`;
  prompt += `- **EXCEPTION / EDGE CASE (500) RULE:** For every \`Edge / Server Error (500)\` required case, trigger the controller's \`catch\` / error handler strictly by calling \`.mockRejectedValueOnce(new Error("Simulated internal error"))\` on the mocked leaf DB query (e.g. \`prismaMock.<model>.<method>\`), mocked external npm SDK method (e.g. \`stripe\` / \`@google/generative-ai\`), or \`fs\` call ONLY for that test (never mutate shared mock behavior across tests), **AND ALWAYS SEND A VALID NON-EMPTY REQUEST BODY/PARAMS** (never send \`content: ''\` or missing required fields when testing a 500 error, or input validation will return 400 before the mocked DB/SDK call runs!). **NEVER fabricate errors by calling or reassigning \`app.handle\` / \`app.handle.bind(app)\`**, and NEVER use \`jest.spyOn\` on internal services for 200/201/400/404 scenarios (only if an endpoint's entire call chain makes ZERO leaf DB/SDK/fs calls at all may a 500 test wrap a temporary spy in \`try { ... } finally { spy.mockRestore(); }\`). Assert \`expect(res.status).toBe(500)\` plus the actual JSON error key from the controller.\n`;
  prompt += `- **URL PARAM BLANK/VALIDATION RULE:** When testing 400 validation on a blank/whitespace URL param (e.g. \`/:sessionId\`), ALWAYS use URL-encoded \`/%20\` (NEVER raw unencoded spaces like \`'/   '\`, which HTTP/Express strips to a trailing slash and returns 404!).\n`;
  prompt += `- **AUTO-VIVIFYING PRISMA & LEAF MODULE MOCKS RULE:** NEVER mock internal project \`services/*\`, \`controllers/*\`, \`routes/*\`, \`repositories/*\`, or \`utils/*\`. When mocking \`prisma\`, use a Proxy-backed mock so EVERY model and method (\`findUnique\`, \`findFirst\`, \`findMany\`, \`create\`, \`createMany\`, \`update\`, \`updateMany\`, \`upsert\`, \`delete\`, \`deleteMany\`, \`count\`, \`aggregate\`, \`groupBy\`, \`$connect\`, \`$disconnect\`, \`$transaction\`) exists automatically without throwing \`TypeError: ... is not a function\`: \`const createModelMock = () => ({ findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]), create: jest.fn().mockImplementation(async (a) => ({ id: 'id-1', ...(a?.data || {}) })), createMany: jest.fn().mockResolvedValue({ count: 1 }), update: jest.fn().mockImplementation(async (a) => ({ id: 'id-1', ...(a?.data || {}) })), updateMany: jest.fn().mockResolvedValue({ count: 1 }), upsert: jest.fn().mockImplementation(async (a) => ({ id: 'id-1', ...(a?.create || a?.update || {}) })), delete: jest.fn().mockResolvedValue({ id: 'id-1' }), deleteMany: jest.fn().mockResolvedValue({ count: 1 }), count: jest.fn().mockResolvedValue(0), aggregate: jest.fn().mockResolvedValue({ _sum: {}, _avg: {}, _min: {}, _max: {}, _count: 0 }), groupBy: jest.fn().mockResolvedValue([]) }); const prismaModels = {}; const prismaMock = new Proxy({ $connect: jest.fn().mockResolvedValue(true), $disconnect: jest.fn().mockResolvedValue(true), $transaction: jest.fn().mockImplementation(async (fn) => Array.isArray(fn) ? Promise.all(fn) : fn(prismaMock)) }, { get(t, p) { if (p in t || typeof p === 'symbol') return t[p]; if (!prismaModels[p]) prismaModels[p] = createModelMock(); return prismaModels[p]; } });\`. When mocking \`socket.js\` or side-effect config modules, export ALL \`default\` AND named exports from that file.\n`;
  prompt += `- **IMPORT REAL ENTRY APP:** Whenever an Express entry file is shown in Section 1.2 (e.g. \`index.js\` / \`app.js\`), mock ONLY leaf DB/daemon infrastructure (\`prisma\`, \`socket\`, \`cron\`) and external third-party npm SDK packages (\`@google/generative-ai\`, \`stripe\`, \`nodemailer\` — NEVER internal project \`services/*\` files!) BEFORE dynamically importing the real entry file \`const { default: app } = await import(...)\` — never re-declare synthetic \`app.get("/", ...)\` stubs.\n\n`;

  prompt += `### 3. DEEP API ENDPOINT INVENTORY & SOURCE CONTEXT\n\n`;

  const emittedDependencyModules = new Set();
  for (const ep of targetList) {
    const deepCtx = harvestApiDeepContext({ endpoint: ep, sourceCode });
    // An empty array is meaningful: every required case is already owned by
    // an existing project test. Do not fall back to the full required-case
    // list, otherwise the prompt silently asks the model to recreate
    // duplicates.
    const requiredHints = Array.isArray(ep.missingCoverageRequested)
      ? ep.missingCoverageRequested
      : getEndpointRequiredCases(ep).map((c) => c.promptHint);

    prompt += `#### Endpoint: \`${deepCtx.method} ${deepCtx.path}\`\n`;
    prompt += `- Controller File: \`${deepCtx.controllerFile}\`\n`;
    prompt += `- Required Cases to Generate (EXACT COUNT = ${requiredHints.length}): ${requiredHints.length > 0 ? requiredHints.join(" | ") : "NONE — preserve existing scenarios and do not emit tests for this endpoint"}\n`;

    if (
      Array.isArray(ep.existingScenarios) &&
      ep.existingScenarios.length > 0
    ) {
      prompt += `- **Existing User Scenarios (Preserved Separately — Reference Only)**:\n`;
      ep.existingScenarios.forEach((ex) => {
        prompt += `  * \`${ex.testName}\` (${ex.caseLabel || ex.caseKey}, Expected ${ex.expectedStatus || "asserted"})\n`;
      });
    }

    if (deepCtx.middlewares && deepCtx.middlewares.length > 0) {
      prompt += `- Active Middlewares: ${deepCtx.middlewares.map((m) => m.name || m).join(", ")}\n`;
    }

    if (deepCtx.controllerSnippet) {
      prompt += `\`\`\`javascript\n// Handler Snippet:\n${deepCtx.controllerSnippet.slice(0, 2500)}\n\`\`\`\n`;
    }

    if (
      Array.isArray(deepCtx.importedModules) &&
      deepCtx.importedModules.length > 0
    ) {
      const sharedRefs = [];
      for (const mod of deepCtx.importedModules.slice(0, 5)) {
        const modKey = String(mod.filePath || "").replace(/\\/g, "/");
        if (modKey && emittedDependencyModules.has(modKey)) {
          sharedRefs.push(`\`${modKey}\``);
          continue;
        }
        if (modKey) emittedDependencyModules.add(modKey);
        prompt += `\`\`\`javascript\n// Dependency Module (${mod.filePath}):\n${String(mod.content).slice(0, 6500)}\n\`\`\`\n`;
      }
      if (sharedRefs.length > 0) {
        prompt += `- Shared Dependency Modules (full source already provided above): ${sharedRefs.join(", ")}\n`;
      }
    }

    if (deepCtx.branchConditions.length > 0) {
      prompt += `- **Discovered Branch Conditions to Cover**:\n`;
      deepCtx.branchConditions.forEach((b) => {
        prompt += `  * Line ${b.line} (${b.category}): Condition \`${b.condition}\` -> Expect HTTP ${b.suggestedStatus}\n`;
      });
    }

    if (deepCtx.relatedModels.length > 0) {
      prompt += `- **Database Constraints**:\n`;
      deepCtx.relatedModels.forEach((m) => {
        const reqNames = m.requiredFields
          .map((f) => `${f.name} (${f.type})`)
          .join(", ");
        prompt += `  * Model \`${m.modelName}\` Required Non-Nullable Fields: [${reqNames || "none"}]\n`;
      });
    }

    if (deepCtx.frontendCallers.length > 0) {
      prompt += `- **Frontend Consumer Expectations (Ground Truth)**:\n`;
      deepCtx.frontendCallers.slice(0, 2).forEach((fc) => {
        prompt += `\`\`\`javascript\n// File: ${fc.filePath}\n${fc.snippet.slice(0, 300)}\n\`\`\`\n`;
      });
    }

    prompt += `\n`;
  }

  if (uncoveredBranches.length > 0) {
    prompt += `### 4. UNCOVERED BRANCH CONSTRAINTS (HIGH PRIORITY GATING CONDITIONS)\n`;
    prompt += `Coverage analysis identified the following uncovered branches. You MUST target them:\n`;
    uncoveredBranches.slice(0, 8).forEach((b, idx) => {
      prompt += `${idx + 1}. File: \`${b.filePath || "controller"}\` | Line: ${b.line} | Missing Path: ${JSON.stringify(b.missingPaths || [])}\n`;
    });
    prompt += `\n`;
  }

  prompt += `### 5. REQUIRED OUTPUT JSON FORMAT\n`;
  prompt += `- **NON-EMPTY SUITE MANDATE (CRITICAL):** You MUST generate a complete, runnable test file inside \`tests[0].content\` covering ALL ${targetList.length} endpoints. **NEVER return \`"tests": []\` or a \`"blockers"\` / \`"reason"\` refusal!** CovAI executes Supertest in a hermetic in-process runner where mocking leaf persistence/SDKs (\`prisma\`, \`mongoose\`, \`stripe\`, \`@google/generative-ai\`, \`socket.js\`, \`cron\`) while running real \`App -> Middleware -> Route -> Controller -> Service\` code is the official, required integration architecture (no external test DB container is needed), and CovAI's runner automatically injects \`export default app\` into the Express entry file at runtime. If any dependency excerpt is truncated, infer conservatively from the controller, route, and schema context.\n`;
  prompt += `Output MUST be a JSON object inside a \`\`\`json\`\`\` code block:\n`;
  prompt += `\`\`\`json\n`;
  prompt += `{\n`;
  prompt += `  "tests": [\n`;
  prompt += `    {\n`;
  prompt += `      "filePath": "${targetFilePath || (isPlaywright ? "tests/api/orders.api.spec.js" : "tests/integration/orders.test.js")}",\n`;
  prompt += `      "content": "// Full runnable test code with describe/it or test blocks..."\n`;
  prompt += `    }\n`;
  prompt += `  ]\n`;
  prompt += `}\n`;
  prompt += `\`\`\`\n\n`;
  prompt += `OUTPUT STRICTLY VALID JSON ONLY. NO OTHER EXPLANATORY TEXT OUTSIDE THE JSON BLOCK.`;

  return withAgentContext(prompt, "integration-test");
};

/**
 * Builds a targeted repair prompt after running generated integration tests against
 * the actual Express app / Jest runner when one or more scenarios fail.
 */
export const buildIntegrationRepairPrompt = ({
  code = "",
  failureSummary = "",
  framework = "supertest",
  endpoints = [],
  sourceCode = [],
  targetFilePath = null,
  missingCases = [],
  unexpectedPaths = [],
  isTargetedBatch = false,
  testRunner = "jest",
} = {}) => {
  const isPlaywright =
    framework === "playwright" ||
    String(framework).toLowerCase().includes("playwright");
  const isVitestRunner =
    !isPlaywright && String(testRunner || "").toLowerCase() === "vitest";
  const { entryFiles, routeFiles } = collectAppEntryAndRouteFiles(
    sourceCode,
    endpoints,
  );
  let prompt = `You are a Principal Node.js QA & Test Repair Engineer.\n`;
  prompt += `We executed the generated ${isPlaywright ? "Playwright API" : isVitestRunner ? "Vitest HTTP integration" : "Supertest + Jest"} integration test suite${targetFilePath ? ` at \`${targetFilePath}\`` : ""} against the project and one or more test cases FAILED or missed required endpoints.\n`;
  prompt += `Fix ALL failing test cases AND add any missing endpoint scenarios so that EVERY endpoint (${endpoints.length} total) and EVERY required test case passes 100% when executed in ${isVitestRunner ? "Vitest" : "Jest"} (NODE_ENV=test).\n`;
  if (isTargetedBatch) {
    prompt += `**STRICT TARGETED ENDPOINT SCOPE:** Generate/keep scenarios EXCLUSIVELY for the ${endpoints.length} selected endpoint(s) listed in Section 3. Remove or avoid any scenario targeting unselected routes!\n`;
  }
  if (isVitestRunner) {
    prompt += `**VITEST RUNNER RULE:** Import \`{ describe, it, test, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'\` and use \`vi.mock\` / \`vi.fn\` (NEVER \`@jest/globals\` or \`jest.*\`).\n`;
  }
  prompt += `\n`;

  if (!isPlaywright) {
    prompt += buildSelfListeningEntryGuide(entryFiles.length ? entryFiles : collectPlainServerEntries(sourceCode), targetFilePath);
    prompt += buildAuthContext(sourceCode);
  }
  if (targetFilePath) {
    prompt += `### 0. TARGET TEST FILE PATH\n\`${targetFilePath}\` (all relative \`import\`, \`jest.unstable_mockModule\`, \`jest.mock\`, and \`require\` specifiers MUST resolve accurately relative to this file directory).\n\n`;
  }

  prompt += `### 1. CURRENT FAILING TEST FILE\n\`\`\`javascript\n${code}\n\`\`\`\n\n`;
  prompt += `### 2. ACTUAL JEST EXECUTION FAILURE OUTPUT\n\`\`\`\n${String(failureSummary).slice(0, 8500)}\n\`\`\`\n\n`;

  if (
    (Array.isArray(missingCases) && missingCases.length > 0) ||
    (Array.isArray(unexpectedPaths) && unexpectedPaths.length > 0)
  ) {
    prompt += `### 2.5 MISSING OR MISMATCHED ENDPOINT COVERAGE (MUST FIX TO REACH 100%)\n`;
    if (missingCases.length > 0) {
      prompt += `- **MISSING REQUIRED ENDPOINTS/CASES (YOU MUST INCLUDE ALL OF THESE):**\n`;
      for (const mc of missingCases) {
        prompt += `  * \`${mc.method} ${mc.path}\` -> Missing: ${mc.missingLabels.join(", ")}\n`;
      }
    }
    if (unexpectedPaths.length > 0) {
      prompt += `- **WRONG REQUEST PATHS DETECTED IN TESTS (DO NOT USE WRONG PREFIX LIKE \`/api\` UNLESS IN ENTRY FILE):**\n`;
      for (const up of unexpectedPaths) {
        prompt += `  * \`${up.method} ${up.path}\` in test "${up.testName}"\n`;
      }
    }
    prompt += `\n`;
  }

  if (entryFiles.length > 0 || routeFiles.length > 0) {
    prompt += `### 2.8 EXPRESS ENTRY & ROUTE FILES (EXACT APP MOUNTS — CHECK BEFORE TOUCHING ROUTES!)\n`;
    for (const ef of entryFiles) {
      const isRawHttpEntry =
        /\bcreateServer\s*\(/.test(ef.content || "") &&
        !/\bexpress\s*\(/.test(ef.content || "");
      const entryLabel = isRawHttpEntry
        ? `Node http.Server Entry File (http.createServer — NOT Express; app.handle is undefined)`
        : `Express Entry File`;
      prompt += `\`\`\`javascript\n// ${entryLabel}: ${ef.path}\n${ef.content.slice(0, 2200)}\n\`\`\`\n`;
    }
    for (const rf of routeFiles) {
      prompt += `\`\`\`javascript\n// Route File: ${rf.path}\n${rf.content.slice(0, 600)}\n\`\`\`\n`;
    }
    prompt += `\n`;
  }

  if (Array.isArray(endpoints) && endpoints.length > 0) {
    prompt += `### 3. ACTUAL ENDPOINT & DEPENDENCY SOURCE CONTEXT (ALL ${endpoints.length} ENDPOINTS)\n`;
    const emittedRepairModules = new Set();
    for (const ep of endpoints) {
      const deepCtx = harvestApiDeepContext({ endpoint: ep, sourceCode });
      const reqCases = getEndpointRequiredCases(ep);
      prompt += `- \`${deepCtx.method} ${ep.fullPath || deepCtx.path}\` (${deepCtx.controllerFile}) | Required: ${reqCases.map((c) => c.promptHint).join(", ")}\n`;
      if (deepCtx.controllerSnippet) {
        prompt += `\`\`\`javascript\n${deepCtx.controllerSnippet.slice(0, 1400)}\n\`\`\`\n`;
      }
      const sharedRefs = [];
      for (const mod of (deepCtx.importedModules || []).slice(0, 4)) {
        const modKey = String(mod.filePath || "").replace(/\\/g, "/");
        if (modKey && emittedRepairModules.has(modKey)) {
          sharedRefs.push(`\`${modKey}\``);
          continue;
        }
        if (modKey) emittedRepairModules.add(modKey);
        prompt += `\`\`\`javascript\n// ${mod.filePath}\n${String(mod.content).slice(0, 7500)}\n\`\`\`\n`;
      }
      if (sharedRefs.length > 0) {
        prompt += `  (Shared modules already shown above: ${sharedRefs.join(", ")})\n`;
      }
    }
  }

  prompt += `### 4. STRICT REPAIR RULES\n`;
  prompt += `1. Keep ONE single top-level import block (no duplicate imports/declarations).\n`;
  prompt += `2. Fix wrong payloads, missing DB/external SDK mocks (NEVER mock internal project \`services/*\`, \`controllers/*\`, \`routes/*\`, \`repositories/*\`, or \`utils/*\` — mock ONLY external SDKs like \`@google/generative-ai\`, \`stripe\`, \`nodemailer\` and leaf DB/socket/cron modules; read the controller/service \`console.error\` / \`TypeError\` / \`RangeError\` in Section 2 carefully — if mocking \`prisma\`, use a Proxy-backed mock or ensure EVERY model used in Section 3 has \`findUnique\`, \`findFirst\`, \`findMany\`, \`create\`, \`update\`, \`upsert\`, \`delete\`, \`deleteMany\`, \`count\`, \`aggregate\`, \`groupBy\`, \`$transaction\`; in ESM import \`{ jest, describe, it, test, expect, beforeAll, afterAll, beforeEach, afterEach } from '@jest/globals'\` and use \`await jest.unstable_mockModule(...)\` BEFORE \`await import(...)\`; if the entry exports a \`node:http\` \`http.Server\` from \`http.createServer(...)\`, \`app.handle\` is \`undefined\` so NEVER access \`app.handle\` or \`app.handle.bind(app)\`), wrong route mount prefixes (check Section 2.8!), or hallucinated response body keys (verify exact field names like \`sessionId\` vs \`id\` in Section 3).\n`;
  prompt += `3. Assert ONE exact HTTP status code per test (matching what the controller's \`catch\` block or response actually returns for that case — e.g. 400 vs 404). When a 500 error test failed with \`Received: 400\`, your test sent an empty/invalid payload (like \`content: ''\`) that triggered validation before the mocked service threw — replace it with a VALID non-empty payload so the mocked \`.mockRejectedValueOnce(...)\` is reached! When a Stripe route failed with 400/500, ensure mocked Stripe objects include \`created: Math.floor(Date.now() / 1000)\` and \`checkout.sessions.list\` / \`paymentIntents.list\`, OR remove \`jest.unstable_mockModule('stripe', ...)\` to use CovAI's built-in complete Stripe mock.\n`;
  prompt += `4. Do NOT delete failing endpoints or scenarios — fix them so ALL ${endpoints.length} endpoints and ALL required cases are covered AND PASSING. Never replace a real imported route/app handler with a stubbed inline \`app.get(...)\` in the test file.\n`;
  prompt += `5. Return ONLY a JSON object inside \`\`\`json\`\`\`:\n\`\`\`json\n{\n  "content": "// Complete repaired, runnable test file..."\n}\n\`\`\``;

  return withAgentContext(prompt, "integration-test", { phase: "repair" });
};

/**
 * Validates generated test code using Babel AST parser.
 * Checks for syntax validity, framework conformance, and quarantine against dangerous APIs.
 *
 * @param {string} code - Test code content
 * @param {"supertest" | "playwright"} [framework] - Framework
 * @returns {{ valid: boolean, ast: Object }}
 */
export const validateIntegrationTestCode = (
  code = "",
  framework = "supertest",
) => {
  if (!code || typeof code !== "string" || !code.trim()) {
    throw new ServiceError("Generated test code is empty", 422);
  }

  const ast = parseCodeToAst(code);

  const checkNode = (node) => {
    if (!node || typeof node !== "object") return;

    // Check dangerous imports
    if (node.type === "ImportDeclaration" && node.source?.value) {
      if (FORBIDDEN_MODULES.includes(node.source.value)) {
        throw new ServiceError(
          `Generated test contains forbidden module import: ${node.source.value}`,
          422,
        );
      }
    }

    // Check dangerous require calls
    if (
      node.type === "CallExpression" &&
      node.callee?.type === "Identifier" &&
      node.callee.name === "require" &&
      node.arguments?.[0]?.value &&
      FORBIDDEN_MODULES.includes(node.arguments[0].value)
    ) {
      throw new ServiceError(
        `Generated test contains forbidden module require: ${node.arguments[0].value}`,
        422,
      );
    }

    // Check dangerous function calls
    if (
      node.type === "CallExpression" &&
      node.callee?.type === "Identifier" &&
      FORBIDDEN_IDENTIFIERS.includes(node.callee.name)
    ) {
      throw new ServiceError(
        `Generated test contains forbidden call: ${node.callee.name}()`,
        422,
      );
    }

    if (
      node.type === "CallExpression" &&
      node.callee?.type === "MemberExpression"
    ) {
      const obj = node.callee.object?.name;
      const prop = node.callee.property?.name;
      const callName = `${obj}.${prop}`;
      if (FORBIDDEN_CALLS.includes(callName)) {
        throw new ServiceError(
          `Generated test contains forbidden call: ${callName}()`,
          422,
        );
      }
    }

    for (const k of Object.keys(node)) {
      const child = node[k];
      if (Array.isArray(child)) {
        for (const item of child) checkNode(item);
      } else if (child && typeof child === "object" && child.type) {
        checkNode(child);
      }
    }
  };

  checkNode(ast.program);

  return { valid: true, ast };
};

/**
 * Builds an AI repair prompt to fix an existing faulty test file based on
 * runtime failure diagnostics and last executed line traces.
 *
 * @param {Object} params
 * @param {string} params.testFileContent - Existing faulty test code
 * @param {string} params.testFilePath - Relative file path of the test
 * @param {Object} params.failureReport - Diagnostic details from diagnoseApiFailureLayer
 * @param {Object} [params.endpoint] - Target API endpoint
 * @param {Array<Object>} [params.sourceCode] - Source code files
 * @param {"supertest" | "playwright"} [params.framework] - Target framework
 * @returns {string} Repair prompt
 */
export const buildFaultyTestFixPrompt = ({
  testFileContent = "",
  testFilePath = "",
  failureReport = {},
  endpoint = {},
  sourceCode = [],
  framework = "supertest",
} = {}) => {
  let prompt = `You are an expert Test Automation Engineer specializing in repairing broken API integration tests.\n`;
  prompt += `A pre-existing test file in the repository failed during execution.\n\n`;

  prompt += `### 1. FAILING TEST FILE: \`${testFilePath}\`\n`;
  prompt += `\`\`\`javascript\n${testFileContent}\n\`\`\`\n\n`;

  prompt += `### 2. RUNTIME FAILURE DIAGNOSTICS & TRACEABILITY\n`;
  prompt += `- **Failure Layer**: \`${failureReport.failureLayer || "UNKNOWN_ERROR"}\`\n`;
  prompt += `- **Explanation**: ${failureReport.explanation || "N/A"}\n`;
  prompt += `- **Failing Component**: \`${failureReport.failingComponent || "Unknown"}\`\n`;

  if (failureReport.lastExecutedLine) {
    prompt += `- **Last Executed Line**: Line ${failureReport.lastExecutedLine.line} in \`${failureReport.lastExecutedLine.filePath || endpoint.controllerFile || "controller"}\`\n`;
    if (failureReport.lastExecutedLine.codeSnippet) {
      prompt += `\`\`\`javascript\n// Last Executed Code Snippet:\n${failureReport.lastExecutedLine.codeSnippet}\n\`\`\`\n`;
    }
  }

  if (failureReport.suggestedFix) {
    prompt += `- **Diagnostic Recommendation**: ${failureReport.suggestedFix}\n`;
  }

  if (endpoint && endpoint.controllerSnippet) {
    prompt += `\n### 3. ACTUAL CONTROLLER IMPLEMENTATION (GROUND TRUTH)\n`;
    prompt += `\`\`\`javascript\n${endpoint.controllerSnippet}\n\`\`\`\n\n`;
  }

  prompt += `### 4. REPAIR INSTRUCTIONS\n`;
  prompt += `1. Fix the broken assertions, payloads, headers, or route paths so the test accurately matches the actual implementation contract.\n`;
  prompt += `2. If the failure layer was \`ASSERTION_FAILED\`, align the expected status code and response body fields with the actual controller response.\n`;
  prompt += `3. If the failure layer was \`MIDDLEWARE_REJECTED\`, supply valid auth headers or mock authorization context.\n`;
  prompt += `4. If the failure layer was \`ROUTER_NOT_FOUND\`, correct the URL path or HTTP method to match the router mount definition.\n`;
  prompt += `5. Output the complete repaired test file in the following JSON format inside a \`\`\`json\`\`\` code block:\n\n`;
  prompt += `\`\`\`json\n`;
  prompt += `{\n`;
  prompt += `  "filePath": "${testFilePath}",\n`;
  prompt += `  "fixedContent": "// Repaired, full runnable test code...",\n`;
  prompt += `  "repairSummary": "Explanation of changes made to fix the test"\n`;
  prompt += `}\n`;
  prompt += `\`\`\`\n`;

  return withAgentContext(prompt, "integration-test", { phase: "repair" });
};

const PRISMA_PROXY_HELPER_SNIPPET = `const __covaiPrismaResetters = [];
const __covaiMockLib = typeof vi !== "undefined" ? vi : jest;
globalThis.__covaiResetPrismaMocks = () => { for (const fn of __covaiPrismaResetters) fn(); };
const mockCovaiPrismaProxy = (raw = {}) => {
  const defaultImplFor = (p) => {
    if (p === "findMany" || p === "groupBy") return async () => [];
    if (p === "count") return async () => 0;
    if (p === "findUnique" || p === "findFirst") return async () => null;
    if (p === "deleteMany" || p === "updateMany" || p === "createMany") return async () => ({ count: 1 });
    if (p === "aggregate") return async () => ({ _count: 0, _sum: {}, _avg: {}, _min: {}, _max: {} });
    return async (a) => ({ id: "1", ...(a?.create || a?.data || a?.update || {}) });
  };
  const mkFn = (impl) => {
    const fn = __covaiMockLib.fn().mockImplementation(impl);
    __covaiPrismaResetters.push(() => fn.mockReset().mockImplementation(impl));
    return fn;
  };
  const wrapModel = (m = {}) => {
    for (const key of Object.keys(m)) {
      if (__covaiMockLib.isMockFunction?.(m[key])) {
        const existingFn = m[key];
        const def = existingFn.getMockImplementation?.() || defaultImplFor(key);
        if (!existingFn.getMockImplementation?.()) existingFn.mockImplementation(def);
        __covaiPrismaResetters.push(() => existingFn.mockReset().mockImplementation(def));
      }
    }
    return new Proxy(m, {
      get(t, p) {
        if (p === "then" || typeof p === "symbol") return t[p];
        if (!(p in t)) {
          t[p] = mkFn(defaultImplFor(p));
        }
        return t[p];
      },
    });
  };
  for (const k of Object.keys(raw)) {
    if (!k.startsWith("$") && raw[k] && typeof raw[k] === "object" && !__covaiMockLib.isMockFunction?.(raw[k])) {
      raw[k] = wrapModel(raw[k]);
    }
  }
  let clientProxy;
  clientProxy = new Proxy(raw, {
    get(t, p) {
      if (p === "then" || typeof p === "symbol") return t[p];
      if (!(p in t)) {
        if (p === "$connect" || p === "$disconnect") t[p] = mkFn(async () => undefined);
        else if (p === "$queryRaw" || p === "$queryRawUnsafe") t[p] = mkFn(async () => []);
        else if (p === "$executeRaw" || p === "$executeRawUnsafe") t[p] = mkFn(async () => 1);
        else if (p === "$transaction") t[p] = mkFn(async (arg) => (Array.isArray(arg) ? Promise.all(arg) : arg(clientProxy)));
        else if (typeof p === "string" && !p.startsWith("$")) t[p] = wrapModel({});
      }
      return t[p];
    },
  });
  return clientProxy;
};
`;

/**
 * Ensures any hand-written plain-object Prisma mock in generated integration tests
 * is wrapped in an auto-vivifying Proxy so omitted Prisma model methods (e.g. update,
 * delete, deleteMany, groupBy, aggregate) lazily resolve to jest.fn() instead of
 * throwing TypeError: prisma.<model>.<method> is not a function.
 */
export const ensureAutoVivifyingPrismaMock = (code) => {
  if (!code || typeof code !== "string" || !/prisma/i.test(code)) return code;
  if (code.includes("mockCovaiPrismaProxy") || /\bnew\s+Proxy\s*\(/.test(code)) return code;

  let ast;
  try {
    ast = parse(code, {
      sourceType: "unambiguous",
      plugins: ["jsx", "typescript", "topLevelAwait"],
    });
  } catch (_) {
    return code;
  }

  const ranges = [];
  const addRange = (node) => {
    if (!node || typeof node.start !== "number" || typeof node.end !== "number") return;
    if (
      ranges.some(
        ([s, e]) =>
          (node.start >= s && node.end <= e) || (s >= node.start && e <= node.end),
      )
    ) {
      return;
    }
    ranges.push([node.start, node.end]);
  };

  for (const stmt of ast.program?.body || []) {
    if (stmt.type === "VariableDeclaration") {
      for (const decl of stmt.declarations || []) {
        if (
          decl.id?.type === "Identifier" &&
          /prisma/i.test(decl.id.name) &&
          decl.init?.type === "ObjectExpression"
        ) {
          addRange(decl.init);
        }
      }
    }
  }

  traverse(ast, {
    CallExpression(p) {
      const callee = p.node.callee;
      const isJestMock =
        callee?.type === "MemberExpression" &&
        callee.object?.type === "Identifier" &&
        (callee.object.name === "jest" || callee.object.name === "vi") &&
        callee.property?.type === "Identifier" &&
        (callee.property.name === "mock" ||
          callee.property.name === "unstable_mockModule" ||
          callee.property.name === "doMock");
      if (!isJestMock) return;
      const [specArg, factoryArg] = p.node.arguments || [];
      const specVal =
        specArg?.type === "StringLiteral" ? specArg.value : "";
      if (!/prisma/i.test(specVal)) return;
      if (
        factoryArg?.type !== "ArrowFunctionExpression" &&
        factoryArg?.type !== "FunctionExpression"
      ) {
        return;
      }
      let retObj = null;
      if (factoryArg.body?.type === "ObjectExpression") {
        retObj = factoryArg.body;
      } else if (factoryArg.body?.type === "BlockStatement") {
        const retStmt = factoryArg.body.body?.find(
          (s) => s.type === "ReturnStatement" && s.argument?.type === "ObjectExpression",
        );
        if (retStmt) retObj = retStmt.argument;
      }
      if (!retObj) return;
      const defaultProp = (retObj.properties || []).find(
        (prop) =>
          prop.type === "ObjectProperty" &&
          ((prop.key?.type === "Identifier" && prop.key.name === "default") ||
            (prop.key?.type === "StringLiteral" && prop.key.value === "default")),
      );
      if (defaultProp?.value?.type === "ObjectExpression") {
        addRange(defaultProp.value);
      } else if (
        !(retObj.properties || []).some(
          (prop) =>
            prop.type === "ObjectProperty" &&
            prop.key?.type === "Identifier" &&
            (prop.key.name === "default" || prop.key.name === "PrismaClient"),
        )
      ) {
        addRange(retObj);
      }
    },
  });

  if (ranges.length === 0) return code;

  ranges.sort((a, b) => b[0] - a[0]);
  let patched = code;
  for (const [start, end] of ranges) {
    patched = `${patched.slice(0, start)}mockCovaiPrismaProxy(${patched.slice(start, end)})${patched.slice(end)}`;
  }

  let insertOffset = 0;
  for (const stmt of ast.program?.body || []) {
    if (stmt.type === "ImportDeclaration" && typeof stmt.end === "number") {
      insertOffset = stmt.end;
    }
  }
  if (insertOffset > 0) {
    const nlIdx = patched.indexOf("\n", insertOffset);
    const pos = nlIdx !== -1 ? nlIdx + 1 : insertOffset;
    return `${patched.slice(0, pos)}\n${PRISMA_PROXY_HELPER_SNIPPET}${patched.slice(pos)}`;
  }
  return `${PRISMA_PROXY_HELPER_SNIPPET}\n${patched}`;
};

/**
 * Prevents Native ESM TypeError ("Cannot assign to read only property '...' of object '[object Module]'")
 * when generated tests import a module namespace (`import * as svc from '...'`) and attempt to spy on or
 * assign a property directly on the frozen ES Module Namespace exotic object instead of `svc.default`.
 */
export const sanitizeEsmNamespaceMutations = (code) => {
  if (!code || typeof code !== "string" || !/\bimport\s*\*\s*as\s+/.test(code)) {
    return code;
  }
  let ast;
  try {
    ast = parse(code, {
      sourceType: "module",
      plugins: ["jsx", "typescript", "topLevelAwait"],
    });
  } catch (_) {
    return code;
  }

  const namespaceNames = new Set();
  for (const stmt of ast.program?.body || []) {
    if (stmt.type === "ImportDeclaration") {
      for (const spec of stmt.specifiers || []) {
        if (spec.type === "ImportNamespaceSpecifier" && spec.local?.name) {
          namespaceNames.add(spec.local.name);
        }
      }
    }
  }
  if (namespaceNames.size === 0) return code;

  const edits = [];
  traverse(ast, {
    CallExpression(p) {
      const callee = p.node.callee;
      const isSpyOn =
        callee?.type === "MemberExpression" &&
        callee.object?.type === "Identifier" &&
        callee.object.name === "jest" &&
        callee.property?.type === "Identifier" &&
        callee.property.name === "spyOn";
      if (!isSpyOn) return;
      const firstArg = p.node.arguments?.[0];
      if (
        firstArg?.type === "Identifier" &&
        namespaceNames.has(firstArg.name) &&
        typeof firstArg.start === "number" &&
        typeof firstArg.end === "number"
      ) {
        const ns = firstArg.name;
        edits.push([
          firstArg.start,
          firstArg.end,
          `(${ns}.default && typeof ${ns}.default === "object" ? ${ns}.default : ${ns})`,
        ]);
      }
    },
    AssignmentExpression(p) {
      const left = p.node.left;
      if (
        left?.type === "MemberExpression" &&
        left.object?.type === "Identifier" &&
        namespaceNames.has(left.object.name) &&
        !(
          left.property?.type === "Identifier" &&
          left.property.name === "default"
        ) &&
        typeof left.object.start === "number" &&
        typeof left.object.end === "number"
      ) {
        const ns = left.object.name;
        edits.push([
          left.object.start,
          left.object.end,
          `(${ns}.default && typeof ${ns}.default === "object" ? ${ns}.default : Object.assign({}, ${ns}))`,
        ]);
      }
    },
  });

  if (edits.length === 0) return code;
  edits.sort((a, b) => b[0] - a[0]);
  let patched = code;
  for (const [start, end, replacement] of edits) {
    patched = `${patched.slice(0, start)}${replacement}${patched.slice(end)}`;
  }
  return patched;
};

/**
 * Ensures any `jest.spyOn(...)` created inside a test is automatically restored
 * after each test via `afterEach(() => { jest.restoreAllMocks(); })` so temporary
 * error spies can never leak into subsequent integration scenarios.
 * Note: `jest.restoreAllMocks()` only restores `jest.spyOn` targets and leaves
 * standalone `jest.fn()` mocks (such as `prismaMock`) intact.
 */
export const ensureJestMockHygiene = (code) => {
  if (
    !code ||
    typeof code !== "string" ||
    code.includes("__covaiMockHygiene") ||
    (!/\bspyOn\s*\(/.test(code) &&
      !/\bprismaModels\b/.test(code) &&
      !/\bmockCovaiPrismaProxy\b/.test(code))
  ) {
    return code;
  }
  let ast;
  try {
    ast = parse(code, {
      sourceType: "unambiguous",
      plugins: ["jsx", "typescript", "topLevelAwait"],
    });
  } catch (_) {
    return code;
  }

  const hasPrismaModelsVar = /\b(?:const|let|var)\s+prismaModels\b/.test(code);
  const prismaModelsResetClause = hasPrismaModelsVar
    ? ` if (prismaModels && typeof prismaModels === "object") { for (const m of Object.values(prismaModels)) { if (!m || typeof m !== "object") continue; if (m.findUnique?.mockReset) m.findUnique.mockReset().mockResolvedValue(null); if (m.findFirst?.mockReset) m.findFirst.mockReset().mockResolvedValue(null); if (m.findMany?.mockReset) m.findMany.mockReset().mockResolvedValue([]); if (m.create?.mockReset) m.create.mockReset().mockImplementation(async (a) => ({ id: "id-1", ...(a?.data || {}) })); if (m.createMany?.mockReset) m.createMany.mockReset().mockResolvedValue({ count: 1 }); if (m.update?.mockReset) m.update.mockReset().mockImplementation(async (a) => ({ id: "id-1", ...(a?.data || {}) })); if (m.updateMany?.mockReset) m.updateMany.mockReset().mockResolvedValue({ count: 1 }); if (m.upsert?.mockReset) m.upsert.mockReset().mockImplementation(async (a) => ({ id: "id-1", ...(a?.create || a?.update || {}) })); if (m.delete?.mockReset) m.delete.mockReset().mockResolvedValue({ id: "id-1" }); if (m.deleteMany?.mockReset) m.deleteMany.mockReset().mockResolvedValue({ count: 1 }); if (m.count?.mockReset) m.count.mockReset().mockResolvedValue(0); if (m.aggregate?.mockReset) m.aggregate.mockReset().mockResolvedValue({ _sum: {}, _avg: {}, _min: {}, _max: {}, _count: 0 }); if (m.groupBy?.mockReset) m.groupBy.mockReset().mockResolvedValue([]); } }`
    : "";

  let workingCode = code;
  const vitestImportRe = /import\s*\{([^}]+)\}\s*from\s*(['"])vitest\2\s*;?/;
  const vitestMatch = workingCode.match(vitestImportRe);
  if (vitestMatch) {
    const specs = vitestMatch[1]
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const names = new Set(specs.map((s) => s.split(/\s+as\s+/)[0].trim()));
    if (!names.has("afterEach")) specs.push("afterEach");
    if (!names.has("vi")) specs.push("vi");
    workingCode = workingCode.replace(
      vitestImportRe,
      `import { ${specs.join(", ")} } from ${vitestMatch[2]}vitest${vitestMatch[2]};`,
    );
    try {
      ast = parse(workingCode, {
        sourceType: "unambiguous",
        plugins: ["jsx", "typescript", "topLevelAwait"],
      });
    } catch (_) {
      return code;
    }
  }

  const hygieneHook = `\n  /* __covaiMockHygiene */ afterEach(() => { (typeof vi !== "undefined" ? vi : jest).restoreAllMocks(); if (typeof globalThis.__covaiResetPrismaMocks === "function") globalThis.__covaiResetPrismaMocks();${prismaModelsResetClause} });`;

  for (const stmt of ast.program?.body || []) {
    const call =
      stmt.type === "ExpressionStatement" ? stmt.expression : null;
    if (
      call?.type === "CallExpression" &&
      call.callee?.type === "Identifier" &&
      call.callee.name === "describe"
    ) {
      const fnArg = call.arguments?.at(-1);
      if (
        fnArg?.body?.type === "BlockStatement" &&
        typeof fnArg.body.start === "number"
      ) {
        const insertAt = fnArg.body.start + 1;
        return `${workingCode.slice(0, insertAt)}${hygieneHook}${workingCode.slice(insertAt)}`;
      }
    }
  }
  return workingCode;
};
