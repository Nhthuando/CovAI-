import { completeGeneratedTestMocks } from "./generatedTestMockCompletion.service.js";
import { buildJwtMockCode } from "./authDependencyMockCode.js";
import { jestMongooseMockCode } from "./jestMongooseMock.js";
import { proposeEmptyArrayFallbackTest } from "./logicalFallbackTest.service.js";
import { proposeCommonJsTestDraft } from "./commonJsTestDraft.service.js";
import { proposeShopprControllerDraft } from "./shopprControllerDraft.service.js";
import {
  definesMongooseModel,
  preserveMongooseSchemaInDraft,
} from "./mongooseModelDraft.service.js";
import { analyzeMongooseSchemas } from "./mongooseSchemaAnalyzer.service.js";
import { hoistGeneratedVitestMocks } from "./vitestMockHoisting.service.js";
import fs from "fs";
import { createHash } from "node:crypto";
import { withAgentContext } from "../agents/registry.js";
import path from "path";
import { generateText as generateFeatureText } from "./gemini.service.js";
import { withGeminiFeature } from "./geminiRouting.service.js";
import { getOpenAiPoolKeys, isOpenAiPrimaryActive } from "./openaiPool.service.js";
const generateText = (...args) =>
  measureUnitTestPhase("ai", () =>
    withGeminiFeature("unit-test", () => generateFeatureText(...args)),
  );
import { jsonrepair } from "jsonrepair";
import { parseJavaScriptCode } from "./babelParser.service.js";
import { extractUnitTestBlocks } from "../utils/testBlockExtractor.js";
import {
  classifyUnitTestCase,
  getRequiredUnitCasesForFile,
  isTrivialCallbackFunctionName,
} from "../../../shared/unitTestCaseCoverage.js";
import {
  assembleUnitTestContext,
  buildIsolationMockContracts,
} from "./unitTestContextEngineering.service.js";
import {
  assembleUnitTestCandidate,
  isolateAppendedEsmMocksInProposal,
  removeGeneratedNoCheckDirective,
  testContentHash,
} from "./unitTestChangeSet.service.js";
import { sourceInputContracts } from "./unitTestInputContracts.service.js";
import { assertUnitTestTarget } from "./unitTestFilePolicy.service.js";
import { measureUnitTestPhase } from "./unitTestWork.service.js";
import { normalizeTestFrameworkCode } from "./testFrameworkNormalization.service.js";
import {
  describeNativeCommonJsDependencies,
  validateAndNormalizeMocks,
  validateMockContracts,
} from "./mockValidation.service.js";
import { renderNativeCommonJsMockHarness } from "./nativeCommonJsMockHarness.service.js";
import { analyzeDataAccessContracts } from "./dataAccessContractAnalyzer.service.js";
import {
  inspectUnitTestQuality,
  proposeVerifiedFrameworkRepair,
} from "./unitTestQualityGate.service.js";
import { existingTestContractsPreserved } from "./unitTestVerification.service.js";
import {
  computeRelativeImportPath,
  formatLineRanges,
  generateFallbackUnitTests,
  findExistingTestFile,
  findSourceOnDisk,
  sanitizeSourceFilePath,
} from "./unitTestSuggestion.service.js";
import {
  cleanAndDeduplicateTestContent,
  STATEMENT_SEPARATION_EXCLUSIONS,
  safeDecoupleInlineStatements,
  healBrokenCommentSplits,
  balanceTestFileBracesAndParens,
  healObjectIdAssertions,
  rebaseGeneratedTestModulePaths,
  getGeneratedJestMockError,
  isProjectEsm,
  ensureNodeDomFallback,
} from "./testSanitizer.service.js";
import { createRequire } from "node:module";
const nodeRequire = createRequire(import.meta.url);
import { convertJestMocksAndStaticImportsToEsm } from "./esmTestRepair.service.js";
import { deduplicateAstDeclarations } from "./testHelperRegistry.service.js";
import { repairLocalSpecifiers } from "../utils/localSpecifierRepair.js";
import {
  compactMockTemplate,
  describeLocalDependencies,
} from "../utils/localDependencyExcerpts.js";
import {
  validateAndHealVitestTestCollection,
  healVitestCode,
  validateVitestAstStructure,
} from "./vitestCollectionValidator.service.js";

const UNIT_TEST_AI_REQUEST_TIMEOUT_MS = Number.parseInt(
  process.env.UNIT_TEST_AI_REQUEST_TIMEOUT_MS || "15000",
  10,
);
const UNIT_TEST_AI_TOTAL_TIMEOUT_MS = Number.parseInt(
  process.env.UNIT_TEST_AI_TOTAL_TIMEOUT_MS || "45000",
  10,
);
const UNIT_TEST_FAST_AI_REQUEST_TIMEOUT_MS = Number.parseInt(
  process.env.UNIT_TEST_FAST_AI_REQUEST_TIMEOUT_MS || "15000",
  10,
);
const UNIT_TEST_FAST_AI_TOTAL_TIMEOUT_MS = Number.parseInt(
  process.env.UNIT_TEST_FAST_AI_TOTAL_TIMEOUT_MS || "45000",
  10,
);
const UNIT_TEST_FULL_AI_REQUEST_TIMEOUT_MS = Number.parseInt(
  process.env.UNIT_TEST_FULL_AI_REQUEST_TIMEOUT_MS ||
    process.env.UNIT_TEST_AI_REQUEST_TIMEOUT_MS ||
    "60000",
  10,
);
const UNIT_TEST_FULL_AI_TOTAL_TIMEOUT_MS = Number.parseInt(
  process.env.UNIT_TEST_FULL_AI_TOTAL_TIMEOUT_MS ||
    process.env.UNIT_TEST_AI_TOTAL_TIMEOUT_MS ||
    "300000",
  10,
);

const positiveTimeout = (value, fallback) =>
  Number.isFinite(value) && value > 0 ? value : fallback;

/**
 * STAGE 3: AI TEST GENERATION VIA LLM
 *
 * Implements:
 * 3.1. Standard Prompt Structure for LLM (6 Rigid Sections)
 * 3.2. Response Parsing & Sanity Check (AST Syntax Validation, Anti-skip, Placeholder filtering)
 * 3.3. Resilient Generation Orchestration (Gemini LLM with Isolation Fallback)
 */

export const countSafeDelimiters = (code) => {
  let openBraces = 0,
    closeBraces = 0;
  let openParens = 0,
    closeParens = 0;
  let inStr = null;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < code.length; i++) {
    const char = code[i];
    const prev = i > 0 ? code[i - 1] : "";

    if (inLineComment) {
      if (char === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (char === "/" && prev === "*") inBlockComment = false;
      continue;
    }
    if (inStr) {
      if (char === inStr && prev !== "\\") inStr = null;
      continue;
    }
    if (char === "/" && code[i + 1] === "/") {
      inLineComment = true;
      i++;
      continue;
    }
    if (char === "/" && code[i + 1] === "*") {
      inBlockComment = true;
      i++;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      inStr = char;
      continue;
    }

    if (char === "{") openBraces++;
    else if (char === "}") closeBraces++;
    else if (char === "(") openParens++;
    else if (char === ")") closeParens++;
  }

  return { openBraces, closeBraces, openParens, closeParens };
};

export const escapePromptCode = (code, maxLen = 15000) => {
  if (!code) return "";
  const sliced =
    typeof code === "string" ? code.slice(0, maxLen) : String(code);
  return sliced.replace(/```/g, "\\`\\`\\`");
};

/**
 * 3.1 STANDARD PROMPT STRUCTURE FOR LLM (6 RIGID SECTIONS)
 *
 * @param {object} params
 * @param {string} params.framework - "jest" or "vitest"
 * @param {string} params.cleanSource - Normalized source file path
 * @param {object} params.testFileInfo - Info on target test file
 * @param {string} params.cleanImportPath - Relative module import path
 * @param {object} params.coverageDetails - Line and branch diagnostics
 * @param {string} params.sourceCode - Raw source code
 * @param {object} params.unitTestContext - Output from assembleUnitTestContext
 * @returns {string} Fully engineered 6-part prompt
 */
export const buildStandardUnitTestPrompt = ({
  framework = "jest",
  cleanSource,
  testFileInfo,
  cleanImportPath,
  coverageDetails,
  sourceCode,
  unitTestContext,
  inputContractSummary = null,
  isEsm = false,
  rootDir = null,
}) => {
  const isVitest = framework === "vitest";
  const isTest = Boolean(testFileInfo.found);
  const nativeDependencies = isVitest
    ? describeNativeCommonJsDependencies(sourceCode, cleanSource)
    : [];
  const exampleDependency = nativeDependencies[0]?.specifier;
  const draftPath = testFileInfo.relativePath || testFileInfo.suggestedFilePath;
  const examplePath =
    exampleDependency?.startsWith(".") && draftPath
      ? path.posix.relative(
          path.posix.dirname(draftPath),
          path.posix.join(path.posix.dirname(cleanSource), exampleDependency),
        )
      : exampleDependency;
  const nativeHarnessExample =
    examplePath &&
    cleanImportPath &&
    draftPath &&
    (/\.cjs$/.test(cleanSource) ||
      /\bmodule\.exports\b|\bexports\./.test(sourceCode))
      ? renderNativeCommonJsMockHarness(JSON.stringify(cleanImportPath), [
          {
            module: JSON.stringify(
              exampleDependency.startsWith(".") && !examplePath.startsWith(".")
                ? "./" + examplePath
                : examplePath,
            ),
            binding: "dependencyDouble",
          },
        ])
      : "";
  const sourceLoaderContract = nativeDependencies.length
    ? `
SOURCE LOADER EVIDENCE (native CommonJS require): ${JSON.stringify(nativeDependencies)}
For dependencies in this list, vi.mock and vi.doMock cannot replace what the source reads. Follow this rule even when a database or SDK example below demonstrates vi.mock for an ESM dependency. Resolve relative dependency paths from the source file and rebase them to the test file. For a destructured require, provide exactly the named properties it reads. For a whole-module require, use the native module.exports shape (object or callable as the source uses it), without inventing a default wrapper. Create test-owned doubles, install a scoped CommonJS require.cache replacement before loading the subject with createRequire(import.meta.url), and restore the previous cache entries in finally. Assertions must reference the same mock functions supplied to the source.
${
  nativeHarnessExample
    ? `Use this loading scaffold for the dependencies the scenario needs. Define each mock binding before installing it and retain its exact references in assertions:
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
${nativeHarnessExample}
`
    : ""
}
`
    : "";
  const runnerContract = isVitest
    ? "Use ESM imports from 'vitest' and vi.fn/vi.spyOn/vi.mock. Never require('vitest') or use jest.*. Keep runner imports as ESM even when the source module uses CommonJS."
    : "For ESM tests import { jest } from '@jest/globals' before using jest.*. For CommonJS tests use the injected jest global without redeclaring it.";
  const pathContract =
    "Trace each input through normalization, validation/regex guards and early returns BEFORE choosing a later branch's expected result. An input rejected by an earlier guard cannot test a downstream result-type/error branch. Use an input accepted by all preceding guards, or isolate the real dependency with a supported mock. Never mock the function under test. Derive exact error messages from the reached return statement, not from the test title. Do not invent a passing test or weaken an assertion just to claim coverage of an unreachable branch.";

  const runtimeSymbols = (
    unitTestContext?.astMetadata?.exportedSymbols || []
  ).filter((s) => s && s.exportKind !== "type" && s.name !== "default");
  const rawNames = (
    unitTestContext?.astMetadata?.exportedSymbolNames || []
  ).filter((n) => n && n !== "default");
  const exportedSymbols =
    runtimeSymbols.length > 0
      ? Array.from(
          new Set(
            runtimeSymbols
              .map((s) =>
                s.name === "default" ? s.localName || "defaultExport" : s.name,
              )
              .filter(Boolean),
          ),
        )
      : rawNames;
  const isZeroExportScript = Boolean(
    sourceCode &&
      sourceCode.trim() &&
      exportedSymbols.length === 0 &&
      !/\b(?:export\s+(?:default\b|const\b|let\b|var\b|function\b|async\b|class\b|\{|\*)|module\.exports\b|exports\.[A-Za-z_$])/.test(
        sourceCode,
      ),
  );
  const exportedSymbolsStr =
    exportedSymbols.length > 0
      ? exportedSymbols.join(", ")
      : isZeroExportScript
        ? `NONE — '${cleanSource}' is a side-effect / event-driven script with ZERO exports (no export or module.exports). require('${cleanImportPath}') / import('${cleanImportPath}') returns {}! NEVER destructure or call internal functions directly from require()/import(); instead, set up global/DOM/event/API mocks first, load '${cleanImportPath}' via require('${cleanImportPath}') or await import('${cleanImportPath}') (using jest.resetModules() across scenarios when needed), and exercise all internal functions indirectly through their registered DOM/window/message/timer callbacks!`
        : "All exported module members";
  const defaultRuntimeSym = runtimeSymbols.find((s) => s.isDefault);
  const namedRuntimeSyms = runtimeSymbols.filter((s) => !s.isDefault);
  const singletonInstanceMatch = String(sourceCode || "").match(
    /\b(?:export\s+default|module\.exports\s*=)\s*new\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/,
  );
  const isDefaultObjectLiteral = Boolean(
    /\b(?:export\s+default|module\.exports\s*=)\s*\{/.test(sourceCode || "") ||
    defaultRuntimeSym?.type === "object",
  );
  const isDefaultSingletonOrObject = Boolean(
    singletonInstanceMatch || isDefaultObjectLiteral,
  );
  const toCamelInstanceAlias = (raw = "") => {
    const clean = String(raw || "").trim();
    if (!clean || clean === "defaultExport" || clean === "default") {
      return "targetInstance";
    }
    return clean.charAt(0).toLowerCase() + clean.slice(1);
  };
  const safeDefaultAlias = isDefaultSingletonOrObject
    ? toCamelInstanceAlias(
        singletonInstanceMatch?.[1] ||
          defaultRuntimeSym?.localName ||
          defaultRuntimeSym?.name ||
          "targetInstance",
      )
    : defaultRuntimeSym?.name && defaultRuntimeSym.name !== "defaultExport"
      ? defaultRuntimeSym.name
      : "targetModule";
  const defaultExportShapeContract = singletonInstanceMatch
    ? `\n- CRITICAL DEFAULT EXPORT CONTRACT (SINGLETON INSTANCE — NOT A CONSTRUCTOR): \`${cleanSource}\` executes \`export default new ${singletonInstanceMatch[1]}()\` and exports an ALREADY-INSTANTIATED singleton object, NOT the \`${singletonInstanceMatch[1]}\` class! NEVER write \`new ${singletonInstanceMatch[1]}(...)\` or \`new ${safeDefaultAlias}(...)\` (which throws \`TypeError: ... is not a constructor\`). Call methods directly on \`${safeDefaultAlias}\` (e.g. \`await ${safeDefaultAlias}.methodName(...)\`) and reset any instance properties like \`${safeDefaultAlias}.stripeClient = null\` in \`beforeEach\` if needed.`
    : isDefaultObjectLiteral
      ? `\n- CRITICAL DEFAULT EXPORT CONTRACT (PLAIN OBJECT): \`${cleanSource}\` exports a plain object of methods (\`export default { ... }\`), NOT a class constructor! NEVER use \`new\`; invoke methods directly on \`${safeDefaultAlias}.methodName(...)\`.`
      : "";
  const isCjsSource =
    !/^\s*(?:import|export)\s+/m.test(sourceCode || "") &&
    /(?:module\.exports|exports\.)/.test(sourceCode || "");
  const isEsmJest = Boolean(
    !isVitest &&
    !isCjsSource &&
    (isEsm || /^\s*(?:import|export)\s+/m.test(sourceCode || "")),
  );
  let importExample = isZeroExportScript
    ? isVitest || isEsmJest
      ? `await import('${cleanImportPath}');`
      : `require('${cleanImportPath}');`
    : `import { ... } from '${cleanImportPath}';`;
  if (!isZeroExportScript && isCjsSource && !isVitest) {
    if (defaultRuntimeSym && namedRuntimeSyms.length === 0) {
      importExample = `const ${safeDefaultAlias} = require('${cleanImportPath}');`;
    } else if (namedRuntimeSyms.length > 0) {
      importExample = `const { ${namedRuntimeSyms
        .slice(0, 4)
        .map((s) => s.name)
        .join(", ")} } = require('${cleanImportPath}');`;
    } else {
      importExample = `const targetModule = require('${cleanImportPath}');`;
    }
  } else if (!isZeroExportScript && isEsmJest) {
    if (defaultRuntimeSym && namedRuntimeSyms.length > 0) {
      importExample = `const { default: ${safeDefaultAlias}, ${namedRuntimeSyms
        .slice(0, 4)
        .map((s) => s.name)
        .join(", ")} } = await import('${cleanImportPath}');`;
    } else if (defaultRuntimeSym) {
      importExample = `const { default: ${safeDefaultAlias} } = await import('${cleanImportPath}');`;
    } else if (namedRuntimeSyms.length > 0) {
      importExample = `const { ${namedRuntimeSyms
        .slice(0, 4)
        .map((s) => s.name)
        .join(", ")} } = await import('${cleanImportPath}');`;
    } else {
      importExample = `const { default: targetModule } = await import('${cleanImportPath}');`;
    }
  } else if (!isZeroExportScript) {
    if (defaultRuntimeSym && namedRuntimeSyms.length > 0) {
      importExample = `import ${safeDefaultAlias}, { ${namedRuntimeSyms
        .slice(0, 4)
        .map((s) => s.name)
        .join(", ")} } from '${cleanImportPath}';`;
    } else if (defaultRuntimeSym) {
      importExample = `import ${safeDefaultAlias} from '${cleanImportPath}';`;
    } else if (namedRuntimeSyms.length > 0) {
      importExample = `import { ${namedRuntimeSyms
        .slice(0, 4)
        .map((s) => s.name)
        .join(", ")} } from '${cleanImportPath}';`;
    }
  }
  const localDependencies =
    rootDir && cleanSource && draftPath
      ? describeLocalDependencies(rootDir, cleanSource, draftPath, sourceCode || "")
      : [];
  // Without the real code of the dependencies the full template stays the only description of them.
  const promptTemplate = (template) =>
    rootDir ? compactMockTemplate(template) : template.trim();
  // The full table repeats every condition of section 3 and adds generic rows ("pass an array with two items") that
  // contradict the real parameters of most functions. It stays only where no decision points were found.
  const casePlan = (markdown) =>
    rootDir && unitTestContext?.coverageGaps?.guidanceSummary
      ? "     (use the decision points of section 3; exercise both outcomes of each)"
      : markdown;
  const unexportedWarning =
    unitTestContext?.indirectTesting?.indirectGuidancePrompt || "";
  const mockInstructionsStr =
    unitTestContext?.mockContracts?.mockInstructions || "";
  const hasPrisma = Boolean(
    unitTestContext?.mockContracts?.detectedDependencies?.includes(
      "prisma-db",
    ) ||
    /prisma|@prisma\/client/i.test(sourceCode || "") ||
    /prisma|@prisma\/client/i.test(testFileInfo?.content || ""),
  );

  let prismaMockDirective = "";
  if (hasPrisma) {
    const preambleCode = unitTestContext?.mockContracts?.mockPreambleCode || "";
    const fallbackMock = isVitest
      ? `// 2. Universal Prisma Proxy Mock (Universal In-Memory Prisma Client Mock for Vitest, Prisma v7 Compatible)\nconst { mockPrismaClientInstance } = vi.hoisted(() => {\n  const defaultData = { id: 1, name: 'Sample', status: 'ACTIVE', email: 'sample@example.com', createdAt: new Date(), updatedAt: new Date() };\n  const _createModelMock = () => {\n    const baseModel = {\n      findUnique: vi.fn().mockResolvedValue(defaultData),\n      findFirst: vi.fn().mockResolvedValue(defaultData),\n      findMany: vi.fn().mockResolvedValue([defaultData]),\n      create: vi.fn().mockImplementation((args) => Promise.resolve({ id: 1, ...(args?.data || {}) })),\n      createMany: vi.fn().mockResolvedValue({ count: 1 }),\n      update: vi.fn().mockImplementation((args) => Promise.resolve({ id: 1, ...(args?.data || {}) })),\n      updateMany: vi.fn().mockResolvedValue({ count: 1 }),\n      upsert: vi.fn().mockImplementation((args) => Promise.resolve({ id: 1, ...(args?.create || args?.update || {}) })),\n      delete: vi.fn().mockResolvedValue({ id: 1 }),\n      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),\n      count: vi.fn().mockResolvedValue(1),\n      aggregate: vi.fn().mockResolvedValue({ _count: 1, _sum: {}, _avg: {}, _min: {}, _max: {} }),\n      groupBy: vi.fn().mockResolvedValue([])\n    };\n    return new Proxy(baseModel, {\n      get(target, prop) {\n        if (prop === 'then' || prop === 'catch' || typeof prop === 'symbol') return undefined;\n        if (prop in target) return target[prop];\n        if (typeof prop === 'string') {\n          if (prop.includes('OrThrow') || prop.startsWith('findUnique') || prop.startsWith('findFirst')) target[prop] = vi.fn().mockResolvedValue(defaultData);\n          else if (prop.startsWith('find') || prop.includes('Many') || prop.includes('Return')) target[prop] = vi.fn().mockResolvedValue([defaultData]);\n          else if (prop.startsWith('count')) target[prop] = vi.fn().mockResolvedValue(1);\n          else if (prop.startsWith('create') || prop.startsWith('update') || prop.startsWith('upsert') || prop.startsWith('delete')) target[prop] = vi.fn().mockImplementation((args) => Promise.resolve({ id: 1, ...(args?.data || args?.create || args?.update || {}) }));\n          else target[prop] = vi.fn().mockResolvedValue(defaultData);\n          return target[prop];\n        }\n        return undefined;\n      }\n    });\n  };\n  const _createPrismaProxyMock = () => {\n    const models = new Map();\n    let clientProxy;\n    clientProxy = new Proxy({\n      $connect: vi.fn().mockResolvedValue(undefined),\n      $disconnect: vi.fn().mockResolvedValue(undefined),\n      $transaction: vi.fn(async (args) => Array.isArray(args) ? Promise.all(args) : (typeof args === 'function' ? args(clientProxy) : Promise.resolve())),\n      $queryRaw: vi.fn().mockResolvedValue([]),\n      $queryRawUnsafe: vi.fn().mockResolvedValue([]),\n      $executeRaw: vi.fn().mockResolvedValue(1),\n      $executeRawUnsafe: vi.fn().mockResolvedValue(1),\n      $extends: vi.fn().mockReturnThis()\n    }, {\n      get(target, prop) {\n        if (prop === 'then' || prop === 'catch' || typeof prop === 'symbol') return undefined;\n        if (prop in target) return target[prop];\n        if (!models.has(prop)) models.set(prop, _createModelMock());\n        return models.get(prop);\n      }\n    });\n    return clientProxy;\n  };\n  const _createClientMock = _createPrismaProxyMock;\n  const clientProxy = _createPrismaProxyMock();\n  if (typeof globalThis !== 'undefined') {\n    globalThis.__mockPrisma = clientProxy;\n  }\n  return { mockPrismaClientInstance: clientProxy };\n});\nvi.mock('@prisma/client', () => ({\n  PrismaClient: vi.fn(() => mockPrismaClientInstance),\n  default: { PrismaClient: vi.fn(() => mockPrismaClientInstance) }\n}));`
      : `// 2. Universal Prisma Proxy Mock (Universal In-Memory Prisma Client Mock for Jest, Prisma v7 Compatible)\njest.mock('@prisma/client', () => {\n  const defaultData = { id: 1, name: 'Sample', status: 'ACTIVE', email: 'sample@example.com', createdAt: new Date(), updatedAt: new Date() };\n  const _createModelMock = () => {\n    const baseModel = {\n      findUnique: jest.fn().mockResolvedValue(defaultData),\n      findFirst: jest.fn().mockResolvedValue(defaultData),\n      findMany: jest.fn().mockResolvedValue([defaultData]),\n      create: jest.fn().mockImplementation((args) => Promise.resolve({ id: 1, ...(args?.data || {}) })),\n      createMany: jest.fn().mockResolvedValue({ count: 1 }),\n      update: jest.fn().mockImplementation((args) => Promise.resolve({ id: 1, ...(args?.data || {}) })),\n      updateMany: jest.fn().mockResolvedValue({ count: 1 }),\n      upsert: jest.fn().mockImplementation((args) => Promise.resolve({ id: 1, ...(args?.create || args?.update || {}) })),\n      delete: jest.fn().mockResolvedValue({ id: 1 }),\n      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),\n      count: jest.fn().mockResolvedValue(1),\n      aggregate: jest.fn().mockResolvedValue({ _count: 1, _sum: {}, _avg: {}, _min: {}, _max: {} }),\n      groupBy: jest.fn().mockResolvedValue([])\n    };\n    return new Proxy(baseModel, {\n      get(target, prop) {\n        if (prop === 'then' || prop === 'catch' || typeof prop === 'symbol') return undefined;\n        if (prop in target) return target[prop];\n        if (typeof prop === 'string') {\n          if (prop.includes('OrThrow') || prop.startsWith('findUnique') || prop.startsWith('findFirst')) target[prop] = jest.fn().mockResolvedValue(defaultData);\n          else if (prop.startsWith('find') || prop.includes('Many') || prop.includes('Return')) target[prop] = jest.fn().mockResolvedValue([defaultData]);\n          else if (prop.startsWith('count')) target[prop] = jest.fn().mockResolvedValue(1);\n          else if (prop.startsWith('create') || prop.startsWith('update') || prop.startsWith('upsert') || prop.startsWith('delete')) target[prop] = jest.fn().mockImplementation((args) => Promise.resolve({ id: 1, ...(args?.data || args?.create || args?.update || {}) }));\n          else target[prop] = jest.fn().mockResolvedValue(defaultData);\n          return target[prop];\n        }\n        return undefined;\n      }\n    });\n  };\n  const _createPrismaProxyMock = () => {\n    const models = new Map();\n    let clientProxy;\n    clientProxy = new Proxy({\n      $connect: jest.fn().mockResolvedValue(undefined),\n      $disconnect: jest.fn().mockResolvedValue(undefined),\n      $transaction: jest.fn(async (args) => Array.isArray(args) ? Promise.all(args) : (typeof args === 'function' ? args(clientProxy) : Promise.resolve())),\n      $queryRaw: jest.fn().mockResolvedValue([]),\n      $queryRawUnsafe: jest.fn().mockResolvedValue([]),\n      $executeRaw: jest.fn().mockResolvedValue(1),\n      $executeRawUnsafe: jest.fn().mockResolvedValue(1),\n      $extends: jest.fn().mockReturnThis()\n    }, {\n      get(target, prop) {\n        if (prop === 'then' || prop === 'catch' || typeof prop === 'symbol') return undefined;\n        if (prop in target) return target[prop];\n        if (!models.has(prop)) models.set(prop, _createModelMock());\n        return models.get(prop);\n      }\n    });\n    return clientProxy;\n  };\n  const _createClientMock = _createPrismaProxyMock;\n  const sharedMock = (typeof globalThis !== 'undefined' && globalThis.__mockPrisma) || _createPrismaProxyMock();\n  if (typeof globalThis !== 'undefined') globalThis.__mockPrisma = sharedMock;\n  return { __esModule: true, PrismaClient: jest.fn(() => sharedMock), default: { PrismaClient: jest.fn(() => sharedMock) } };\n}, { virtual: true });\njest.mock('../config/prisma', () => {\n  const p = (typeof globalThis !== 'undefined' && globalThis.__mockPrisma) || new Proxy({}, { get: (t, prop) => (prop === 'then' || prop === 'catch' || typeof prop === 'symbol') ? undefined : (t[prop] || (t[prop] = jest.fn().mockResolvedValue({ id: 1, name: 'Sample' }))) });\n  return { __esModule: true, prisma: p, default: p };\n}, { virtual: true });`;

    const codeToEmbed = isEsmJest
      ? `// [CovAI Native ESM Prisma Proxy Mock] Register BEFORE dynamically importing SUT (preserve any existing mock* spies if extending an existing file):\nconst _mkPrismaModel = (overrides = {}) => new Proxy({ findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]), create: jest.fn(async (a) => ({ id: 1, ...(a?.data || {}) })), update: jest.fn(async (a) => ({ id: 1, ...(a?.data || {}) })), updateMany: jest.fn().mockResolvedValue({ count: 1 }), upsert: jest.fn(async (a) => ({ id: 1, ...(a?.create || a?.update || {}) })), delete: jest.fn().mockResolvedValue({ id: 1 }), deleteMany: jest.fn().mockResolvedValue({ count: 1 }), count: jest.fn().mockResolvedValue(0), aggregate: jest.fn().mockResolvedValue({}), groupBy: jest.fn().mockResolvedValue([]), ...overrides }, { get(t, p) { if (p === 'then' || p === 'catch' || typeof p === 'symbol') return undefined; if (!(p in t)) t[p] = jest.fn().mockResolvedValue(null); return t[p]; } });\nconst _prismaModels = new Map();\nconst mockSharedPrisma = new Proxy({ $connect: jest.fn().mockResolvedValue(undefined), $disconnect: jest.fn().mockResolvedValue(undefined), $transaction: jest.fn(async (arg) => typeof arg === 'function' ? arg(mockSharedPrisma) : Promise.all(arg || [])) }, { get(t, p) { if (p === 'then' || p === 'catch' || typeof p === 'symbol') return undefined; if (p in t) return t[p]; if (!_prismaModels.has(p)) _prismaModels.set(p, _mkPrismaModel()); return _prismaModels.get(p); } });\nawait jest.unstable_mockModule('@prisma/client', () => ({ __esModule: true, PrismaClient: jest.fn(() => mockSharedPrisma), default: { PrismaClient: jest.fn(() => mockSharedPrisma) } }));`
      : preambleCode && preambleCode.includes("PrismaClient")
        ? promptTemplate(preambleCode)
        : fallbackMock;

    prismaMockDirective =
      `\n   - CRITICAL DATABASE ISOLATION CONTRACT (PRISMA v7):\n` +
      `     * NEVER connect to a real database or allow unmocked 'new PrismaClient()' instantiation.\n` +
      `     * In Prisma v7 environments, unconfigured 'new PrismaClient()' will immediately throw PrismaClientInitializationError during module evaluation.\n` +
      `     * Top-level mock mandate: You MUST mock '@prisma/client' and local DB singletons (e.g. '../config/prisma', '../lib/prisma') at top-level before controller/service imports.\n` +
      `     * Use this self-contained in-memory proxy mock template at the very top of your test file:\n\`\`\`javascript\n${codeToEmbed}\n\`\`\``;
  }

  const hasMongoose = Boolean(
    unitTestContext?.mockContracts?.detectedDependencies?.includes(
      "mongoose-db",
    ) ||
    /mongoose/i.test(sourceCode || "") ||
    /mongoose/i.test(testFileInfo?.content || ""),
  );
  let mongooseMockDirective = "";
  if (definesMongooseModel(sourceCode)) {
    mongooseMockDirective = `For schema tests, use real Mongoose Schema and model behavior in memory. Mock only connection and persistence. Construct the document and check validateSync before assertions. A valid document has no validation error (validateSync() returns undefined in Mongoose 7/8). Use 24-character hex strings (e.g. '507f1f77bcf86cd799439011') or new mongoose.Types.ObjectId() for ObjectId fields. Test declared default values by omitting defaulted fields and asserting their resolved defaults. Check error.errors[field] when required or enum constraints are violated. Use the installed version's return contract. Check metadata with Model.schema.path, Model.modelName and Model.collection.name. Do not infer an undeclared default or collection name.
Schema evidence: ${JSON.stringify(analyzeMongooseSchemas(sourceCode))}`;
  } else if (hasMongoose) {
    const preambleCode = unitTestContext?.mockContracts?.mockPreambleCode || "";
    const fallbackMongooseMock = isVitest
      ? `// Universal Mongoose In-Memory Proxy Mock for Vitest\nconst { _createMongooseModelProxy } = vi.hoisted(() => {\n  const _sampleItem = { _id: '507f1f77bcf86cd799439011', id: '1', userId: '507f1f77bcf86cd799439011', name: 'Sample Item', category: { _id: '1', name: 'General' }, status: 'ACTIVE', email: 'sample@example.com' };\n  const _createQueryMock = (result = [_sampleItem]) => ({\n    exec: vi.fn(() => Promise.resolve(result)),\n    populate: vi.fn().mockReturnThis(),\n    sort: vi.fn().mockReturnThis(),\n    limit: vi.fn().mockReturnThis(),\n    skip: vi.fn().mockReturnThis(),\n    lean: vi.fn(() => Promise.resolve(result)),\n    select: vi.fn().mockReturnThis(),\n    where: vi.fn().mockReturnThis(),\n    distinct: vi.fn().mockReturnThis(),\n    then: (resolve, reject) => Promise.resolve(result).then(resolve, reject),\n    catch: (reject) => Promise.resolve(result).catch(reject),\n    finally: (cb) => Promise.resolve(result).finally(cb)\n  });\n  const _proxyMaker = () => {\n    const fn = vi.fn((doc = {}) => ({\n      _id: doc._id || '507f1f77bcf86cd799439011',\n      id: doc.id || '1',\n      userId: doc.userId || '507f1f77bcf86cd799439011',\n      ...doc,\n      save: vi.fn((cb) => { const saved = { _id: '507f1f77bcf86cd799439011', id: '1', ...doc }; if (typeof cb === 'function') cb(null, saved); return Promise.resolve(saved); }),\n      validate: vi.fn((cb) => { if (typeof cb === 'function') cb(null); return Promise.resolve(); }),\n      validateSync: vi.fn(() => null),\n      toObject: vi.fn(() => ({ _id: '507f1f77bcf86cd799439011', id: '1', ...doc })),\n      toJSON: vi.fn(() => ({ _id: '507f1f77bcf86cd799439011', id: '1', ...doc })),\n      isModified: vi.fn(() => false),\n      set: vi.fn().mockReturnThis(),\n      get: vi.fn((k) => doc[k]),\n      populate: vi.fn().mockReturnThis()\n    }));\n    Object.assign(fn, {\n      find: vi.fn(() => _createQueryMock([_sampleItem])),\n      findOne: vi.fn(() => _createQueryMock(_sampleItem)),\n      findById: vi.fn(() => _createQueryMock(_sampleItem)),\n      findOneAndUpdate: vi.fn(() => _createQueryMock(_sampleItem)),\n      findByIdAndUpdate: vi.fn(() => _createQueryMock(_sampleItem)),\n      findByIdAndDelete: vi.fn(() => _createQueryMock(_sampleItem)),\n      deleteOne: vi.fn(() => Promise.resolve({ deletedCount: 1 })),\n      deleteMany: vi.fn(() => Promise.resolve({ deletedCount: 1 })),\n      create: vi.fn((doc) => Promise.resolve({ _id: '507f1f77bcf86cd799439011', id: '1', ...(Array.isArray(doc) ? doc[0] : doc) })),\n      countDocuments: vi.fn(() => Promise.resolve(1)),\n      distinct: vi.fn(() => Promise.resolve(['sample'])),\n      aggregate: vi.fn(() => Promise.resolve([_sampleItem])),\n      insertMany: vi.fn((docs) => Promise.resolve(Array.isArray(docs) ? docs : [docs])),\n      bulkWrite: vi.fn(() => Promise.resolve({ ok: 1, insertedCount: 1, modifiedCount: 0 })),\n      watch: vi.fn(() => ({ on: vi.fn(), close: vi.fn() })),\n      validate: vi.fn(() => Promise.resolve()),\n      validateSync: vi.fn(() => null),\n      schema: { path: vi.fn(() => ({ validate: vi.fn(), required: vi.fn() })), paths: {}, obj: {}, methods: {}, statics: {} }\n    });\n    return fn;\n  };\n  return { _createMongooseModelProxy: _proxyMaker };\n});\nvi.mock('mongoose', () => {\n  class _MockObjectId {\n    constructor(id) { this.id = id || '507f1f77bcf86cd799439011'; this._bsontype = 'ObjectID'; }\n    toString() { return String(this.id); }\n    toHexString() { return String(this.id); }\n    valueOf() { return String(this.id); }\n    equals(other) { return String(this) === String(other); }\n    static isValid(id) { return typeof id === 'string' && /^[0-9a-fA-F]{24}$/.test(id); }\n  }\n  class _MockSchema {\n    constructor(obj = {}) { this.obj = obj; this.methods = {}; this.statics = {}; this.paths = {}; }\n    static Types = { ObjectId: _MockObjectId };\n    index() { return this; }\n    pre() { return this; }\n    post() { return this; }\n    plugin() { return this; }\n    set() { return this; }\n    path() { return { validate: vi.fn(), required: vi.fn() }; }\n  }\n  const m = {\n    model: vi.fn(() => _createMongooseModelProxy()),\n    models: new Proxy({}, { get: () => _createMongooseModelProxy() }),\n    Schema: _MockSchema,\n    Types: { ObjectId: _MockObjectId },\n    connect: vi.fn(() => Promise.resolve()),\n    disconnect: vi.fn(() => Promise.resolve()),\n    set: vi.fn(),\n    connection: { on: vi.fn(), once: vi.fn(), readyState: 1, db: { admin: () => ({ ping: vi.fn(() => Promise.resolve()) }) } }\n  };\n  return { default: m, ...m };\n});`
      : jestMongooseMockCode;

    const codeToEmbed =
      preambleCode && preambleCode.includes("mongoose")
        ? promptTemplate(preambleCode)
        : fallbackMongooseMock;
    mongooseMockDirective =
      `\n   - CRITICAL DATABASE ISOLATION CONTRACT (MONGOOSE):\n` +
      `     * NEVER connect to real MongoDB ('mongoose.connect'). All Mongoose models MUST be mocked with thenable in-memory proxies.\n` +
      `     * Queries (find, findOne, findById, populate) MUST be thenable and resolve realistic entity mock objects without hanging.\n` +
      `     * OBJECTID ASSERTION CONTRACT: In Mongoose, ObjectId fields (e.g. 'userId', '_id') are ObjectId objects containing an internal Buffer. NEVER assert strict equality directly against a string literal (e.g. 'expect(doc.userId).toBe("<hex>")'), which produces 'AssertionError: expected { Object (buffer) } to be "<hex>"'. ALWAYS convert ObjectId fields to strings before assertion: 'expect(doc.userId?.toString()).toBe("<hex>")' or 'expect(String(doc.userId)).toBe("<hex>")'.\n` +
      `     * NO CALLBACK (DONE) EXECUTION TIMEOUTS: Mongoose v7/v8 removed callback parameters from validate() and save(). NEVER write '(done)' callback signatures or call 'doc.validate(done)' / 'doc.save(done)', which will hang indefinitely and exceed the 10000ms Vitest timeout. Always write 'async () => { ... }' with await. Ensure mocked model validate() and save() methods resolve synchronously or within <100ms in RAM.\n` +
      `     * Mock 'mongoose' at the very top of your test file:\n\`\`\`javascript\n${codeToEmbed}\n\`\`\``;
  }

  const hasJwt = Boolean(
    unitTestContext?.mockContracts?.detectedDependencies?.includes(
      "jwt-auth",
    ) ||
    /jwt|jsonwebtoken/i.test(sourceCode || "") ||
    /verifyToken/i.test(sourceCode || "") ||
    /jwt|jsonwebtoken/i.test(testFileInfo?.content || ""),
  );
  let jwtMockDirective = "";
  if (hasJwt) {
    const fallbackJwtMock = buildJwtMockCode(framework, "mock_token_xyz");

    jwtMockDirective =
      `\n   - CRITICAL AUTH ISOLATION CONTRACT (JSONWEBTOKEN):\n` +
      `     * NEVER call real jsonwebtoken signing or verification without mock. Mock 'jsonwebtoken' at the top level.\n` +
      `     * For middleware like 'verifyToken', always supply 'req.cookies = { jwt: "mock_token" }' for authorized cases, and delete/omit cookies.jwt for missing token (401) branches.\n` +
      `     * Use this mock at the top of your test file:\n\`\`\`javascript\n${fallbackJwtMock}\n\`\`\``;
  }
  const hasBrowserOrExtensionGlobals = Boolean(
    /\b(?:chrome\s*\.\s*(?:runtime|tabs|storage|action|alarms|scripting|windows)|document\s*\.\s*(?:addEventListener|getElementById|querySelector|querySelectorAll|createElement|body)|window\s*\.\s*(?:addEventListener|location|scrollY)|MutationObserver)\b/.test(
      sourceCode || "",
    ),
  );
  const browserExtensionMockDirective = hasBrowserOrExtensionGlobals
    ? `\n   - CRITICAL BROWSER & CHROME EXTENSION ENVIRONMENT CONTRACT:\n` +
      `     * This source file executes in a browser / Chrome Extension environment and accesses globals such as 'chrome', 'document', 'window', 'navigator', 'localStorage', 'history', 'MutationObserver', or 'fetch'.\n` +
      `     * Before importing or requiring the source module, stub 'globalThis.chrome', 'globalThis.window', 'globalThis.document', 'globalThis.navigator', 'globalThis.localStorage', 'globalThis.history', 'globalThis.MutationObserver', and 'globalThis.fetch' in memory with jest.fn()/vi.fn() spies.\n` +
      `     * Capture callbacks passed to 'chrome.runtime.onMessage.addListener', 'chrome.tabs.onUpdated.addListener', 'chrome.tabs.onActivated.addListener', 'chrome.alarms.onAlarm.addListener', 'document.addEventListener', and 'window.addEventListener', and invoke those captured listener callbacks directly in your tests with realistic event/message payloads so every internal handler function is executed.\n` +
      `     * If the file has top-level DOM initialization (e.g. checking document.readyState === 'loading' vs 'complete', wrapping history.pushState/replaceState, or scheduling setTimeout/setInterval timers), use '${isVitest ? "vi.resetModules()" : "jest.resetModules()"}' across tests to test BOTH readyState branches, invoke patched history.pushState/replaceState, dispatch 'popstate'/'visibilitychange'/'beforeunload'/'pagehide' listeners, and advance timers with '${isVitest ? "vi.useFakeTimers()/vi.advanceTimersByTime()" : "jest.useFakeTimers()/jest.advanceTimersByTime()"}' so 100% of internal script functions are executed.`
    : "";

  const decisionTableMarkdown =
    unitTestContext?.decisionTable?.decisionTableMarkdown || "";
  const deltaDecisionTableMarkdown =
    unitTestContext?.decisionTable?.deltaDecisionTableMarkdown ||
    decisionTableMarkdown;
  const fullCasePlanMarkdown =
    decisionTableMarkdown || deltaDecisionTableMarkdown || "";
  const astFunctions =
    unitTestContext?.astMetadata?.exportedSymbols ||
    coverageDetails?.functionFlow ||
    [];
  const internalAstFunctions =
    unitTestContext?.astMetadata?.internalFunctions ||
    unitTestContext?.astMetadata?.details?.internalFunctions ||
    [];
  const coverageFunctions =
    coverageDetails?.functions || coverageDetails?.functionFlow || [];

  const businessFunctionTargets = [];
  const seenBusinessFnNames = new Set();
  const isNonCallableExportConstant = (symName) => {
    if (!symName || !sourceCode) return false;
    const esc = String(symName).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const nonFnDeclRe = new RegExp(
      `(?:export\\s+)?(?:const|let|var)\\s+${esc}\\s*=\\s*(?:\\[|\\{(?![^}]*=>)|['"\`\\d]|true\\b|false\\b|null\\b|new\\s+(?:Set|Map|WeakMap|WeakSet|RegExp|Date|Error)\\b)`,
    );
    return nonFnDeclRe.test(sourceCode);
  };

  const addBusinessFnTarget = (
    name,
    line = 1,
    kind = "exported",
    callers = [],
  ) => {
    const cleanName = String(name || "")
      .trim()
      .replace(/\(\)$/, "")
      .trim();
    if (
      !cleanName ||
      cleanName === "default" ||
      cleanName === "defaultExport" ||
      cleanName === "module.exports" ||
      cleanName === "exports" ||
      (cleanName === "constructor" && isDefaultSingletonOrObject) ||
      isTrivialCallbackFunctionName(cleanName) ||
      isNonCallableExportConstant(cleanName) ||
      seenBusinessFnNames.has(cleanName.toLowerCase())
    ) {
      return;
    }
    seenBusinessFnNames.add(cleanName.toLowerCase());
    businessFunctionTargets.push({
      name: cleanName,
      line: Number(line) || 1,
      kind,
      callers: Array.isArray(callers) ? callers.filter(Boolean) : [],
    });
  };

  for (const sym of runtimeSymbols) {
    if (Array.isArray(sym.methods) && sym.methods.length > 0) {
      for (const methodItem of sym.methods) {
        const mName =
          typeof methodItem === "string"
            ? methodItem
            : methodItem?.name || methodItem?.methodName;
        const mLine =
          typeof methodItem === "object"
            ? methodItem?.line || methodItem?.startLine || sym.line || 1
            : sym.line || sym.startLine || 1;
        addBusinessFnTarget(mName, mLine, "exported");
      }
      continue;
    }
    const symType = String(sym.type || "").toLowerCase();
    if (
      ["constant", "object", "array", "literal", "class", "instance"].includes(
        symType,
      )
    ) {
      continue;
    }
    if (sym.isDefault && (!sym.localName || sym.name === "defaultExport")) {
      continue;
    }
    const resolvedName =
      sym.name === "default" ? sym.localName || "" : sym.name;
    addBusinessFnTarget(
      resolvedName,
      sym.line || sym.startLine || 1,
      "exported",
    );
  }
  for (const fn of coverageFunctions) {
    const fnName = fn?.realName || fn?.functionName || fn?.name;
    const isExp = exportedSymbols.some(
      (s) => String(s).toLowerCase() === String(fnName || "").toLowerCase(),
    );
    addBusinessFnTarget(
      fnName,
      fn?.line || fn?.startLine || 1,
      isExp ? "exported" : "internal",
    );
  }
  for (const intFn of internalAstFunctions) {
    const fnName = typeof intFn === "string" ? intFn : intFn?.name;
    addBusinessFnTarget(
      fnName,
      intFn?.line || intFn?.startLine || 1,
      "internal",
      intFn?.callers || intFn?.exportedCallers || [],
    );
  }
  if (sourceCode) {
    const declMatches = [
      ...sourceCode.matchAll(
        /(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g,
      ),
      ...sourceCode.matchAll(
        /(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>/g,
      ),
    ];
    for (const m of declMatches) {
      if (m[1]) {
        const isExp = exportedSymbols.some(
          (s) => String(s).toLowerCase() === m[1].toLowerCase(),
        );
        addBusinessFnTarget(m[1], 1, isExp ? "exported" : "internal");
      }
    }
  }

  const requiredUnitCases = getRequiredUnitCasesForFile(
    {
      funcsTotal:
        coverageDetails?.summary?.funcsTotal ??
        Math.max(1, businessFunctionTargets.length || astFunctions.length),
      branchesTotal:
        coverageDetails?.summary?.branchesTotal ??
        (unitTestContext?.astMetadata?.decisionPoints || []).length,
      linesTotal:
        coverageDetails?.summary?.linesTotal ??
        String(sourceCode || "").split("\n").length,
    },
    astFunctions,
  );
  const requiredCaseSummary =
    businessFunctionTargets.length > 0
      ? businessFunctionTargets
          .map((fn, idx) =>
            fn.kind === "exported"
              ? `   ${idx + 1}. Function \`${fn.name}\` (line ${fn.line}, exported) -> Write dedicated \`it("[${fn.name}] should ...", ...)\` test(s) covering its normal execution, branch conditions, and edge/error guards.`
              : `   ${idx + 1}. Function \`${fn.name}\` (line ${fn.line}, internal/script function${fn.callers.length ? `, called by ${fn.callers.join(", ")}` : ""}) -> Exercise via its exported caller(s) or registered event/message listener callbacks and prefix test title with \`"[${fn.name}] ..."\`.`,
          )
          .join("\n")
      : requiredUnitCases
          .map(
            (c, idx) =>
              `   ${idx + 1}. "[${c.label}] <concise scenario title>" (caseKey: ${c.key}) — ${c.description}`,
          )
          .join("\n");
  const guidanceSummary = unitTestContext?.coverageGaps?.guidanceSummary;
  const decisionGuidanceStr =
    (rootDir
      ? guidanceSummary?.replaceAll(
          " -> Unexecuted condition block. (Craft test inputs to toggle this branch!)",
          "",
        )
      : guidanceSummary) || "No complex branching detected";
  const cyclomaticComplexity =
    unitTestContext?.decisionTable?.summary?.cyclomaticComplexity ||
    unitTestContext?.astMetadata?.cyclomaticComplexity ||
    1 + (unitTestContext?.astMetadata?.decisionPoints || []).length;

  const uncoveredLinesStr = formatLineRanges(
    coverageDetails?.uncoveredLines || [],
  );
  const failedLinesStr =
    (coverageDetails?.failedLines || [])
      .map(
        (l) =>
          `Line ${l}: ${coverageDetails?.lines?.[l]?.error || "failed assertion"}`,
      )
      .join("\n") || "None";

  const branches =
    coverageDetails?.branches || coverageDetails?.branchFlow || [];
  const uncoveredBranches = branches.filter(
    (b) => b.status !== "fully_covered" || b.totalHits === 0,
  );
  const branchDetailsStr =
    uncoveredBranches.length > 0
      ? uncoveredBranches
          .slice(0, 35)
          .map((b) => {
            const missingPaths = (b.paths || [])
              .filter((p) => !p.covered)
              .map((p) => `${p.type} branch`)
              .join(" & ");
            return `- Line ${b.line} (${b.type}): condition "${b.condition || "branch"}" -> MISSING: ${missingPaths || b.status}`;
          })
          .join("\n")
      : "All branches currently covered";

  const functions =
    coverageDetails?.functions || coverageDetails?.functionFlow || [];
  const uncoveredFunctions = functions.filter(
    (f) => !f.covered || f.hits === 0,
  );
  const functionDetailsStr =
    uncoveredFunctions.length > 0
      ? uncoveredFunctions
          .slice(0, 30)
          .map(
            (f) =>
              `- Function "${f.realName || f.name}" (line ${f.line}) - 0 test invocations`,
          )
          .join("\n")
      : "All functions currently invoked";

  const prompt = isTest
    ? `You are an expert ${framework.toUpperCase()} unit testing engineer.
We need to improve and add new unit test cases to the EXISTING test file: ${testFileInfo.relativePath}
which tests the source file: ${cleanSource}

### 1. ROLE DEFINITION & PROJECT CONTEXT
- Testing Framework: ${framework.toUpperCase()} (${isVitest ? "Vitest ESM syntax: import { describe, test, it, expect, vi } from 'vitest';" : "Jest syntax: globals describe, test, it, expect, jest are available globally. In CommonJS NEVER import or declare 'jest' (e.g. NEVER write const { jest } = require('@jest/globals') or const jest = ...), as 'jest' is already a global parameter."})
- Target Test File: ${testFileInfo.relativePath} (Status: EXISTING FILE - MUST PRESERVE AND AUGMENT)
- Runner API contract: ${runnerContract}
- Branch reachability contract: ${pathContract}
- Target Source File: ${cleanSource}

### 2. TARGET FILE & IMPORT CONTRACT
- Source Module Import Path: "${cleanImportPath}" (e.g. ${importExample})
- EXPORTED PUBLIC SYMBOLS (ONLY import and call these directly): ${exportedSymbolsStr}${defaultExportShapeContract}
${unexportedWarning}
- MODEL SCHEMA INVARIANT: When testing Sequelize/Mongoose model definitions (e.g. defineVersionModel(sequelize)), ALWAYS import the exported function from "${cleanImportPath}". In expect(mockSequelize.define).toHaveBeenCalledWith(...) assertions, guarantee that every property object is properly closed with braces and comma (e.g. id: { type: ..., primaryKey: true },) before the next property or before the options object ({ tableName: ... }).
- CUCUMBER / GHERKIN AST FIXTURE INVARIANT: When testing Cucumber/Gherkin functions or AST code-generation (e.g. ParsedFeature, ParsedScenario, ParsedStep), NEVER pass incomplete mock step or scenario objects. Every step object MUST contain { lineNumber, stepText: string, keyword: 'Given'|'When'|'Then' }. Every scenario object MUST contain { lineNumber, title: string, steps: ParsedStep[] }.

### 3. CURRENT COVERAGE DIAGNOSTICS & GAPS
- Target: 100% Statements, Branches, Functions and Lines where reachable. Prioritize uncovered branch outcomes and meaningful behavior assertions. Static expectations are estimates until a real runner verifies them. Never change existing skips, source code, expected behavior or coverage exclusions to reach the target. ZERO .ENV DEPENDENCY: Never assume, expect, or read from real .env files or external configuration. All required environment variables and secrets MUST be fully mocked in RAM using runner-native stubs (${isVitest ? "vi.stubEnv for Vitest" : "process.env overrides in beforeEach/afterEach for Jest"}) with realistic mock values.
- Current Coverage: Lines ${coverageDetails?.summary?.linesPct ?? 0}%, Branches ${coverageDetails?.summary?.branchesPct ?? 0}%, Functions ${coverageDetails?.summary?.funcsPct ?? 0}%, Statements ${coverageDetails?.summary?.stmtsPct ?? 0}%
- Control Flow Graph Complexity: Cyclomatic Complexity (CC) = ${cyclomaticComplexity} (Basis Paths = ${cyclomaticComplexity})
- Uncovered Lines in Source: ${uncoveredLinesStr}
- Uncovered Functions (0 invocations):
${functionDetailsStr}
- Uncovered Branches & Conditions:
${branchDetailsStr}
- CRITICAL DECISION POINTS & BRANCH TARGETS TO EXERCISE:
${decisionGuidanceStr}
- Failed Assertions in Previous Test Run:
${failedLinesStr}

### 4. SOURCE CODE & EXISTING TESTS
${
  sourceCode
    ? `SOURCE CODE UNDER TEST:
\`\`\`javascript
${escapePromptCode(sourceCode, rootDir ? 45000 : 15000)}
\`\`\`
`
    : ""
}

EXISTING TEST CODE IN ${testFileInfo.relativePath}:
\`\`\`javascript
${escapePromptCode(testFileInfo.content || "", 15000)}
\`\`\`

### 5. STRICT GENERATION RULES & METHODOLOGY (TARGETING >=90% TO 100% COVERAGE)
1. NEVER USE test.skip / it.skip / describe.skip / xit / xtest:
   - Every single test MUST be active and runnable using \`test(...)\` or \`it(...)\`.
   - Tests marked with \`.skip\` produce 0% coverage increase and are strictly forbidden.
2. ONLY IMPORT EXPORTED SYMBOLS & TEST INTERNAL LOGIC INDIRECTLY:
${unexportedWarning}
3. REUSE EXISTING TEST MOCKS AND CONVENTIONS:
   - Carefully inspect the EXISTING TEST CODE in ${testFileInfo.relativePath}.
   - Re-use the exact same mocks, fixtures, and beforeEach configurations already established.
4. MANDATORY COMPLETE BUSINESS FUNCTION & BRANCH COVERAGE SUITE (${businessFunctionTargets.length || requiredUnitCases.length} TARGET FUNCTION(S) | CC = ${cyclomaticComplexity}):
   - Always preserve existing user tests without deleting or modifying them; generated tests will be merged cleanly alongside any existing test blocks.
   - Unit testing verifies business logic functions and their internal branches (NOT just 4 generic HTTP/integration cases!). You MUST generate dedicated \`it(...)\` / \`test(...)\` block(s) covering EVERY business logic function listed below, plus all conditional branches (\`if/else\`, \`switch\`, ternary, logical \`||\`/\`&&\`/\`??\`, \`try/catch\`) so the file reaches 100% Statements, Branches, Functions, and Lines coverage:
${requiredCaseSummary}
${businessFunctionTargets.length > 1 ? `   - MINIMUM TEST BLOCK COUNT & FUNCTION COVERAGE MANDATE: There are ${businessFunctionTargets.length} distinct business logic functions above. Write dedicated test(...)/it(...) block(s) covering EVERY business logic function listed above (and all its conditional branches/error paths) rather than collapsing unrelated functions into 4 generic Category A/B/C/D tests. If 1 scenario exercises an exported function that delegates to internal helper(s), keep the primary bracket tag in the title and list ALL covered functions via \`// @covers fn1, fn2\` inside or immediately above that test block.` : ""}
   - MANDATORY FUNCTION TAG & @covers CONTRACT: Start each generated \`it(...)\` / \`test(...)\` title with the primary target function in brackets (e.g. \`"[functionName] should ..."\`) AND add a \`// @covers fn1, fn2\` comment listing every unit function covered by that scenario. NEVER generate standalone test blocks tagged with \`[defaultExport]\` or non-callable constant/array/object exports (e.g. \`[SANDBOX_PLANS]\`, \`[AVAILABLE_AI_MODELS]\`) — every bracketed tag MUST match a real callable function/method from the target list above!
   - 100% PASSING ASSERTION GUARANTEE (ZERO FAILING AI TESTS):
     * NEVER write speculative \`expect(() => fn(...)).toThrow()\` or \`expect(fn(...)).rejects.toThrow()\` unless the function body literally contains an unguarded \`throw\` statement reachable in that exact test state! If a function catches errors internally (e.g. \`try/catch\` logging or returning \`null\`/\`undefined\`/\`false\` or \`res.status(500)\`), assert the returned fallback or \`res.status\` instead of \`.toThrow()\`!
     * MODULE SINGLETON STATE AWARENESS: If a module caches singleton state (such as \`let io = null\` in \`socket.js\` set by \`initSocket()\`), calling \`getSocketInstance()\` AFTER \`initSocket()\` has already run in an earlier test will return the initialized instance and WILL NOT throw! Test uninitialized state before initializing singletons, or reset modules, or assert the actual returned value.
     * DETERMINISTIC ASSERTIONS: Trace exact return expressions and mock return values from the source code before writing \`.toBe(...)\` or \`.toEqual(...)\`. When code uses dynamic timestamps (\`Date.now()\`, \`new Date()\`), assert deterministic fields or use \`expect.any(Number)\` / \`.toMatchObject(...)\` so tests never fail on runtime drift.
   - Branch/Logic Reference Matrix:
${fullCasePlanMarkdown}
   - You MUST apply all 5 Test Design Techniques across your scenarios to drive Statements, Branches, Functions, and Lines coverage toward 100% (each scenario for a function MUST test a DISTINCT input class, boundary, branch combination, or failure mode — NEVER generate duplicate scenarios with the same intent):
   - Category A / Technique 1 — Happy Path (Core Logic Path Traversal):
     * MANDATORY POPULATED MULTI-ELEMENT FIXTURES: If a function accepts an array, collection, or list parameter (e.g. 'history', 'items', 'messages', 'data', 'turns'), you MUST pass a fully populated, valid multi-element fixture (minimum 2 to 3 distinct items) with all required fields populated.
     * NEVER pass empty arrays '[]' or empty objects '{}' in Category A! Empty collections trip early-return guards and fail to execute core business logic.
     * MULTI-ITEM TRANSFORMATIONS: To test loops, transformations, filtering, sorting, or merging, pass diverse collections (e.g. multiple items with different roles/types/statuses, consecutive matching items, and leading/trailing items) so all core logic loops and branches (e.g., L14-L55) are completely traversed and executed.
   - Technique 2 — Equivalence Partitioning (Valid & Invalid Input Classes):
     * Partition inputs into distinct representative equivalence classes (e.g. valid plan/mode/role/format vs unsupported/unrecognized enum/schema/type returning 400 or validation fallback) and write separate, clearly titled scenarios for distinct partitions when the function validates or classifies inputs.
   - Category B / Technique 3 — Boundary Values (Guard & Limit Verification):
     * Test genuine boundary limits (0, -1, empty array '[]', empty string '""', empty object '{}', max bounds).
     * Recognize that empty collections '[]' test guard clauses only; verify that the function handles them gracefully (e.g. returns empty array without throwing).
     * DO NOT use empty collections for Category A or for testing downstream branches.
   - Category C / Technique 4 — Decision Table & Branch Toggling (Guard Clause Precedence Invariant):
     * For internal conditional branches and multi-condition combinations located AFTER early-return guards, you MUST provide valid outer inputs (e.g. populated multi-element collections) that satisfy all preceding guards, and ONLY vary the specific target property or element field to exercise the True and False paths.
     * NEVER pass top-level null, undefined, or empty arrays to test downstream internal branches, because doing so immediately trips early return guards and leaves internal branches unreached.
   - Category D / Technique 5 — Error Guessing & Exception Handling:
     * Test dependency rejections, thrown errors, fault states, and schema violations while respecting the non-null body guarantee (e.g. distinguish 400 validation failure from 500 downstream service failure with clear titles).
     * For pure collection normalizers without throw statements, test tolerance for malformed elements within a populated collection.
   - REQUIRED CATEGORY & TECHNIQUE COVERAGE MANDATE:
     * Generate dedicated, standalone \`it(...)\` or \`test(...)\` blocks applying every applicable technique above (Happy Path, Equivalence Partitioning, Boundary Values, Decision Table / Branch Toggling, Error Guessing) so all functions and branches are covered. Every scenario targeting the same \`[functionName]\` MUST have a unique, specific descriptive title — NEVER repeat two tests for the same scenario intent!
   - STRUCTURED COEXISTENCE WITH EXISTING TESTS:
     * Carefully inspect EXISTING TEST CODE in ${testFileInfo.relativePath} so your generated tests reuse working mocks/imports cleanly and use distinct, descriptive scenario titles (never clobbering existing test names).
     * Wrap your generated test blocks cleanly (e.g. in \`describe('AI Suggested Unit Tests', () => { ... })\`) when adding to an existing file so existing user test blocks remain 100% intact. Do not generate fake or placeholder assertions like expect(true).toBe(true).
5. REAL ASSERTIONS, NO TRIVIAL PLACEHOLDERS:
   - DO NOT write placeholder assertions like expect(true).toBe(true) or expect(1).toBe(1).
   - Never generate fake or tautological assertions for unreachable or environment-dependent code.
   - Every assertion must verify real outputs, state changes, or mock call arguments.
6. CRITICAL: NEVER RETURN PLACEHOLDER COMMENTS LIKE '// No additional snippets needed' OR 'N/A':
   - "suggestedTestCode" MUST contain executable test(...) or it(...) blocks importing and testing ${cleanSource}.
   - If no existing test file exists, "suggestedTestCode" MUST contain the complete test file code.
7. ISOLATION MOCK CONTRACTS (PURE RAM EXECUTION):
   - ${isEsmJest ? "In Native ESM Jest (`--experimental-vm-modules`), mock application/external dependencies ONLY with `await jest.unstable_mockModule('module', () => ({ ... }))` BEFORE dynamically loading the target with `const { ... } = await import('${cleanImportPath}')`. NEVER use `jest.mock(...)` or `{ virtual: true }`." : "Mock application dependencies only. For Jest auto-mocks use jest.mock('module'); virtual mocks require jest.mock('module', () => ({ /* exports */ }), { virtual: true })."}
   - ZERO EXTERNAL .ENV REQUIREMENT: Every unit test must be 100% self-contained and run in memory without requiring real .env files on disk. If the tested module references process.env, stub the variables directly in test setup (${isVitest ? "vi.stubEnv('VAR', 'mock_value')" : "process.env.VAR = 'mock_value'"}) with safe, valid mock fixtures.
${mockInstructionsStr}${prismaMockDirective}${mongooseMockDirective}${jwtMockDirective}${browserExtensionMockDirective}
   - ONLY call functions listed under EXPORTED PUBLIC SYMBOLS (${exportedSymbolsStr}).
8. STRICT BRACKET BALANCE & SYNTACTIC INTEGRITY:
   - Every describe(...), test(...), it(...), and object literal MUST have fully-closed, matching parentheses ')' and braces '}'.
   - When declaring mock data objects, use standard 'const mockItem = { ... };' or 'var mockItem = globalThis["mockItem"] = globalThis["mockItem"] || { ... };'.
   - NEVER leave open parentheses or unclosed string literals at statement boundaries.
9. EXPRESS CONTROLLER & MIDDLEWARE FIXTURES CONTRACT:
   - When generating tests for Express controllers or route handlers (or mutating req.body, req.file, req.params, req.query, req.headers):
   - ALWAYS declare 'let req, res, next;' in the enclosing 'describe(...)' block AND initialize them inside 'beforeEach'!
   - Example:
     let req, res, next;
     beforeEach(() => {
       req = { body: {}, params: {}, query: {}, headers: {}, file: null, files: [], user: { id: 1, role: 'admin' } };
       res = { status: ${isVitest ? "vi.fn().mockReturnThis()" : "jest.fn().mockReturnThis()"}, json: ${isVitest ? "vi.fn().mockReturnThis()" : "jest.fn().mockReturnThis()"}, send: ${isVitest ? "vi.fn().mockReturnThis()" : "jest.fn().mockReturnThis()"}, sendStatus: ${isVitest ? "vi.fn().mockReturnThis()" : "jest.fn().mockReturnThis()"}, cookie: ${isVitest ? "vi.fn().mockReturnThis()" : "jest.fn().mockReturnThis()"}, clearCookie: ${isVitest ? "vi.fn().mockReturnThis()" : "jest.fn().mockReturnThis()"}, redirect: ${isVitest ? "vi.fn().mockReturnThis()" : "jest.fn().mockReturnThis()"}, setHeader: ${isVitest ? "vi.fn().mockReturnThis()" : "jest.fn().mockReturnThis()"}, write: ${isVitest ? "vi.fn().mockReturnThis()" : "jest.fn().mockReturnThis()"}, end: ${isVitest ? "vi.fn().mockReturnThis()" : "jest.fn().mockReturnThis()"} };
       next = ${isVitest ? "vi.fn()" : "jest.fn()"};
     });
   - NEVER access properties like 'req.file = ...' or 'req.body = ...' without ensuring 'req' is an object.
   - NON-NULL BODY GUARANTEE: In Express controller tests, 'req.body' MUST NEVER BE NULL OR UNDEFINED, even in Category D (Error Handling) test cases!
     Controllers routinely destructure 'const { a, b, items } = req.body;'. Passing 'req.body = null' causes fatal 'TypeError: Cannot destructure property ... of req.body as it is null'.
     To test missing/invalid input in Category D, pass an empty object 'req.body = {}' or empty fields, NEVER null.
   - STRUCTURED PAYLOADS: If the controller accesses or destructures 'req.body.items', 'req.body.data', etc., initialize them with valid collection types (e.g. 'items: []' or 'items: [{ id: 1, name: "Sample" }]') rather than primitive strings or missing keys.
10. RUNNER COMPATIBILITY (JEST & VITEST):
   - ${isEsmJest ? "In Native ESM Jest (`--experimental-vm-modules`), use `jest.fn()`, `await jest.unstable_mockModule(...)`, `const { ... } = await import(...)`." : "In Jest environments, use 'jest.fn()', 'jest.mock()', 'jest.spyOn()'."}
   - NEVER access 'vi.fn()' in Jest suites unless 'vi' is explicitly imported or aliased to 'jest'.
11. HERMETIC TEST TEARDOWN:
   - You MUST include afterEach(() => { vi.restoreAllMocks(); }); (Vitest) or afterEach(() => { jest.restoreAllMocks(); }); (Jest) in every test suite to prevent mock/spy leakage. NEVER use vi.mock() or jest.mock() on local constant files, schemas, data fixtures, or pure plugin wrappers like 'fastify-plugin' (if 'fastify-plugin' is ever mocked, it MUST return { default: (fn) => fn } so wrapped plugins remain callable functions); note that process.env.NODE_ENV defaults to 'test' during test execution.
12. MONGOOSE OBJECTID & ASYNC TIMEOUT PREVENTION CONTRACT:
   - When asserting on MongoDB/Mongoose ObjectId properties (e.g. 'userId', '_id', 'ownerId'): NEVER use direct strict equality against a string literal (e.g. expect(item.userId).toBe('507f1f77bcf86cd799439011') or expect(result.userId).toEqual('507f1f77bcf86cd799439011')). ObjectId instances contain Buffer internals, causing 'AssertionError: expected { Object (buffer) } to be "<hex>"'. ALWAYS call .toString(), e.g. expect(item.userId?.toString()).toBe('507f1f77bcf86cd799439011') or expect(String(item.userId)).toBe('507f1f77bcf86cd799439011').
   - NEVER use '(done)' callback parameters in test functions. Mongoose v7+ removed callbacks from validate() and save(); passing callbacks will cause tests to hang until the runner aborts with a 10000ms timeout. Always write async test functions (async () => { ... }) and ensure model validations, mocks, and error handlers resolve or reject promptly without hanging.

### 6. OUTPUT FORMAT
Format your output strictly in JSON (ensure valid JSON syntax: values MUST be strings enclosed in double quotes "...", never backtick characters):
{
  "explanation": "Summary of the added test cases and which branches are covered",
  "suggestedTestCode": "// only executable test code blocks with real assertions",
  "fullUpdatedContent": "// complete test file content to be written"
}
`
    : `You are an expert ${framework.toUpperCase()} unit testing engineer.
We need to generate a comprehensive unit test suite to achieve >=90% to 100% coverage across all 4 metrics (Statements, Branches, Functions, Lines) and fix failed assertions for this source file.

### 1. ROLE DEFINITION & PROJECT CONTEXT
- Testing Framework: ${framework.toUpperCase()} (${isVitest ? "Vitest ESM syntax: import { describe, test, it, expect, vi } from 'vitest';" : isEsmJest ? "Native Jest ESM (`--experimental-vm-modules`): ALWAYS import `{ jest, describe, it, test, expect, beforeEach, afterEach } from '@jest/globals'`. NEVER use `jest.mock(...)` or `require(...)`; ALWAYS use `await jest.unstable_mockModule(...)` BEFORE `const { ... } = await import(...)`, and include explicit `.js` extensions on all relative module paths." : "Jest CommonJS syntax: describe, test, it, expect, jest are globally available. In CommonJS NEVER import or declare 'jest' (e.g. NEVER write const { jest } = require('@jest/globals') or const jest = ...), as 'jest' is already a global parameter."})
- Target Source File: ${cleanSource}
- Target Test File: ${testFileInfo.relativePath} (Status: NEW TEST FILE TO CREATE)
- Runner API contract: ${runnerContract}
- Branch reachability contract: ${pathContract}

### 2. TARGET FILE & IMPORT CONTRACT
- Source Module Import Path: "${cleanImportPath}" (MUST import using: ${importExample}; DO NOT guess other folders or use reserved keyword \`default\` as a named import!)
- EXPORTED PUBLIC SYMBOLS (ONLY import and call these directly): ${exportedSymbolsStr}${defaultExportShapeContract}
${unexportedWarning}

### 3. CURRENT COVERAGE DIAGNOSTICS & GAPS
- Current Coverage: Lines ${coverageDetails?.summary?.linesPct ?? 0}%, Branches ${coverageDetails?.summary?.branchesPct ?? 0}%, Functions ${coverageDetails?.summary?.funcsPct ?? 0}%, Statements ${coverageDetails?.summary?.stmtsPct ?? 0}%
- Control Flow Graph Complexity: Cyclomatic Complexity (CC) = ${cyclomaticComplexity} (Basis Paths = ${cyclomaticComplexity})
- Uncovered Lines in Source: ${uncoveredLinesStr}
- Uncovered Functions (0 invocations):
${functionDetailsStr}
- Uncovered Branches & Conditions:
${branchDetailsStr}
- CRITICAL DECISION POINTS & BRANCH TARGETS TO EXERCISE:
${decisionGuidanceStr}
- Failed Assertions in Previous Test Run:
${failedLinesStr}

### 4. SOURCE CODE
\`\`\`javascript
${escapePromptCode(sourceCode, rootDir ? 45000 : 15000)}
\`\`\`

### 5. STRICT GENERATION RULES & METHODOLOGY (TARGETING >=90% TO 100% COVERAGE)
1. NEVER USE test.skip / it.skip / describe.skip / xit / xtest:
   - Every single test MUST be active and runnable using \`test(...)\` or \`it(...)\`.
   - Tests marked with \`.skip\` produce 0% coverage increase and are strictly forbidden.
2. ONLY IMPORT EXPORTED SYMBOLS & TEST INTERNAL LOGIC INDIRECTLY:
${unexportedWarning}
3. REUSE EXISTING TEST MOCKS AND CONVENTIONS:
   - If test code exists, re-use existing mock patterns and assertions.
4. MANDATORY COMPLETE BUSINESS FUNCTION & BRANCH COVERAGE SUITE (${businessFunctionTargets.length || requiredUnitCases.length} TARGET FUNCTION(S) | CC = ${cyclomaticComplexity}):
   - Unit testing verifies business logic functions and their internal branches (NOT just 4 generic HTTP/integration cases!). Generate dedicated \`it(...)\` / \`test(...)\` block(s) covering EVERY business logic function listed below, plus all conditional branches (\`if/else\`, \`switch\`, ternary, logical \`||\`/\`&&\`/\`??\`, \`try/catch\`) so the file achieves 100% Statements, Branches, Functions, and Lines coverage:
${requiredCaseSummary}
${businessFunctionTargets.length > 1 ? `   - MINIMUM TEST BLOCK COUNT & FUNCTION COVERAGE MANDATE: There are ${businessFunctionTargets.length} distinct business logic functions above. Write dedicated test(...)/it(...) block(s) covering EVERY business logic function listed above (and all its conditional branches/error paths) rather than collapsing unrelated functions into 4 generic Category A/B/C/D tests. If 1 scenario exercises an exported function that delegates to internal helper(s), keep the primary bracket tag in the title and list ALL covered functions via \`// @covers fn1, fn2\` inside or immediately above that test block.` : ""}
   - MANDATORY FUNCTION TAG & @covers CONTRACT: Start each generated \`it(...)\` / \`test(...)\` title with the primary target function in brackets (e.g. \`"[functionName] should ..."\`) AND add a \`// @covers fn1, fn2\` comment listing every unit function covered by that scenario. NEVER generate standalone test blocks tagged with \`[defaultExport]\` or non-callable constant/array/object exports (e.g. \`[SANDBOX_PLANS]\`, \`[AVAILABLE_AI_MODELS]\`) — every bracketed tag MUST match a real callable function/method from the target list above!
   - 100% PASSING ASSERTION GUARANTEE (ZERO FAILING AI TESTS):
     * NEVER write speculative \`expect(() => fn(...)).toThrow()\` or \`expect(fn(...)).rejects.toThrow()\` unless the function body literally contains an unguarded \`throw\` statement reachable in that exact test state! If a function catches errors internally (e.g. \`try/catch\` logging or returning \`null\`/\`undefined\`/\`false\` or \`res.status(500)\`), assert the returned fallback or \`res.status\` instead of \`.toThrow()\`!
     * MODULE SINGLETON STATE AWARENESS: If a module caches singleton state (such as \`let io = null\` in \`socket.js\` set by \`initSocket()\`), calling \`getSocketInstance()\` AFTER \`initSocket()\` has already run in an earlier test will return the initialized instance and WILL NOT throw! Test uninitialized state before initializing singletons, or reset modules, or assert the actual returned value.
     * DETERMINISTIC ASSERTIONS: Trace exact return expressions and mock return values from the source code before writing \`.toBe(...)\` or \`.toEqual(...)\`. When code uses dynamic timestamps (\`Date.now()\`, \`new Date()\`), assert deterministic fields or use \`expect.any(Number)\` / \`.toMatchObject(...)\` so tests never fail on runtime drift.
   - Branch/Logic Reference Decision Table:
${casePlan(fullCasePlanMarkdown || deltaDecisionTableMarkdown || decisionTableMarkdown)}
   - You MUST apply all 5 Test Design Techniques across your scenarios to drive Statements, Branches, Functions, and Lines coverage toward 100% (each scenario for a function MUST test a DISTINCT input class, boundary, branch combination, or failure mode — NEVER generate duplicate scenarios with the same intent):
   - Category A / Technique 1 — Happy Path (Core Logic Path Traversal):
     * MANDATORY POPULATED MULTI-ELEMENT FIXTURES: If a function accepts an array, collection, or list parameter (e.g. 'history', 'items', 'messages', 'data', 'turns'), you MUST pass a fully populated, valid multi-element fixture (minimum 2 to 3 distinct items) with all required fields populated.
     * NEVER pass empty arrays '[]' or empty objects '{}' in Category A! Empty collections trip early-return guards and fail to execute core business logic.
     * MULTI-ITEM TRANSFORMATIONS: To test loops, transformations, filtering, sorting, or merging, pass diverse collections (e.g. multiple items with different roles/types/statuses, consecutive matching items, and leading/trailing items) so all core logic loops and branches (e.g., L14-L55) are completely traversed and executed.
   - Technique 2 — Equivalence Partitioning (Valid & Invalid Input Classes):
     * Partition inputs into distinct representative equivalence classes (e.g. valid plan/mode/role/format vs unsupported/unrecognized enum/schema/type returning 400 or validation fallback) and write separate, clearly titled scenarios for distinct partitions when the function validates or classifies inputs.
   - Category B / Technique 3 — Boundary Values (Guard & Limit Verification):
     * Test genuine boundary limits (0, -1, empty array '[]', empty string '""', empty object '{}', max bounds).
     * Recognize that empty collections '[]' test guard clauses only; verify that the function handles them gracefully (e.g. returns empty array without throwing).
     * DO NOT use empty collections for Category A or for testing downstream branches.
   - Category C / Technique 4 — Decision Table & Branch Toggling (Guard Clause Precedence Invariant):
     * For internal conditional branches and multi-condition combinations located AFTER early-return guards, you MUST provide valid outer inputs (e.g. populated multi-element collections) that satisfy all preceding guards, and ONLY vary the specific target property or element field to exercise the True and False paths.
     * NEVER pass top-level null, undefined, or empty arrays to test downstream internal branches, because doing so immediately trips early return guards and leaves internal branches unreached.
   - Category D / Technique 5 — Error Guessing & Exception Handling:
     * Test dependency rejections, thrown errors, fault states, and schema violations while respecting the non-null body guarantee (e.g. distinguish 400 validation failure from 500 downstream service failure with clear titles).
     * For pure collection normalizers without throw statements, test tolerance for malformed elements within a populated collection.
   - REQUIRED FUNCTION & BRANCH COVERAGE MANDATE:
     * Generate dedicated \`it(...)\` / \`test(...)\` blocks covering every business logic function in the file (${businessFunctionTargets.length || 1} function(s)) and all its branches so 100% of Functions, Statements, Branches, and Lines are covered and 100% of generated tests pass, with unique descriptive titles per scenario.
   - Never generate fake or placeholder assertions like expect(true).toBe(true) for unreachable or environment-dependent code.
5. REAL ASSERTIONS, NO TRIVIAL PLACEHOLDERS:
   - DO NOT write placeholder assertions like expect(true).toBe(true) or expect(1).toBe(1).
   - Never generate fake or tautological assertions for unreachable or environment-dependent code.
   - Assert exact return values, transformed objects, or mock invocations.
6. CRITICAL: NEVER RETURN PLACEHOLDER COMMENTS LIKE '// No additional snippets needed' OR 'N/A':
   - "suggestedTestCode" MUST contain executable test(...) or it(...) blocks importing and testing ${cleanSource}.
   - "fullUpdatedContent" MUST contain the complete, standalone test file ready to execute.
7. ISOLATION MOCK CONTRACTS (PURE RAM EXECUTION):
   - ${isEsmJest ? "In Native ESM Jest (`--experimental-vm-modules`), mock application/external dependencies ONLY with `await jest.unstable_mockModule('module', () => ({ ... }))` BEFORE dynamically loading the target with `const { ... } = await import('${cleanImportPath}')`. NEVER use `jest.mock(...)` or `{ virtual: true }`." : "Mock application dependencies only. For Jest auto-mocks use jest.mock('module'); virtual mocks require jest.mock('module', () => ({ /* exports */ }), { virtual: true })."}
${mockInstructionsStr}${prismaMockDirective}${mongooseMockDirective}${jwtMockDirective}${browserExtensionMockDirective}
   - ONLY call functions listed under EXPORTED PUBLIC SYMBOLS (${exportedSymbolsStr}).
8. STRICT BRACKET BALANCE & SYNTACTIC INTEGRITY:
   - Every describe(...), test(...), it(...), and object literal MUST have fully-closed, matching parentheses ')' and braces '}'.
   - When declaring mock data objects, use standard 'const mockItem = { ... };' or 'var mockItem = globalThis["mockItem"] = globalThis["mockItem"] || { ... };'.
   - NEVER leave open parentheses or unclosed string literals at statement boundaries.
9. EXPRESS CONTROLLER & MIDDLEWARE FIXTURES CONTRACT:
   - When generating tests for Express controllers or route handlers (or mutating req.body, req.file, req.params, req.query, req.headers):
   - ALWAYS declare 'let req, res, next;' in the enclosing 'describe(...)' block AND initialize them inside 'beforeEach'!
   - Example:
     let req, res, next;
     beforeEach(() => {
       req = { body: {}, params: {}, query: {}, headers: {}, file: null, files: [], user: { id: 1, role: 'admin' } };
       res = { status: ${isVitest ? "vi.fn().mockReturnThis()" : "jest.fn().mockReturnThis()"}, json: ${isVitest ? "vi.fn().mockReturnThis()" : "jest.fn().mockReturnThis()"}, send: ${isVitest ? "vi.fn().mockReturnThis()" : "jest.fn().mockReturnThis()"}, sendStatus: ${isVitest ? "vi.fn().mockReturnThis()" : "jest.fn().mockReturnThis()"}, cookie: ${isVitest ? "vi.fn().mockReturnThis()" : "jest.fn().mockReturnThis()"}, clearCookie: ${isVitest ? "vi.fn().mockReturnThis()" : "jest.fn().mockReturnThis()"}, redirect: ${isVitest ? "vi.fn().mockReturnThis()" : "jest.fn().mockReturnThis()"}, setHeader: ${isVitest ? "vi.fn().mockReturnThis()" : "jest.fn().mockReturnThis()"}, write: ${isVitest ? "vi.fn().mockReturnThis()" : "jest.fn().mockReturnThis()"}, end: ${isVitest ? "vi.fn().mockReturnThis()" : "jest.fn().mockReturnThis()"} };
       next = ${isVitest ? "vi.fn()" : "jest.fn()"};
     });
   - NEVER access properties like 'req.file = ...' or 'req.body = ...' without ensuring 'req' is an object.
   - NON-NULL BODY GUARANTEE: In Express controller tests, 'req.body' MUST NEVER BE NULL OR UNDEFINED, even in Category D (Error Handling) test cases!
     Controllers routinely destructure 'const { a, b, items } = req.body;'. Passing 'req.body = null' causes fatal 'TypeError: Cannot destructure property ... of req.body as it is null'.
     To test missing/invalid input in Category D, pass an empty object 'req.body = {}' or empty fields, NEVER null.
   - STRUCTURED PAYLOADS: If the controller accesses or destructures 'req.body.items', 'req.body.data', etc., initialize them with valid collection types (e.g. 'items: []' or 'items: [{ id: 1, name: "Sample" }]') rather than primitive strings or missing keys.
10. RUNNER COMPATIBILITY (JEST & VITEST):
   - ${isEsmJest ? "In Native ESM Jest (`--experimental-vm-modules`), use `jest.fn()`, `await jest.unstable_mockModule(...)`, `const { ... } = await import(...)`." : "In Jest environments, use 'jest.fn()', 'jest.mock()', 'jest.spyOn()'."}
   - NEVER access 'vi.fn()' in Jest suites unless 'vi' is explicitly imported or aliased to 'jest'.
11. HERMETIC TEST TEARDOWN:
   - You MUST include afterEach(() => { vi.restoreAllMocks(); }); (Vitest) or afterEach(() => { jest.restoreAllMocks(); }); (Jest) in every test suite to prevent mock/spy leakage. NEVER use vi.mock() or jest.mock() on local constant files, schemas, data fixtures, or pure plugin wrappers like 'fastify-plugin' (if 'fastify-plugin' is ever mocked, it MUST return { default: (fn) => fn } so wrapped plugins remain callable functions); note that process.env.NODE_ENV defaults to 'test' during test execution.
12. MONGOOSE OBJECTID & ASYNC TIMEOUT PREVENTION CONTRACT:
   - When asserting on MongoDB/Mongoose ObjectId properties (e.g. 'userId', '_id', 'ownerId'): NEVER use direct strict equality against a string literal (e.g. expect(item.userId).toBe('507f1f77bcf86cd799439011') or expect(result.userId).toEqual('507f1f77bcf86cd799439011')). ObjectId instances contain Buffer internals, causing 'AssertionError: expected { Object (buffer) } to be "<hex>"'. ALWAYS call .toString(), e.g. expect(item.userId?.toString()).toBe('507f1f77bcf86cd799439011') or expect(String(item.userId)).toBe('507f1f77bcf86cd799439011').
   - NEVER use '(done)' callback parameters in test functions. Mongoose v7+ removed callbacks from validate() and save(); passing callbacks will cause tests to hang until the runner aborts with a 10000ms timeout. Always write async test functions (async () => { ... }) and ensure model validations, mocks, and error handlers resolve or reject promptly without hanging.

### 6. OUTPUT FORMAT
Format your output strictly in JSON:
{
  "explanation": "Summary of the added test cases and which branches are covered",
  "suggestedTestCode": "// the complete, runnable test file: imports, mocks and every new test with real assertions"
}
Return the code once. Do not add a second copy of it in another field.
`;
  return withAgentContext(
    `${prompt}
${sourceLoaderContract}
EXPECTED-VALUE REVIEW: Trace each concrete input through the COMPLETE function before writing an assertion, including cleanup loops after the behavior named by the test. Derive the final returned value, not an intermediate state. For sequences, check filtering, role conversion, merging, leading/trailing pruning and appending in their actual execution order. Keep the current message's caller role; never invent a model response. Compare all generated cases with one another and with existing tests; identical inputs must not have contradictory expected outputs. Preserve existing test contracts. If source behavior conflicts with a documented requirement, report the conflict instead of silently changing that requirement.
INPUT CONTRACTS: ${JSON.stringify(inputContractSummary || [...sourceInputContracts(sourceCode || "").functions.values()])}
${localDependencies.length ? `LOCAL DEPENDENCIES (excerpts of the modules the source loads; mock each with exactly its pathFromTestFile and the same export shape, also the project's own database client): ${JSON.stringify(localDependencies)}
` : ""}Use function-specific boundary fixtures. A string parameter still requires strings for unknown-key or boundary scenarios; do not pass objects, arrays or numbers and assume a graceful default. Respect nested interface field types and optional/nullable unions. Type assertions such as "as any" do not convert runtime values. Never sweep the same list of invalid inputs across unrelated exports. Test out-of-contract input only when the rejection behavior is established, with an explicit error assertion; do not invent validation or catch errors to claim coverage.
Resolve the exact target path before designing a fixture. For Express middleware, model request properties read by the actual handler, provide a chainable response and a next callback, and assert the handler's observable effects. Treat same-named functions in socket and HTTP modules as separate contracts.
For CommonJS scripts that execute at import time, install dependency doubles and intercept process.exit before loading the script. In Vitest, vi.mock does not intercept CommonJS require calls. Use createRequire and scoped require.cache replacements for those dependencies, and restore the previous cache entries and spies in finally. Assert calls against the same mock functions that the script receives.
NODE BUILT-INS: Never replace or spy on crypto.createHash, crypto.randomUUID, fs.readFileSync, path or process.cwd. Jest itself runs on the same objects and stops working. Use real crypto with test keys, or pass values in.
PRESERVATION: Keep correct existing tests, license headers, comments, type imports, helpers, hooks and deliberate skip states. Return additions rather than replacing the suite. Existing test defects require a baseline failure and a documented contract before a scoped repair; never weaken an assertion to match faulty source behavior. Do not introduce @ts-nocheck, @ts-ignore or blanket type-checking suppressions.
Write new test descriptions, comments, and explanations in English. Preserve existing identifiers and expected application strings exactly.`,
    "unit-test",
  );
};

/**
 * Iterative AST Syntax Self-Healing Engine (Rule 5 & Rule 9)
 * Repairs missing semicolons at line:col, missing commas in objects/arrays,
 * unclosed blocks/braces, unseparated statements, and runs deep sanitization.
 */
export const autoHealAstSyntax = (
  codeString,
  {
    framework = "jest",
    filePath = "",
    maxRetries = 6,
    sourceCode = "",
    isMongooseModel = false,
  } = {},
) => {
  if (!codeString || typeof codeString !== "string") {
    return { success: false, code: codeString, error: "Empty code" };
  }
  let currentCode = codeString;

  // A stray comma right after an opening bracket ("({,") is a frequent model slip. Fix it before the
  // broader rewrites below, which would otherwise damage the rest of a correct suite.
  if (!parseJavaScriptCode(currentCode).success) {
    const withoutStrayCommas = currentCode.replace(/([({])\s*,(?=\s*\n)/g, "$1");
    if (parseJavaScriptCode(withoutStrayCommas).success)
      currentCode = withoutStrayCommas;
  }

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    if (typeof balanceTestFileBracesAndParens === "function") {
      try {
        currentCode = balanceTestFileBracesAndParens(currentCode);
      } catch (_) {}
    }
    if (typeof cleanAndDeduplicateTestContent === "function") {
      try {
        currentCode = cleanAndDeduplicateTestContent(
          currentCode,
          "",
          filePath,
          { framework, sourceCode, isMongooseModel },
        );
      } catch (_) {}
      if (typeof deduplicateAstDeclarations === "function") {
        try {
          const dedupRes = deduplicateAstDeclarations(currentCode, {
            filePath,
          });
          if (dedupRes.changed && dedupRes.code) currentCode = dedupRes.code;
        } catch (_) {}
      }
    }

    const parsed = parseJavaScriptCode(currentCode);
    if (parsed.success) {
      if (framework === "jest") {
        const mockError = getGeneratedJestMockError(parsed.ast);
        if (mockError)
          return { success: false, code: currentCode, error: mockError };
      }
      return { success: true, code: currentCode, ast: parsed.ast };
    }

    const msg = parsed.error || "";

    // 1. Missing semicolon at line:col (e.g. Missing semicolon. (2:15))
    const semiMatch = msg.match(/Missing semicolon\. \((\d+):(\d+)\)/);
    if (semiMatch) {
      const lineNum = parseInt(semiMatch[1], 10);
      const colNum = parseInt(semiMatch[2], 10);
      const lines = currentCode.split("\n");
      if (lineNum <= lines.length) {
        const line = lines[lineNum - 1];
        const before = line.slice(0, colNum);
        const after = line.slice(colNum);
        lines[lineNum - 1] = `${before};\n${after.trimStart()}`;
        currentCode = lines.join("\n");
        continue;
      }
    }

    // 2. Unexpected token (e.g. Unexpected token, expected "," (76:154) or Unexpected token ';')
    const unexpectedMatch = msg.match(
      /Unexpected token(?:, expected [",']?(.*?)[",']?)? \((\d+):(\d+)\)/,
    );
    if (unexpectedMatch) {
      const expectedToken = unexpectedMatch[1] || "";
      const lineNum = parseInt(unexpectedMatch[2], 10);
      const colNum = parseInt(unexpectedMatch[3], 10);
      const lines = currentCode.split("\n");
      if (lineNum > 0 && lineNum <= lines.length) {
        const targetLine = lines[lineNum - 1];
        const stripped = targetLine
          .replace(/\/\/.*$/, "")
          .replace(/(['"`])(?:\\.|(?!\1)[^\\])*\1/g, "");

        let pOpen = 0,
          pClose = 0;
        for (const ch of stripped) {
          if (ch === "(") pOpen++;
          else if (ch === ")") pClose++;
        }

        // If line has unclosed parentheses before semicolon, heal parentheses first!
        if (pOpen > pClose) {
          const semiIdx = targetLine.lastIndexOf(";");
          if (semiIdx !== -1) {
            lines[lineNum - 1] =
              targetLine.slice(0, semiIdx) +
              ")".repeat(pOpen - pClose) +
              targetLine.slice(semiIdx);
            currentCode = lines.join("\n");
            continue;
          }
        }

        if (expectedToken === ",") {
          const before = targetLine.slice(0, colNum);
          const after = targetLine.slice(colNum);
          lines[lineNum - 1] = `${before}, ${after.trimStart()}`;
          currentCode = lines.join("\n");
          continue;
        }
      }
    }

    // 3. Balance unclosed braces & parens at EOF
    const { openBraces, closeBraces, openParens, closeParens } =
      countSafeDelimiters(currentCode);
    if (openBraces > closeBraces) {
      let braceDiff = openBraces - closeBraces;
      let parenDiff = Math.max(0, openParens - closeParens);
      let suffix = "";
      while (braceDiff > 0 && parenDiff > 0) {
        suffix += "\n});";
        braceDiff--;
        parenDiff--;
      }
      while (braceDiff > 0) {
        suffix += "\n}";
        braceDiff--;
      }
      currentCode = currentCode.trim() + suffix;
      continue;
    }

    // 4. Decouple glued inline statements safely
    const decoupled = safeDecoupleInlineStatements(currentCode);
    if (decoupled !== currentCode) {
      currentCode = decoupled;
      continue;
    }

    // 5. Check if trailing closing delimiter is needed at EOF
    const trimmed = currentCode.trim();
    if (
      !trimmed.endsWith("}") &&
      !trimmed.endsWith(");") &&
      !trimmed.endsWith(";")
    ) {
      const safeDelims = countSafeDelimiters(currentCode);
      const needsParen = safeDelims.openParens > safeDelims.closeParens;
      const needsBrace = safeDelims.openBraces > safeDelims.closeBraces;
      if (needsParen && needsBrace) {
        currentCode = trimmed + "\n});";
        continue;
      } else if (needsBrace) {
        currentCode = trimmed + "\n}";
        continue;
      } else if (needsParen) {
        currentCode = trimmed + ");";
        continue;
      }
    }

    return { success: false, code: currentCode, error: msg };
  }

  return {
    success: false,
    code: currentCode,
    error: "Exceeded AST self-healing retries",
  };
};

/**
 * 3.2 RESPONSE PARSING & SANITY CHECK (AST SYNTAX VALIDATION & ANTI-SKIP)
 *
 * Validates, cleans, and verifies the AI generated code:
 * - Strips markdown wrapping (```json, ```javascript, ```).
 * - Extracts JSON safely.
 * - Removes .skip from test.skip / it.skip / describe.skip / xit / xtest.
 * - Filters out placeholder text ("N/A", "// No additional snippets needed").
 * - Validates AST syntax using Babel Parser (flags/repairs syntax errors).
 * - Ensures presence of test blocks and expect assertions.
 *
 * @param {object} params
 * @param {string} params.rawResponse - Raw string response from Gemini
 * @param {string} params.framework - "jest" or "vitest"
 * @param {string} params.cleanSource - Target source file
 * @returns {object} { success: boolean, parsed: object, syntaxValid: boolean, errors: string[] }
 */
export const parseAndSanitizeAiTestResponse = ({
  rawResponse = "",
  framework = "jest",
  cleanSource = "",
  sourceCode = "",
  rootDir = "",
  targetTestFile = "",
  isEsm = null,
}) => {
  const errors = [];
  if (!rawResponse || typeof rawResponse !== "string") {
    return {
      success: false,
      parsed: null,
      syntaxValid: false,
      errors: ["Empty AI response received"],
    };
  }

  let cleanText = rawResponse.trim();

  // 1. Strip markdown code fence blocks
  if (cleanText.includes("```json")) {
    cleanText = cleanText
      .replace(/^[\s\S]*?```json\s*/i, "")
      .replace(/```[\s\S]*$/, "")
      .trim();
  } else if (
    cleanText.includes("```javascript") ||
    cleanText.includes("```js")
  ) {
    cleanText = cleanText
      .replace(/^[\s\S]*?```(?:javascript|js)\s*/i, "")
      .replace(/```[\s\S]*$/, "")
      .trim();
  } else if (cleanText.includes("```")) {
    cleanText = cleanText
      .replace(/^[\s\S]*?```\s*/, "")
      .replace(/```[\s\S]*$/, "")
      .trim();
  }

  // 2. Extract JSON payload
  let parsedJson = null;

  // 2.1 Direct regex extraction for LLM outputs that wrap code in backticks (`...`) instead of JSON string quotes
  const extractBacktickField = (fieldName, text) => {
    const match = text.match(
      new RegExp(
        `["']${fieldName}["']\\s*:\\s*\`([\\s\\S]*?)\`\\s*(?:,|\\n|\\r|\\})`,
        "m",
      ),
    );
    return match ? match[1] : null;
  };

  const btTestCode = extractBacktickField("suggestedTestCode", cleanText);
  const btFullContent = extractBacktickField("fullUpdatedContent", cleanText);
  const btExplanation = extractBacktickField("explanation", cleanText);

  if (btTestCode || btFullContent) {
    parsedJson = {
      explanation:
        btExplanation || "Targeted unit test cases for uncovered branches",
      suggestedTestCode: btTestCode || btFullContent || "",
      fullUpdatedContent: btFullContent || btTestCode || "",
    };
  }

  // 2.1.1 One bad escape (\' or \$) in a long code string makes JSON.parse reject the whole answer.
  if (!parsedJson && cleanText.startsWith("{")) {
    try {
      parsedJson = JSON.parse(cleanText);
    } catch (strictErr) {
      try {
        const repaired = JSON.parse(jsonrepair(cleanText));
        if (
          parseJavaScriptCode(
            repaired?.suggestedTestCode || repaired?.fullUpdatedContent || "(",
          ).success
        )
          parsedJson = repaired;
      } catch (repairErr) {
        console.warn(
          `[unitTestGenerator] Could not repair the JSON answer (${strictErr.message}): ${repairErr.message}`,
        );
      }
    }
  }

  if (!parsedJson) {
    try {
      const jsonMatch = cleanText.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        parsedJson = JSON.parse(jsonMatch[0]);
      } else {
        parsedJson = JSON.parse(cleanText);
      }
    } catch (parseErr) {
      // Attempt mild JSON repair (e.g. unescaped newlines, backticks, or trailing commas)
      try {
        let repaired = cleanText
          .replace(
            /:\s*`([\s\S]*?)`\s*([,}])/g,
            (m, val, post) => `: ${JSON.stringify(val)}${post}`,
          )
          .replace(/,\s*([}\]])/g, "$1") // trailing commas
          .replace(/\r?\n/g, "\\n");
        const match = repaired.match(/\{[\s\S]*\}/);
        if (match) parsedJson = JSON.parse(match[0]);
      } catch (_) {
        // 2.2 Direct code extraction fallback from markdown code blocks or cleanText
        const codeBlockMatch = rawResponse.match(
          /```(?:javascript|js|typescript|ts)?\r?\n([\s\S]*?)```/,
        );
        const candidateCode = codeBlockMatch ? codeBlockMatch[1] : cleanText;
        if (
          candidateCode &&
          // The JSON envelope itself is not a test file.
          !/^\s*\{\s*"/.test(candidateCode) &&
          (candidateCode.includes("test(") ||
            candidateCode.includes("it(") ||
            candidateCode.includes("describe("))
        ) {
          parsedJson = {
            explanation: "Extracted test suite from code block response",
            suggestedTestCode: candidateCode.trim(),
            fullUpdatedContent: candidateCode.trim(),
          };
        } else {
          errors.push(`JSON parsing error: ${parseErr.message}`);
        }
      }
    }
  }

  if (!parsedJson) {
    return { success: false, parsed: null, syntaxValid: false, errors };
  }

  // 3. Anti-skip sanitization
  const unskipCode = (code) => {
    if (!code || typeof code !== "string") return code;
    return code
      .replace(/\b(test|it)\.skip\s*\(/g, "$1(")
      .replace(/\bdescribe\.skip\s*\(/g, "describe(")
      .replace(/\bxit\s*\(/g, "it(")
      .replace(/\bxtest\s*\(/g, "test(")
      .replace(/\bxdescribe\s*\(/g, "describe(");
  };

  if (parsedJson.suggestedTestCode) {
    parsedJson.suggestedTestCode = unskipCode(parsedJson.suggestedTestCode);
  }
  if (parsedJson.fullUpdatedContent) {
    parsedJson.fullUpdatedContent = unskipCode(parsedJson.fullUpdatedContent);
  }

  // 3.4. Decouple glued inline statements safely
  if (parsedJson.suggestedTestCode) {
    parsedJson.suggestedTestCode = safeDecoupleInlineStatements(
      parsedJson.suggestedTestCode,
    );
  }
  if (parsedJson.fullUpdatedContent) {
    parsedJson.fullUpdatedContent = safeDecoupleInlineStatements(
      parsedJson.fullUpdatedContent,
    );
  }

  // 3.5. Self-assignment sanitization (e.g. const path = path; -> const path = require('path'); or removal)
  const sanitizeSelfAssignments = (code) => {
    if (!code || typeof code !== "string") return code;
    const NODE_BUILTIN_MODULES = new Set([
      "path",
      "fs",
      "crypto",
      "http",
      "https",
      "os",
      "url",
      "util",
      "events",
      "stream",
      "child_process",
      "buffer",
      "zlib",
      "net",
      "tls",
      "cluster",
      "readline",
      "vm",
      "worker_threads",
    ]);
    const isTs = framework === "vitest" || /\bimport\s+/.test(code);
    return code.replace(
      /(?:^[ \t]*|\n[ \t]*)(const|let|var)\s+([a-zA-Z0-9_$]+)\s*=\s*\2\s*;?[ \t]*(?:\r?\n|$)/gm,
      (match, kind, varName) => {
        if (NODE_BUILTIN_MODULES.has(varName)) {
          return isTs
            ? `\nimport ${varName} from '${varName}';\n`
            : `\nconst ${varName} = require('${varName}');\n`;
        }
        return "\n";
      },
    );
  };

  if (parsedJson.suggestedTestCode) {
    parsedJson.suggestedTestCode = sanitizeSelfAssignments(
      parsedJson.suggestedTestCode,
    );
    parsedJson.suggestedTestCode = healObjectIdAssertions(
      parsedJson.suggestedTestCode,
    );
  }
  if (parsedJson.fullUpdatedContent) {
    parsedJson.fullUpdatedContent = sanitizeSelfAssignments(
      parsedJson.fullUpdatedContent,
    );
    parsedJson.fullUpdatedContent = healObjectIdAssertions(
      parsedJson.fullUpdatedContent,
    );
  }

  // 4. Placeholder detection & reconciliation
  const isPlaceholderCode = (str) => {
    if (!str || typeof str !== "string") return true;
    const t = str.trim();
    if (t.length < 30) return true;
    if (
      t.includes("N/A") ||
      t.includes("Providing full file content below") ||
      t.includes("No additional snippets needed") ||
      t.includes("fullUpdatedContent below") ||
      t.includes("next block")
    )
      return true;
    if (t.startsWith("//") && !t.includes("test(") && !t.includes("it("))
      return true;
    if (t.startsWith("N/A") || t.startsWith("None") || t.startsWith("No "))
      return true;
    if (!t.includes("test(") && !t.includes("it(")) return true;
    return false;
  };

  if (
    isPlaceholderCode(parsedJson.suggestedTestCode) &&
    !isPlaceholderCode(parsedJson.fullUpdatedContent)
  ) {
    parsedJson.suggestedTestCode = parsedJson.fullUpdatedContent;
  } else if (
    isPlaceholderCode(parsedJson.fullUpdatedContent) &&
    !isPlaceholderCode(parsedJson.suggestedTestCode)
  ) {
    parsedJson.fullUpdatedContent = parsedJson.suggestedTestCode;
  }

  if (
    isPlaceholderCode(parsedJson.suggestedTestCode) &&
    isPlaceholderCode(parsedJson.fullUpdatedContent)
  ) {
    errors.push(
      "Both suggestedTestCode and fullUpdatedContent contain placeholder comments or lack executable test blocks",
    );
    return { success: false, parsed: parsedJson, syntaxValid: false, errors };
  }

  // Enforce runner imports before previewing or applying AI-generated code.
  const shouldUseEsmJest = Boolean(
    framework === "jest" &&
    (isEsm === true ||
      (isEsm == null &&
        rootDir &&
        cleanSource &&
        isProjectEsm(rootDir, cleanSource))),
  );
  for (const field of ["suggestedTestCode", "fullUpdatedContent"]) {
    if (parsedJson[field]) {
      parsedJson[field] = normalizeTestFrameworkCode(parsedJson[field], {
        framework,
      });
      if (framework === "vitest") {
        parsedJson[field] = healVitestCode(parsedJson[field], {
          filePath: cleanSource,
        });
      } else if (shouldUseEsmJest) {
        parsedJson[field] = convertJestMocksAndStaticImportsToEsm(
          parsedJson[field],
          {
            testFilePath: targetTestFile || cleanSource || "tests/unit.test.js",
            sourceCode: sourceCode
              ? [{ path: cleanSource || "src/target.js", content: sourceCode }]
              : [],
            rootDir: rootDir || null,
            targetSourceFile: cleanSource || null,
          },
        );
      }
    }
  }

  // 5. AST Syntax Validation & Universal Self-Healing via Babel Parser (Rule 5 & Rule 9)
  const isMongooseModel = definesMongooseModel(sourceCode);
  let codeToValidate =
    parsedJson.fullUpdatedContent || parsedJson.suggestedTestCode;
  const healResult = autoHealAstSyntax(codeToValidate, {
    framework,
    filePath: cleanSource,
    sourceCode,
    isMongooseModel,
  });
  let syntaxValid = healResult.success;

  if (syntaxValid) {
    if (parsedJson.fullUpdatedContent) {
      const healedFull = autoHealAstSyntax(parsedJson.fullUpdatedContent, {
        framework,
        filePath: cleanSource,
        sourceCode,
        isMongooseModel,
      });
      if (healedFull.success) parsedJson.fullUpdatedContent = healedFull.code;
    }
    if (parsedJson.suggestedTestCode) {
      const healedSuggested = autoHealAstSyntax(parsedJson.suggestedTestCode, {
        framework,
        filePath: cleanSource,
        sourceCode,
        isMongooseModel,
      });
      if (healedSuggested.success)
        parsedJson.suggestedTestCode = healedSuggested.code;
    }
  } else {
    errors.push(
      `AST syntax validation failed: ${healResult.error || "Syntax error in generated test code"}`,
    );
  }

  // 5.1 Dedicated Vitest AST Structure & API Validation (Requirement R3)
  if (framework === "vitest") {
    const vitestCheck = validateVitestAstStructure(
      parsedJson.fullUpdatedContent || parsedJson.suggestedTestCode,
    );
    if (!vitestCheck.valid) {
      // Apply healing pass for any remaining issues
      for (const field of ["suggestedTestCode", "fullUpdatedContent"]) {
        if (parsedJson[field]) {
          parsedJson[field] = healVitestCode(parsedJson[field], {
            filePath: cleanSource,
            collectionError: vitestCheck.errors.join("; "),
          });
        }
      }
      const recheck = validateVitestAstStructure(
        parsedJson.fullUpdatedContent || parsedJson.suggestedTestCode,
      );
      if (!recheck.valid) {
        errors.push(...recheck.errors);
      }
    }
  }

  // 5.2 Pre-Execution Mock Validation & Normalization Layer
  let sourceContracts = [];
  try {
    if (sourceCode) {
      sourceContracts =
        analyzeDataAccessContracts({
          sourceCode,
          sourceFile: cleanSource,
        }).contracts || [];
    }
  } catch (_) {
    sourceContracts = [];
  }

  for (const field of ["suggestedTestCode", "fullUpdatedContent"]) {
    if (parsedJson[field]) {
      const mockCheck = validateAndNormalizeMocks({
        code: parsedJson[field],
        sourceFile: cleanSource,
        rootDir,
        framework,
      });
      if (mockCheck.modified && mockCheck.code) {
        parsedJson[field] = mockCheck.code;
      }
      for (const diag of mockCheck.diagnostics || []) {
        if (diag.severity === "error" && !errors.includes(diag.message)) {
          errors.push(diag.message);
        }
      }
      if (sourceContracts.length > 0) {
        const contractCheck = validateMockContracts({
          code: parsedJson[field],
          contracts: sourceContracts,
          framework,
          sourceFile: cleanSource,
        });
        for (const v of contractCheck.violations || []) {
          if (v.severity === "error" && !errors.includes(v.message)) {
            errors.push(v.message);
          }
        }
      }
    }
  }

  // 6. Ensure real assertions exist
  const hasAssertions = /expect\s*\(/.test(
    parsedJson.suggestedTestCode || parsedJson.fullUpdatedContent,
  );
  if (!hasAssertions) {
    errors.push("Generated test code lacks expect(...) assertions");
  }

  const success = syntaxValid && errors.length === 0;

  return {
    success,
    parsed: parsedJson,
    syntaxValid,
    hasAssertions,
    errors,
  };
};

/**
 * 3.3 RESILIENT GENERATION ORCHESTRATION (GEMINI LLM WITH ISOLATION FALLBACK)
 *
 * Runs the end-to-end Phase 3 generation process:
 * 1. Assembles complete Phase 1 AST & Phase 2 Context via assembleUnitTestContext.
 * 2. Builds 6-part standardized prompt via buildStandardUnitTestPrompt.
 * 3. Calls Gemini API with 45s race timeout.
 * 4. Parses and validates response via parseAndSanitizeAiTestResponse.
 * 5. Falls back seamlessly to generateFallbackUnitTests if AI service is offline or invalid.
 *
 * @param {object} params
 * @param {string} params.framework - "jest" or "vitest"
 * @param {object} params.snapshot - Project snapshot
 * @param {string} params.sourceFileToInspect - Relative source file under test
 * @param {string} params.sourceCode - Raw source code
 * @param {object} params.coverageDetails - Istanbul / v8 line/branch coverage data
 * @param {boolean} params.isTest - Whether target is existing test file
 * @param {string} params.filePath - Input target file path
 * @returns {Promise<object>} Suggestion result object
 */
export const generateAiUnitTestSuite = async ({
  userId,
  framework = "jest",
  snapshot,
  sourceFileToInspect,
  sourceCode,
  coverageDetails,
  isTest,
  filePath,
  targetTestFile,
  selectedAiModel = null,
  validateCollection = false,
  validationMode = "fast",
  // Preview callers (e.g. PR remediation) have no runnable workspace, so skip the run/repair loop.
  skipVerification = false,
  preferGeminiPool = false,
}) => {
  const cleanSource = sanitizeSourceFilePath(
    snapshot?.rootDir,
    sourceFileToInspect,
  );
  const ext = path.extname(cleanSource) || ".js";
  const baseName = path
    .basename(cleanSource, ext)
    .replace(/\.(test|spec)$/i, "");

  const testFileInfo = targetTestFile
    ? {
        found: fs.existsSync(path.join(snapshot.rootDir, targetTestFile)),
        relativePath: targetTestFile,
        suggestedFilePath: targetTestFile,
        absolutePath: path.join(snapshot.rootDir, targetTestFile),
        fileName: path.basename(targetTestFile),
        content: fs.existsSync(path.join(snapshot.rootDir, targetTestFile))
          ? fs.readFileSync(path.join(snapshot.rootDir, targetTestFile), "utf8")
          : "",
        framework,
      }
    : isTest
      ? {
          found: true,
          relativePath: filePath,
          suggestedFilePath: filePath,
          absolutePath: path.join(snapshot.rootDir, filePath),
          fileName: path.basename(filePath),
          content: fs.existsSync(path.join(snapshot.rootDir, filePath))
            ? fs.readFileSync(path.join(snapshot.rootDir, filePath), "utf8")
            : "",
          framework,
        }
      : findExistingTestFile(snapshot.rootDir, cleanSource, framework);

  const targetPolicy = assertUnitTestTarget(
    snapshot.rootDir,
    testFileInfo.relativePath,
    framework,
  );
  let proposalBase = {};
  if (userId && snapshot?.projectId && snapshot?.id) {
    const { captureProjectProposalBase } =
      await import("./projectProposalBase.service.js");
    proposalBase = await captureProjectProposalBase({
      projectId: snapshot.projectId,
      snapshotId: snapshot.id,
      userId,
      path: testFileInfo.relativePath,
    });
    testFileInfo.content = proposalBase.existingContent;
    testFileInfo.found = proposalBase.isExisting;
  }
  const cleanImportPath = computeRelativeImportPath(
    testFileInfo.relativePath,
    cleanSource,
    snapshot?.rootDir,
  );

  // 1. Assemble Phase 1 AST & Phase 2 Context Engineering
  const unitTestContext = assembleUnitTestContext({
    sourceCode,
    coverageDetails,
    framework,
    existingTestCode: testFileInfo.content || "",
    sourceFile: cleanSource,
    targetTestFile: testFileInfo.relativePath,
    rootDir: snapshot?.rootDir,
  });

  // 2. Build Standard 6-Part Prompt (Section 3.1)
  const sourceContracts = sourceInputContracts(sourceCode || "", {
    rootDir: snapshot.rootDir,
    sourceFile: path.join(snapshot.rootDir, cleanSource),
  });
  const projectUsesEsm = Boolean(
    (snapshot?.rootDir && isProjectEsm(snapshot.rootDir, cleanSource)) ||
    /^\s*(?:import|export)\s+/m.test(sourceCode || ""),
  );
  const prompt = buildStandardUnitTestPrompt({
    framework,
    cleanSource,
    testFileInfo,
    cleanImportPath,
    coverageDetails,
    sourceCode,
    unitTestContext,
    isEsm: projectUsesEsm,
    rootDir: snapshot?.rootDir || null,
    inputContractSummary: {
      exports: [...sourceContracts.functions.values()],
      entryPoints: sourceContracts.entryPoints || [],
      requestRoutes: sourceContracts.requestRoutes || [],
    },
  });

  // 3. Invoke LLM with a mode-specific timeout so Fast provider failover does
  // not stall the whole batch while Full has enough time for a large suite.
  const draftContext = {
    sourceCode,
    sourceFile: cleanSource,
    testFile: testFileInfo.relativePath,
    original: testFileInfo.content,
  };
  let aiParsedResult =
    proposeEmptyArrayFallbackTest({ ...draftContext, coverageDetails }) ||
    proposeCommonJsTestDraft({ ...draftContext, framework }) ||
    proposeShopprControllerDraft({ ...draftContext, framework });
  let generationSource = aiParsedResult ? "LOCAL_TEMPLATE" : "AI";
  let aiGenerationError = null;
  let generationTimer = null;
  let telemetry = null;
  let generationController = null;

  // One slip in a long answer (a stray comma, a cut-off string) must not throw the whole suite away,
  // so an unusable answer gets a single second attempt that names the problem.
  const generationStart = Date.now();
  for (let attempt = 1; attempt <= 2 && !aiParsedResult; attempt++) {
    // In a batch a file without an answer is written again in the refinement round, so it must not hold up the rest.
    const inBatch = Boolean(preferGeminiPool && !selectedAiModel);
    if (attempt > 1 && Date.now() - generationStart > (inBatch ? 12000 : 30000)) break;
    const attemptPrompt =
      attempt === 1
        ? prompt
        : `${prompt}\n\nYOUR PREVIOUS ANSWER WAS REJECTED: ${String(aiGenerationError).slice(0, 600)}\nReturn the JSON again with syntactically valid JavaScript. Keep the suite concise: one focused test per uncovered branch.`;
    try {
      const callStart = Date.now();
      const openAiPrimary = isOpenAiPrimaryActive();
      const useFastPool = Boolean(preferGeminiPool && !selectedAiModel && !openAiPrimary);
      const isFullGeneration = validationMode === "full";
      const openAiSlotCount = openAiPrimary ? Math.max(2, getOpenAiPoolKeys().length) : 1;
      const requestTimeoutMs = useFastPool
        ? 24000
        : openAiPrimary
          ? positiveTimeout(
              isFullGeneration
                ? UNIT_TEST_FULL_AI_REQUEST_TIMEOUT_MS
                : UNIT_TEST_AI_REQUEST_TIMEOUT_MS,
              60000,
            )
          : positiveTimeout(
              isFullGeneration
                ? UNIT_TEST_FULL_AI_REQUEST_TIMEOUT_MS
                : UNIT_TEST_FAST_AI_REQUEST_TIMEOUT_MS,
              isFullGeneration ? 60000 : 15000,
            );
      // The long answer for a large file takes up to twenty seconds, and the provider often refuses the first request.
      const totalTimeoutMs = useFastPool
        ? Math.max(15000, 38000 - (callStart - generationStart))
        : openAiPrimary
          ? Math.max(
              requestTimeoutMs,
              positiveTimeout(
                isFullGeneration
                  ? UNIT_TEST_FULL_AI_TOTAL_TIMEOUT_MS
                  : UNIT_TEST_AI_TOTAL_TIMEOUT_MS,
                180000,
              ) - (callStart - generationStart),
            )
          : positiveTimeout(
              isFullGeneration
                ? UNIT_TEST_FULL_AI_TOTAL_TIMEOUT_MS
                : UNIT_TEST_FAST_AI_TOTAL_TIMEOUT_MS,
              isFullGeneration ? 300000 : 45000,
            );
      generationController = new AbortController();
      const aiResponse = await Promise.race([
        generateText(attemptPrompt, selectedAiModel, {
          requestTimeoutMs,
          totalTimeoutMs: totalTimeoutMs - (useFastPool ? 1000 : 0),
          requestProfile: isFullGeneration ? "unit-full" : "unit-fast",
          // A ceiling, not a target: a lower one cuts long suites off in the middle.
          maxOutputTokens: 16384,
          signal: generationController.signal,
          ...(useFastPool
            ? { maxAttempts: 2, preferGeminiPool: true }
            : {
                maxAttempts: isFullGeneration ? 2 : 1,
                providerSlotBudget: isFullGeneration ? 8 : Math.max(2, openAiSlotCount + 2),
                maxOpenAiSlots: isFullGeneration ? 6 : openAiSlotCount,
              }),
        }),
        new Promise((_, reject) => {
          generationTimer = setTimeout(
            () => {
              const timeoutError = new Error(
                `AI generation timed out (${totalTimeoutMs}ms limit reached)`,
              );
              generationController?.abort(timeoutError);
              reject(timeoutError);
            },
            totalTimeoutMs,
          );
        }),
      ]).finally(() => {
        if (generationTimer) {
          clearTimeout(generationTimer);
          generationTimer = null;
        }
      });

      const responseText =
        typeof aiResponse === "object" && aiResponse?.text !== undefined
          ? aiResponse.text
          : aiResponse;
      telemetry = aiResponse?.telemetry || {
        durationMs: Date.now() - callStart,
        durationSeconds: Number(((Date.now() - callStart) / 1000).toFixed(2)),
        tokens: {
          prompt: Math.max(1, Math.round(prompt.length / 4)),
          completion: Math.max(1, Math.round((responseText || "").length / 4)),
          total: Math.max(
            2,
            Math.round((prompt.length + (responseText || "").length) / 4),
          ),
        },
        model: "gemini",
      };

      // 4. Parse & Sanitize Response (Section 3.2)
      const parseCheck = parseAndSanitizeAiTestResponse({
        rawResponse: responseText,
        framework,
        cleanSource,
        sourceCode,
        rootDir: snapshot?.rootDir || "",
        targetTestFile: testFileInfo.relativePath,
        isEsm: projectUsesEsm,
      });

      if (parseCheck.success && parseCheck.parsed) {
        aiParsedResult = parseCheck.parsed;
        generationSource = "AI";
      } else if (
        parseCheck.parsed &&
        parseCheck.syntaxValid &&
        parseCheck.hasAssertions
      ) {
        // The remaining findings are heuristics about mock shapes. Apply runs every test and drops the
        // ones that fail, so they are advice and not a reason to replace the suite with a template.
        aiParsedResult = parseCheck.parsed;
        generationSource = "AI";
        console.warn(
          `[unitTestGenerator] Kept the suite for ${cleanSource} with mock warnings: ${(parseCheck.errors || []).join("; ").slice(0, 400)}`,
        );
      } else {
        aiGenerationError = (parseCheck.errors || []).join("; ");
        console.warn(
          `[unitTestGenerator] AI sanity check warning (${framework}): ${aiGenerationError}`,
        );
      }
    } catch (aiErr) {
      aiGenerationError = aiErr.message;
      console.warn(
        `[unitTestGenerator] AI Generation fallback triggered (${framework}): ${aiErr.message}`,
      );
    } finally {
      generationController = null;
      if (generationTimer) {
        clearTimeout(generationTimer);
        generationTimer = null;
      }
    }
  }

  // 5. Resilient Isolation Mock Fallback if AI output failed validation
  if (!aiParsedResult) {
    aiParsedResult = generateFallbackUnitTests({
      framework,
      sourceFile: cleanSource,
      targetTestFile: testFileInfo.relativePath,
      rootDir: snapshot?.rootDir,
      baseName,
      uncoveredLines: coverageDetails?.uncoveredLines || [],
      existingContent: testFileInfo.content,
      sourceCode,
    });
    generationSource = "LOCAL_FALLBACK";
  }

  const stripLeadingCaseNoise = (rawTitle = "") =>
    String(rawTitle || "")
      .trim()
      .replace(/^\[[^\]]+\]\s*[:\-]?\s*/i, "")
      .replace(/^TC-[A-Z0-9_/&\-\s]+:\s*/i, "")
      .replace(
        /^(?:Category\s+[A-D]\s*[:\-]?\s*)?(?:Happy\s+Path|Boundary(?:\s*\/\s*Edge|\s+Values?)?|Branch(?:\s+Paths?|\s+Toggling|\s+Coverage)?|Error(?:\s+Handling|\s*&\s*Exception)?)\s*[:\-]\s*/i,
        "",
      )
      .trim();

  const capGeneratedUnitTestsToRequiredCases = (
    code,
    _reqCases = [],
    originalCode = "",
    filePath = "unit.test.js",
  ) => {
    if (!code) return code;
    try {
      const blocks = extractUnitTestBlocks(code);
      if (!blocks || blocks.length === 0) return code;

      const existingTitles = new Set(
        extractUnitTestBlocks(originalCode || "").map((b) =>
          String(b.title || "")
            .trim()
            .toLowerCase(),
        ),
      );
      const rawNewBlocks = blocks.filter(
        (b) =>
          !existingTitles.has(
            String(b.title || "")
              .trim()
              .toLowerCase(),
          ),
      );
      if (rawNewBlocks.length === 0) return code;

      // Deduplicate identical new AI test blocks by normalized full title while preserving all distinct function test blocks
      const seenNewTitles = new Set();
      const duplicateBlocks = [];
      for (const b of rawNewBlocks) {
        const normT = String(b.title || "")
          .trim()
          .toLowerCase();
        if (seenNewTitles.has(normT)) {
          duplicateBlocks.push(b);
        } else {
          seenNewTitles.add(normT);
        }
      }

      if (duplicateBlocks.length === 0) return code;

      const edits = [];
      for (const rem of duplicateBlocks) {
        let start = rem.start;
        let end = rem.end;
        while (
          start > 0 &&
          (code[start - 1] === " " || code[start - 1] === "\t")
        ) {
          start--;
        }
        while (
          end < code.length &&
          (code[end] === "\r" || code[end] === "\n")
        ) {
          end++;
          if (code[end - 1] === "\n") break;
        }
        edits.push({ start, end, replacement: "" });
      }

      edits.sort((a, b) => b.start - a.start);
      let updated = code;
      for (const edit of edits) {
        updated =
          updated.slice(0, edit.start) +
          edit.replacement +
          updated.slice(edit.end);
      }
      return parseJavaScriptCode(updated, { filePath }).success
        ? updated
        : code;
    } catch {
      return code;
    }
  };

  const assembleCandidate = () => {
    const testFile = testFileInfo.relativePath;
    const astFunctions =
      unitTestContext?.astMetadata?.exportedSymbols ||
      coverageDetails?.functionFlow ||
      [];
    const requiredCases = getRequiredUnitCasesForFile(
      {
        funcsTotal:
          coverageDetails?.summary?.funcsTotal ??
          Math.max(1, astFunctions.length),
        branchesTotal:
          coverageDetails?.summary?.branchesTotal ??
          (unitTestContext?.astMetadata?.decisionPoints || []).length,
        linesTotal:
          coverageDetails?.summary?.linesTotal ??
          String(sourceCode || "").split("\n").length,
      },
      astFunctions,
    );
    let proposed = removeGeneratedNoCheckDirective(
      aiParsedResult.fullUpdatedContent ||
        aiParsedResult.suggestedTestCode ||
        "",
      testFile,
    );
    proposed = normalizeTestFrameworkCode(proposed, {
      framework,
      filePath: testFile,
    });
    proposed = hoistGeneratedVitestMocks(proposed, {
      framework,
      original: testFileInfo.content,
    });
    proposed = preserveMongooseSchemaInDraft({
      code: proposed,
      sourceCode,
      original: testFileInfo.content,
      framework,
    });
    proposed = capGeneratedUnitTestsToRequiredCases(
      proposed,
      requiredCases,
      testFileInfo.content || "",
      testFile,
    );
    let rebasedProposed = rebaseGeneratedTestModulePaths(proposed, {
      rootDir: snapshot.rootDir,
      testFile,
      sourceFile: cleanSource,
    });
    rebasedProposed = repairLocalSpecifiers(rebasedProposed, {
      rootDir: snapshot.rootDir,
      testFile,
      sourceFile: cleanSource,
    });
    if (projectUsesEsm && framework === "jest") {
      rebasedProposed = convertJestMocksAndStaticImportsToEsm(rebasedProposed, {
        testFilePath: testFile,
        sourceCode: sourceCode
          ? [{ path: cleanSource, content: sourceCode }]
          : [],
        rootDir: snapshot.rootDir,
        targetSourceFile: cleanSource,
      });
      // The conversion can add module references of its own; fix them now, because Apply refuses to
      // change a path in a draft the user has already reviewed.
      rebasedProposed = rebaseGeneratedTestModulePaths(rebasedProposed, {
        rootDir: snapshot.rootDir,
        testFile,
        sourceFile: cleanSource,
      });
      rebasedProposed = repairLocalSpecifiers(rebasedProposed, {
        rootDir: snapshot.rootDir,
        testFile,
        sourceFile: cleanSource,
      });
    }
    if (!parseJavaScriptCode(rebasedProposed, { filePath: testFile }).success) {
      const healedAst = autoHealAstSyntax(rebasedProposed, {
        framework,
        filePath: testFile,
        sourceCode,
      });
      if (typeof healedAst === "string") rebasedProposed = healedAst;
      else if (healedAst?.code) rebasedProposed = healedAst.code;
    }
    if (!testFileInfo.content) {
      rebasedProposed = completeGeneratedTestMocks(rebasedProposed, {
        rootDir: snapshot.rootDir,
        testFile,
        sourceFile: cleanSource,
        sourceCode,
        framework,
        isNativeEsm: projectUsesEsm,
      });
      if (framework === "jest" && /@jest-environment\s+jsdom/.test(rebasedProposed)) {
        let hasJsdom = false;
        if (snapshot?.rootDir) {
          try {
            nodeRequire.resolve("jest-environment-jsdom", {
              paths: [
                path.dirname(path.resolve(snapshot.rootDir, testFile)),
                snapshot.rootDir,
              ],
            });
            hasJsdom = true;
          } catch {
            hasJsdom = false;
          }
        }
        if (!hasJsdom) {
          rebasedProposed = ensureNodeDomFallback(
            rebasedProposed.replace(/@jest-environment\s+jsdom/g, "@jest-environment node"),
            { force: true },
          );
        }
      }
    }
    let changeSet = assembleUnitTestCandidate({
      original: testFileInfo.content || "",
      proposed: rebasedProposed,
      testFile,
    });
    let cappedFinalContent = capGeneratedUnitTestsToRequiredCases(
      changeSet.content,
      requiredCases,
      testFileInfo.content || "",
      testFile,
    );
    if (testFileInfo.content && projectUsesEsm && framework === "jest") {
      const isolatedEsm = isolateAppendedEsmMocksInProposal({
        original: testFileInfo.content,
        proposed: cappedFinalContent,
        testFile,
      });
      if (isolatedEsm !== cappedFinalContent) {
        changeSet = assembleUnitTestCandidate({
          original: testFileInfo.content,
          proposed: isolatedEsm,
          testFile,
        });
        cappedFinalContent = changeSet.content;
      }
    }
    changeSet.content = cappedFinalContent;
    changeSet.candidateHash = testContentHash(cappedFinalContent);
    aiParsedResult.fullUpdatedContent = cappedFinalContent;
    aiParsedResult.suggestedTestCode = cappedFinalContent;
    aiParsedResult.changeSet = changeSet;
    if (changeSet.content === testFileInfo.content)
      aiParsedResult.explanation =
        "The original suite is preserved. No executable additions were assembled; review the remaining coverage gaps or test diagnostics.";
  };
  try {
    assembleCandidate();
  } catch (error) {
    try {
      aiParsedResult = generateFallbackUnitTests({
        framework,
        sourceFile: cleanSource,
        targetTestFile: testFileInfo.relativePath,
        rootDir: snapshot?.rootDir,
        baseName,
        uncoveredLines: coverageDetails?.uncoveredLines || [],
        existingContent: testFileInfo.content,
        sourceCode,
      });
      assembleCandidate();
    } catch (fallbackError) {
      if (!testFileInfo.content) throw fallbackError;
      aiParsedResult = {
        explanation: fallbackError.message,
        suggestedTestCode: testFileInfo.content,
        fullUpdatedContent: testFileInfo.content,
        changeSet: {
          needsReview: [{ reason: fallbackError.message }],
          additions: [],
          repairs: [],
        },
      };
    }
  }

  const inspectCandidate = () =>
    inspectUnitTestQuality({
      rootDir: snapshot.rootDir,
      testFile: testFileInfo.relativePath,
      sourceFile: cleanSource,
      framework,
      code: aiParsedResult.fullUpdatedContent || "",
      original: testFileInfo.content || "",
    });
  const applyVerifiedFrameworkRepair = (gate) => {
    if (!gate?.findings?.length) return gate;
    const currentCode = aiParsedResult.fullUpdatedContent || "";
    const originalCode = testFileInfo.content || "";
    const repair = proposeVerifiedFrameworkRepair(
      currentCode,
      originalCode,
      gate.findings,
      { framework },
    );
    if (!repair?.content || repair.content === currentCode) return gate;
    try {
      if (!existingTestContractsPreserved(originalCode, repair.content))
        return gate;
    } catch {
      return gate;
    }
    const rechecked = inspectUnitTestQuality({
      rootDir: snapshot.rootDir,
      testFile: testFileInfo.relativePath,
      sourceFile: cleanSource,
      framework,
      code: repair.content,
      original: originalCode,
    });
    if (rechecked.findings.length <= gate.findings.length) {
      aiParsedResult.fullUpdatedContent = repair.content;
      aiParsedResult.suggestedTestCode = repair.content;
      if (aiParsedResult.changeSet) {
        aiParsedResult.changeSet = {
          ...aiParsedResult.changeSet,
          content: repair.content,
          candidateHash: testContentHash(repair.content),
          afterHash: testContentHash(repair.content),
          repairs: [
            ...(aiParsedResult.changeSet.repairs || []),
            { action: repair.action },
          ],
        };
      }
      return rechecked;
    }
    return gate;
  };
  let qualityGate = applyVerifiedFrameworkRepair(inspectCandidate());
  // Run collection only for candidates that passed static inspection.
  if (
    !qualityGate.findings.length &&
    validateCollection &&
    (framework === "vitest" || testFileInfo.relativePath?.includes("vitest"))
  ) {
    const candidateCode = aiParsedResult.fullUpdatedContent || "";
    if (candidateCode) {
      const vitestValidation = await validateAndHealVitestTestCollection({
        testCode: candidateCode,
        rootDir: snapshot?.rootDir,
        filePath: testFileInfo.relativePath,
        maxRetries: 3,
      });

      if (vitestValidation.success && vitestValidation.code) {
        aiParsedResult.fullUpdatedContent = vitestValidation.code;
        assembleCandidate();
      } else if (!vitestValidation.success) {
        console.warn(
          `[unitTestGenerator] Vitest collection validation failed after retries: ${vitestValidation.error}`,
        );
        aiParsedResult = generateFallbackUnitTests({
          framework,
          sourceFile: cleanSource,
          targetTestFile: testFileInfo.relativePath,
          rootDir: snapshot?.rootDir,
          baseName,
          uncoveredLines: coverageDetails?.uncoveredLines || [],
          existingContent: testFileInfo.content,
          sourceCode,
        });
        assembleCandidate();
        const fallbackCandidate = aiParsedResult.fullUpdatedContent || "";
        const fallbackValidation = await validateAndHealVitestTestCollection({
          testCode: fallbackCandidate,
          rootDir: snapshot?.rootDir,
          filePath: testFileInfo.relativePath,
          maxRetries: 2,
        });
        if (fallbackValidation.code) {
          aiParsedResult.fullUpdatedContent = fallbackValidation.code;
          assembleCandidate();
        }
      }
    }
  }
  qualityGate = applyVerifiedFrameworkRepair(inspectCandidate());

  // 6. Format Final Primary Suggestion
  const cleanRepoPath = (p) => {
    if (!p) return "";
    let norm = p
      .replace(/\\/g, "/")
      .replace(/^\.?\//, "")
      .trim();
    if (snapshot?.rootDir) {
      const normRoot = snapshot.rootDir
        .replace(/\\/g, "/")
        .replace(/^\.?\//, "")
        .trim();
      if (norm.startsWith(normRoot)) norm = norm.slice(normRoot.length);
    }
    norm = norm.replace(/^.*\/repo\//, "");
    return norm.replace(/^\/+/, "");
  };

  const cleanSourceFile = cleanRepoPath(sourceFileToInspect);
  const cleanTargetTest = cleanRepoPath(
    testFileInfo.relativePath || testFileInfo.fullPath,
  );
  const effectiveSourceCode =
    sourceCode ||
    (snapshot?.rootDir && sourceFileToInspect
      ? findSourceOnDisk(snapshot.rootDir, sourceFileToInspect).content
      : "");
  const computedSourceSha256 = effectiveSourceCode
    ? createHash("sha256").update(effectiveSourceCode).digest("hex")
    : undefined;

  const branches =
    coverageDetails?.branches || coverageDetails?.branchFlow || [];
  const uncoveredBranches = branches.filter(
    (b) => b.status !== "fully_covered" || b.totalHits === 0,
  );
  const targetBranchesList = uncoveredBranches.map(
    (b) => `${b.type}:${b.line}`,
  );
  const primaryTargetLines = coverageDetails?.uncoveredLines?.slice(0, 5) || [];
  const primaryReason =
    uncoveredBranches.length > 0
      ? `Branch ${uncoveredBranches[0].type} at line ${uncoveredBranches[0].line} (${uncoveredBranches[0].condition || "branch condition"}) was not executed`
      : primaryTargetLines.length > 0
        ? `Lines ${primaryTargetLines.join(", ")} not tested in current suite`
        : "Add test cases covering edge cases and logical conditions";

  const resolvedTestCode =
    aiParsedResult.suggestedTestCode || aiParsedResult.fullUpdatedContent || "";
  const scenarioMatrix = unitTestContext?.decisionTable?.matrixEntries || [];

  // Extract ONLY the newly generated AI test cases (excluding pre-existing user tests in testFileInfo.content)
  const existingUserTitles = new Set(
    extractUnitTestBlocks(testFileInfo.content || "").map((b) =>
      String(b.title || "")
        .trim()
        .toLowerCase(),
    ),
  );
  const generatedTestCases = extractUnitTestBlocks(
    aiParsedResult.fullUpdatedContent || resolvedTestCode || "",
  )
    .filter(
      (b) =>
        !existingUserTitles.has(
          String(b.title || "")
            .trim()
            .toLowerCase(),
        ),
    )
    .map((b) => {
      const def = classifyUnitTestCase({ title: b.title });
      return {
        title: b.title,
        caseKey: def.key,
        caseLabel: def.label,
        category: def.category,
        code: b.code,
        startLine: b.startLine,
        endLine: b.endLine,
        origin: generationSource === "AI" ? "AI_DRAFT" : generationSource,
      };
    });

  const primarySuggestion = {
    targetPolicy,
    targetCandidates: testFileInfo.targetCandidates,
    ...proposalBase,
    proposalBase: { ...proposalBase, existingContent: undefined },
    suggestionId: `sug-${Date.now()}-1`,
    sourceFile: cleanSourceFile,
    sourceSha256: computedSourceSha256,
    targetSourceFile: cleanSourceFile,
    testFile: cleanTargetTest,
    targetTestFile: cleanTargetTest,
    framework,
    testType: "unit",
    targetLines: primaryTargetLines,
    targetBranches: targetBranchesList,
    reason: primaryReason,
    explanation:
      aiParsedResult.explanation ||
      `Exhaustive ${framework.toUpperCase()} unit tests for ${cleanSourceFile}`,
    generatedCode: resolvedTestCode,
    suggestedTestCode: resolvedTestCode,
    testCode: resolvedTestCode,
    originalCode: testFileInfo.content || "",
    fullUpdatedContent: aiParsedResult.fullUpdatedContent,
    testCases: generatedTestCases,
    changeSet: aiParsedResult.changeSet,
    qualityGate: {
      ...qualityGate,
      status: qualityGate.findings.length ? "REVIEW_REQUIRED" : "READY",
    },
    status: "GENERATED",
    isExisting: testFileInfo.found,
    uncoveredLines: coverageDetails?.uncoveredLines || [],
    failedLines: coverageDetails?.failedLines || [],
    uncoverageDiagnostics: coverageDetails?.uncoverageDiagnostics || null,
    summary: coverageDetails?.summary
      ? {
          linesPct: coverageDetails.summary.linesPct ?? 0,
          branchesPct: coverageDetails.summary.branchesPct ?? 0,
          functionsPct:
            coverageDetails.summary.functionsPct ??
            coverageDetails.summary.funcsPct ??
            0,
          statementsPct:
            coverageDetails.summary.statementsPct ??
            coverageDetails.summary.stmtsPct ??
            0,
          funcsPct:
            coverageDetails.summary.functionsPct ??
            coverageDetails.summary.funcsPct ??
            0,
          stmtsPct:
            coverageDetails.summary.statementsPct ??
            coverageDetails.summary.stmtsPct ??
            0,
          ...coverageDetails.summary,
        }
      : {
          linesPct: 0,
          branchesPct: 0,
          functionsPct: 0,
          statementsPct: 0,
        },
    decisionTableSummary: unitTestContext?.decisionTable?.summary,
    scenarioMatrix,
    generationSource,
    ...(aiGenerationError && generationSource !== "AI" ? { aiGenerationError } : {}),
    telemetry: telemetry || {
      durationMs: 0,
      durationSeconds: 0,
      tokens: { prompt: 0, completion: 0, total: 0 },
      model: "fallback",
    },
  };

  if (validationMode !== "full") {
    primarySuggestion.validation = {
      status: "UNVERIFIED_DRAFT",
      validationState: "NEEDS_PREVIEW",
      coverageGoalStatus: "UNAVAILABLE",
      message:
        "Draft passed static validation and requires manual preview before Apply.",
      previewRequired: true,
    };
  }

  let finalSuggestion = primarySuggestion;
  if (
    validationMode === "full" &&
    !skipVerification &&
    !process.env.JEST_WORKER_ID &&
    snapshot?.rootDir &&
    fs.existsSync(snapshot.rootDir)
  ) {
    try {
      finalSuggestion = await verifyAndRefineUnitTestDraft({
        rootDir: snapshot.rootDir,
        snapshot,
        suggestion: primarySuggestion,
        sourceCode: effectiveSourceCode,
        selectedAiModel,
        maxPasses: 2,
      });
    } catch (verifyDraftErr) {
      console.warn(
        `[generateAiUnitTestSuite] Draft verification warning for ${cleanSourceFile}:`,
        verifyDraftErr?.message,
      );
    }
  }
  const finalResolvedCode =
    finalSuggestion.fullUpdatedContent ||
    finalSuggestion.suggestedTestCode ||
    resolvedTestCode;

  // Full mode must not publish a draft that failed its isolated execution.
  // Fast mode deliberately does not execute Jest/Vitest here; its draft is
  // retained for the user's explicit Run Draft Preview action.
  if (
    validationMode === "full" &&
    !skipVerification &&
    finalSuggestion.validation &&
    ["NEEDS_REVIEW", "UNVERIFIED"].includes(
      String(finalSuggestion.validation.status || "").toUpperCase(),
    )
  ) {
    const validationMessage =
      finalSuggestion.validation.message ||
      `Draft execution failed for ${cleanTargetTest}.`;
    throw Object.assign(
      new Error(`Generated unit test draft is not runnable: ${validationMessage}`),
      {
        code: "UNIT_TEST_DRAFT_NOT_RUNNABLE",
        filePath: cleanTargetTest,
        validation: finalSuggestion.validation,
      },
    );
  }

  // Normalization, import rebasing, mock hoisting, and deduplication all
  // happen after the first AI parse. The exact content returned to the UI must
  // be parsed again before it can become a runnable draft.
  if (finalResolvedCode.trim()) {
    const finalSyntaxCheck = parseJavaScriptCode(finalResolvedCode, {
      filePath: cleanTargetTest,
    });
    if (!finalSyntaxCheck.success) {
      throw Object.assign(
        new Error(
          `Generated unit test draft failed final syntax validation: ${finalSyntaxCheck.error || "Invalid test syntax"}`,
        ),
        { code: "INVALID_GENERATED_TEST_SYNTAX", filePath: cleanTargetTest },
      );
    }
  }

  const { suggestions: _omittedNestedSuggestions, ...cleanFinalSuggestion } =
    finalSuggestion || {};
  return {
    ...cleanFinalSuggestion,
    targetPolicy,
    testCode: finalResolvedCode,
    targetSourceFile: cleanSourceFile,
    targetTestFile: cleanTargetTest,
    scenarioMatrix,
    suggestions: [cleanFinalSuggestion],
    telemetry: cleanFinalSuggestion.telemetry || primarySuggestion.telemetry,
  };
};

const rootRunnerLocks = new Map();
const withRootRunnerLock = async (rootDir, taskFn) => {
  const key = path.resolve(String(rootDir || "default")).toLowerCase();
  const prev = rootRunnerLocks.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  rootRunnerLocks.set(
    key,
    prev.then(
      () => current,
      () => current,
    ),
  );
  await prev;
  try {
    return await taskFn();
  } finally {
    release();
    if (rootRunnerLocks.get(key) === current) {
      rootRunnerLocks.delete(key);
    }
  }
};

/**
 * Executes a single generated unit test draft in isolation (`materializeDraftTestsForRun` ->
 * Jest/Vitest -> `restoreDraftTestsForRun`), measures real passing tests & business function
 * coverage, and performs up to 2 targeted AI repair/gap-fill passes toward 100% pass & coverage.
 */
export const verifyAndRefineUnitTestDraft = async ({
  rootDir,
  snapshot,
  suggestion,
  sourceCode = "",
  selectedAiModel = null,
  maxPasses = 2,
  forceVerifyInTests = false,
  runEvaluator = null,
  generateTextFn = null,
} = {}) => {
  if (!suggestion || suggestion.isFullyCovered) return suggestion;
  const cleanSource = String(
    suggestion.sourceFile || suggestion.targetSourceFile || "",
  )
    .replace(/\\/g, "/")
    .replace(/^\/+/, "");
  const cleanTestFile = String(
    suggestion.testFile || suggestion.targetTestFile || "",
  )
    .replace(/\\/g, "/")
    .replace(/^\/+/, "");
  const initialCode = String(
    suggestion.fullUpdatedContent ||
      suggestion.suggestedTestCode ||
      suggestion.generatedCode ||
      suggestion.testCode ||
      "",
  );
  if (!cleanSource || !cleanTestFile || !initialCode.trim()) return suggestion;

  if (!runEvaluator) {
    if (process.env.JEST_WORKER_ID && !forceVerifyInTests) return suggestion;
    if (!rootDir || !fs.existsSync(rootDir)) return suggestion;
    const hasManifestOrModules =
      fs.existsSync(path.join(rootDir, "package.json")) ||
      fs.existsSync(path.join(rootDir, "node_modules")) ||
      fs.existsSync(path.join(rootDir, "server", "node_modules"));
    if (!hasManifestOrModules) return suggestion;
  }

  const framework = suggestion.framework === "vitest" ? "vitest" : "jest";
  const effectiveSource =
    sourceCode ||
    (rootDir && fs.existsSync(path.join(rootDir, cleanSource))
      ? fs.readFileSync(path.join(rootDir, cleanSource), "utf8")
      : "");
  const projectUsesEsm = Boolean(
    (rootDir && isProjectEsm(rootDir, cleanSource)) ||
    /^\s*(?:import|export)\s+/m.test(effectiveSource),
  );
  const existingUserTitles = new Set(
    extractUnitTestBlocks(suggestion.originalCode || "").map((b) =>
      String(b.title || "")
        .trim()
        .toLowerCase(),
    ),
  );

  const defaultEvaluateCandidate = async (candidateCode) => {
    return withRootRunnerLock(rootDir, async () => {
      const verifyId = `draft-verify-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const relCovDir = `.covai-temp/${verifyId}`;
      const absCovDir = path.join(rootDir, ".covai-temp", verifyId);
      let draftState = null;
      try {
        const { runJestCoverage, materializeDraftTestsForRun } =
          await import("./runTestsJob.service.js");
        const { parseJestResults, parseVitestResults } =
          await import("./testResultParser.service.js");

        draftState = materializeDraftTestsForRun(rootDir, [
          {
            sourceFile: cleanSource,
            testFile: cleanTestFile,
            framework,
            code: candidateCode,
          },
        ]);

        let parsedRun = null;
        let rawRunRes = null;
        if (framework === "vitest") {
          const { runVitestCoverage } =
            await import("./vitestRunner.service.js");
          rawRunRes = await runVitestCoverage(
            `verify-${verifyId}`,
            rootDir,
            snapshot?.vitestCommand,
            [cleanTestFile],
            {
              coverageDir: relCovDir,
              targetSourceFiles: [cleanSource],
              useHermeticMock: true,
            },
          );
          parsedRun = parseVitestResults(absCovDir, { rootDir });
        } else {
          rawRunRes = await runJestCoverage(
            `verify-${verifyId}`,
            rootDir,
            null,
            [cleanTestFile],
            snapshot?.jestCommand,
            {
              coverageDir: relCovDir,
              targetSourceFiles: [cleanSource],
              useHermeticMock: true,
            },
          );
          parsedRun = parseJestResults(absCovDir, { rootDir });
        }

        const sumPath = [
          path.join(absCovDir, "coverage-summary.json"),
          path.join(absCovDir, "jest-coverage-summary.json"),
          path.join(absCovDir, "vitest-coverage-summary.json"),
        ].find((p) => fs.existsSync(p));
        const finalPath = [
          path.join(absCovDir, "coverage-final.json"),
          path.join(absCovDir, "jest-coverage-final.json"),
          path.join(absCovDir, "vitest-coverage-final.json"),
        ].find((p) => fs.existsSync(p));

        const normTarget = cleanSource.toLowerCase();
        const matchEntry = (obj) => {
          if (!obj || typeof obj !== "object") return null;
          for (const [k, v] of Object.entries(obj)) {
            if (k === "total") continue;
            const normK = k.replace(/\\/g, "/").toLowerCase();
            if (
              normK === normTarget ||
              normK.endsWith("/" + normTarget) ||
              normTarget.endsWith("/" + normK)
            ) {
              return v;
            }
          }
          return null;
        };

        const sumJson = sumPath
          ? JSON.parse(fs.readFileSync(sumPath, "utf8"))
          : null;
        const finalJson = finalPath
          ? JSON.parse(fs.readFileSync(finalPath, "utf8"))
          : null;
        const sumEntry = matchEntry(sumJson);
        const finalEntry = matchEntry(finalJson);

        const uncoveredFns = [];
        const uncoveredLinesSet = new Set();
        const uncoveredBranchLines = new Set();
        if (finalEntry) {
          for (const [fnId, fnMeta] of Object.entries(finalEntry.fnMap || {})) {
            const hits = Number(finalEntry.f?.[fnId] || 0);
            const fnName = String(fnMeta?.name || "").trim();
            if (
              hits === 0 &&
              fnName &&
              !isTrivialCallbackFunctionName(fnName)
            ) {
              uncoveredFns.push({
                name: fnName,
                line:
                  fnMeta?.decl?.start?.line ||
                  fnMeta?.loc?.start?.line ||
                  fnMeta?.line ||
                  1,
              });
            }
          }
          for (const [sId, loc] of Object.entries(
            finalEntry.statementMap || {},
          )) {
            if (Number(finalEntry.s?.[sId] || 0) === 0 && loc?.start?.line) {
              uncoveredLinesSet.add(loc.start.line);
            }
          }
          for (const [bId, bMeta] of Object.entries(
            finalEntry.branchMap || {},
          )) {
            const arr = finalEntry.b?.[bId] || [];
            if (Array.isArray(arr) && arr.some((h) => Number(h || 0) === 0)) {
              const bLine = bMeta?.line || bMeta?.loc?.start?.line;
              if (bLine) uncoveredBranchLines.add(bLine);
            }
          }
        }

        const scenarios = Array.isArray(parsedRun?.scenarios)
          ? parsedRun.scenarios
          : [];
        const failedScenarios = scenarios
          .filter(
            (s) =>
              String(s?.status || "").toLowerCase() === "failed" ||
              s?.isSuiteLevelFailure,
          )
          .map((s) => ({
            title: s.title || s.suiteName || cleanTestFile,
            error: Array.isArray(s.failureMessages)
              ? s.failureMessages.join("\n").slice(0, 1200)
              : "",
          }));
        const passedTests = Number(parsedRun?.passedTests || 0);
        let failedTests = Number(
          parsedRun?.failedTests || failedScenarios.length || 0,
        );
        if (
          failedScenarios.length === 0 &&
          (passedTests === 0 ||
            (rawRunRes?.exitCode != null && rawRunRes.exitCode !== 0))
        ) {
          const rawErrLog = String(
            rawRunRes?.stderr || rawRunRes?.stdout || parsedRun?.rawError || "",
          ).trim();
          if (rawErrLog) {
            failedScenarios.push({
              title: `${cleanTestFile} (Suite Load / Import Crash)`,
              error: rawErrLog.slice(0, 1800),
            });
            failedTests = Math.max(1, failedTests);
          }
        }
        const linesPct = Number(sumEntry?.lines?.pct ?? 0);
        const branchesPct = Number(sumEntry?.branches?.pct ?? 0);
        const funcsPct = Number(sumEntry?.functions?.pct ?? 0);
        const stmtsPct = Number(sumEntry?.statements?.pct ?? 0);

        return {
          passedTests,
          failedTests,
          failedScenarios,
          linesPct,
          branchesPct,
          funcsPct,
          stmtsPct,
          uncoveredFns,
          uncoveredLines: Array.from(uncoveredLinesSet).sort((a, b) => a - b),
          uncoveredBranchLines: Array.from(uncoveredBranchLines).sort(
            (a, b) => a - b,
          ),
        };
      } finally {
        if (draftState) {
          try {
            const { restoreDraftTestsForRun } =
              await import("./runTestsJob.service.js");
            restoreDraftTestsForRun(draftState);
          } catch {}
        }
        try {
          if (fs.existsSync(absCovDir))
            fs.rmSync(absCovDir, { recursive: true, force: true });
        } catch {}
      }
    });
  };

  const evaluateFn = runEvaluator || defaultEvaluateCandidate;
  const scoreEval = (ev) => {
    if (!ev) return -1;
    const passBonus =
      ev.failedTests === 0 && ev.passedTests > 0
        ? 100000
        : ev.passedTests * 25 - ev.failedTests * 200;
    return (
      passBonus +
      ev.funcsPct * 3 +
      ev.linesPct * 2 +
      ev.branchesPct * 2 +
      ev.stmtsPct
    );
  };

  let bestCode = initialCode;
  let bestEval = null;
  try {
    bestEval = await evaluateFn(bestCode);
  } catch (evalErr) {
    console.warn(
      `[verifyAndRefineUnitTestDraft] Initial evaluation skipped for ${cleanSource}:`,
      evalErr.message,
    );
    return {
      ...suggestion,
      validation: {
        ...(suggestion.validation || {}),
        status: "NEEDS_REVIEW",
        validationState: "UNVERIFIED",
        message: `Draft execution could not be verified: ${evalErr.message}`,
      },
    };
  }

  const aiCall = generateTextFn || generateText;
  for (let pass = 1; pass <= maxPasses; pass++) {
    const needsPassFix = bestEval.failedTests > 0 || bestEval.passedTests === 0;
    const needsCovFill =
      bestEval.uncoveredFns.length > 0 ||
      bestEval.linesPct < 100 ||
      bestEval.branchesPct < 100 ||
      bestEval.funcsPct < 100 ||
      bestEval.stmtsPct < 100;
    if (!needsPassFix && !needsCovFill) break;

    const refinePrompt = [
      `Refine the ${framework.toUpperCase()} unit test file "${cleanTestFile}" for "${cleanSource}" so 100% of tests PASS and coverage reaches 100% across Functions, Lines, Branches, and Statements.`,
      `CURRENT MEASURED RESULTS: Passed=${bestEval.passedTests}, Failed=${bestEval.failedTests}, Lines=${bestEval.linesPct}%, Functions=${bestEval.funcsPct}%, Branches=${bestEval.branchesPct}%, Statements=${bestEval.stmtsPct}%.`,
      bestEval.failedScenarios.length > 0
        ? `FAILING TESTS TO FIX (MUST ALL PASS):\n${bestEval.failedScenarios
            .slice(0, 10)
            .map((f, i) => `${i + 1}. "${f.title}"\nError: ${f.error}`)
            .join("\n")}`
        : "All existing tests currently pass — preserve every passing test intact.",
      bestEval.uncoveredFns.length > 0
        ? `STILL UNCOVERED BUSINESS FUNCTIONS (0 hits — MUST add/update dedicated "[fnName] ..." tests to invoke every one):\n${bestEval.uncoveredFns
            .slice(0, 25)
            .map((fn) => `- ${fn.name}() at line ${fn.line}`)
            .join("\n")}`
        : "",
      bestEval.uncoveredLines.length > 0
        ? `STILL UNCOVERED SOURCE LINES: ${bestEval.uncoveredLines.slice(0, 40).join(", ")}`
        : "",
      bestEval.uncoveredBranchLines.length > 0
        ? `STILL UNCOVERED BRANCH LINES: ${bestEval.uncoveredBranchLines.slice(0, 30).join(", ")}`
        : "",
      effectiveSource
        ? `SOURCE CODE (${cleanSource}):\n\`\`\`javascript\n${escapePromptCode(effectiveSource, 14000)}\n\`\`\``
        : "",
      `CURRENT TEST CODE (${cleanTestFile}):\n\`\`\`javascript\n${escapePromptCode(bestCode, 14000)}\n\`\`\``,
      `REQUIREMENTS:`,
      `- Preserve existing passing tests cleanly.`,
      `- Fix every failing assertion or mock mismatch by tracing actual source behavior (NEVER invent speculative .toThrow() where errors are caught).`,
      `- Cover EVERY remaining uncovered function and branch listed above.`,
      `- Return strictly valid JSON: { "explanation": "...", "suggestedTestCode": "<the complete test file, once>" }`,
    ]
      .filter(Boolean)
      .join("\n\n");

    try {
      const rawResp = await aiCall(refinePrompt, selectedAiModel, {
        requestTimeoutMs: positiveTimeout(
          UNIT_TEST_FULL_AI_REQUEST_TIMEOUT_MS,
          60000,
        ),
        totalTimeoutMs: positiveTimeout(
          UNIT_TEST_FULL_AI_TOTAL_TIMEOUT_MS,
          300000,
        ),
        maxAttempts: 1,
        requestProfile: "unit-full",
        providerSlotBudget: 8,
        maxOpenAiSlots: 6,
        maxOutputTokens: 8192,
      });
      const respText =
        typeof rawResp === "object" && rawResp?.text !== undefined
          ? rawResp.text
          : rawResp;
      const parsed = parseAndSanitizeAiTestResponse({
        rawResponse: respText,
        framework,
        cleanSource,
        sourceCode: effectiveSource,
        rootDir: rootDir || "",
        targetTestFile: cleanTestFile,
        isEsm: projectUsesEsm,
      });
      if (!parsed.success || !parsed.parsed) continue;
      let candidate = normalizeTestFrameworkCode(
        parsed.parsed.fullUpdatedContent ||
          parsed.parsed.suggestedTestCode ||
          "",
        { framework, filePath: cleanTestFile },
      );
      candidate = rebaseGeneratedTestModulePaths(candidate, {
        rootDir: rootDir || "",
        testFile: cleanTestFile,
        sourceFile: cleanSource,
      });
      candidate = repairLocalSpecifiers(candidate, {
        rootDir: rootDir || "",
        testFile: cleanTestFile,
        sourceFile: cleanSource,
      });
      if (projectUsesEsm && framework === "jest") {
        candidate = convertJestMocksAndStaticImportsToEsm(candidate, {
          testFilePath: cleanTestFile,
          sourceCode: effectiveSource
            ? [{ path: cleanSource, content: effectiveSource }]
            : [],
          rootDir: rootDir || "",
          targetSourceFile: cleanSource,
        });
      }
      if (
        !candidate.trim() ||
        !parseJavaScriptCode(candidate, { filePath: cleanTestFile }).success
      ) {
        continue;
      }

      const nextEval = await evaluateFn(candidate);
      const isStrictImprovement =
        nextEval.failedTests < bestEval.failedTests ||
        (nextEval.failedTests === bestEval.failedTests &&
          scoreEval(nextEval) > scoreEval(bestEval));
      if (isStrictImprovement) {
        bestCode = candidate;
        bestEval = nextEval;
      }
    } catch (refineErr) {
      console.warn(
        `[verifyAndRefineUnitTestDraft] Pass ${pass} warning for ${cleanSource}:`,
        refineErr.message,
      );
      break;
    }
  }

  const nextTestCases = extractUnitTestBlocks(bestCode)
    .filter(
      (b) =>
        !existingUserTitles.has(
          String(b.title || "")
            .trim()
            .toLowerCase(),
        ),
    )
    .map((b) => {
      const def = classifyUnitTestCase({ title: b.title });
      return {
        title: b.title,
        caseKey: def.key,
        caseLabel: def.label,
        category: def.category,
        code: b.code,
        startLine: b.startLine,
        endLine: b.endLine,
        origin: "AI_DRAFT",
      };
    });

  return {
    ...suggestion,
    generatedCode: bestCode,
    suggestedTestCode: bestCode,
    testCode: bestCode,
    fullUpdatedContent: bestCode,
    ...(nextTestCases.length > 0 ? { testCases: nextTestCases } : {}),
    validation: {
      ...(suggestion.validation || {}),
      status:
        bestEval.failedTests === 0 && bestEval.passedTests > 0
          ? "VERIFIED_DRAFT"
          : "NEEDS_REVIEW",
      coverageGoalStatus:
        bestEval.failedTests === 0 &&
        bestEval.passedTests > 0 &&
        bestEval.linesPct >= 100 &&
        bestEval.funcsPct >= 100 &&
        bestEval.branchesPct >= 100 &&
        bestEval.stmtsPct >= 100
          ? "MET"
          : "PARTIAL",
      passedTests: bestEval.passedTests,
      failedTests: bestEval.failedTests,
      linesPct: bestEval.linesPct,
      branchesPct: bestEval.branchesPct,
      funcsPct: bestEval.funcsPct,
      stmtsPct: bestEval.stmtsPct,
      uncoveredFunctions: bestEval.uncoveredFns.map((f) => f.name),
    },
  };
};
