import fs from "fs";
import path from "path";
import traversePkg from "@babel/traverse";
import { parseJavaScriptCode } from "./babelParser.service.js";

const traverse = traversePkg.default || traversePkg;
const MOCK_CONTROL = /^mock(?:Return|Resolved|Rejected|Implementation|Reset|Clear|Restore)/;

/** Maps every top-level import/require binding to where it comes from. */
const collectBindings = (ast) => {
  const bindings = new Map();
  for (const node of ast.program.body) {
    if (node.type === "ImportDeclaration") {
      for (const spec of node.specifiers) {
        const imported =
          spec.type === "ImportSpecifier"
            ? spec.imported.name || spec.imported.value
            : spec.type === "ImportDefaultSpecifier"
              ? "default"
              : "*";
        bindings.set(spec.local.name, { source: node.source.value, imported });
      }
    }
    if (node.type !== "VariableDeclaration") continue;
    for (const { id, init } of node.declarations) {
      const source = init?.type === "CallExpression" && init.callee.name === "require" && init.arguments[0]?.value;
      if (typeof source !== "string") continue;
      if (id.type === "Identifier") bindings.set(id.name, { source, imported: "*" });
      if (id.type !== "ObjectPattern") continue;
      for (const prop of id.properties) {
        if (prop.type === "ObjectProperty" && prop.value.type === "Identifier" && prop.key.type === "Identifier")
          bindings.set(prop.value.name, { source, imported: prop.key.name });
      }
    }
  }
  return bindings;
};

const stripExtension = (file) => file.replace(/\.[cm]?[jt]sx?$/, "");

/**
 * Adds what a generated Jest (CommonJS/Babel) suite uses but forgot to set up:
 * - a require for a name the source file itself imports (e.g. `z` from zod);
 * - a mock for a local function the suite controls with `fn.mockReturnValue(...)`, keeping the module's other exports;
 * - the load of a mocked "@prisma/client" whose factory creates `globalThis.__mockPrisma`.
 * Assertions and existing mocks are never changed.
 */
export function completeGeneratedTestMocks(code, { rootDir, testFile, sourceFile, sourceCode, framework = "jest", isNativeEsm = false } = {}) {
  if (!code || framework !== "jest" || isNativeEsm || !rootDir || !testFile || !sourceFile) return code;
  const parsed = parseJavaScriptCode(code, { filePath: testFile });
  if (!parsed.success) return code;

  const testDir = path.dirname(path.resolve(rootDir, testFile));
  const sourcePath = path.resolve(rootDir, sourceFile);
  const sourceDir = path.dirname(sourcePath);
  const moduleId = (specifier, dir) =>
    specifier.startsWith(".") ? stripExtension(path.resolve(dir, specifier)) : specifier;
  const fromTest = (specifier) => {
    if (!specifier.startsWith(".")) return specifier;
    const relative = path.relative(testDir, path.resolve(sourceDir, specifier)).split(path.sep).join("/");
    return relative.startsWith(".") ? relative : `./${relative}`;
  };

  const testBindings = collectBindings(parsed.ast);
  const mockedModules = new Set();
  const controlled = new Map();
  let undeclared = [];
  let usesSharedPrisma = false;
  let definesSharedPrisma = false;
  traverse(parsed.ast, {
    Program(scopePath) {
      undeclared = Object.keys(scopePath.scope.globals);
    },
    CallExpression(callPath) {
      const { callee, arguments: args } = callPath.node;
      if (callee.type !== "MemberExpression" || callee.object.type !== "Identifier") return;
      if (callee.object.name === "jest" && /^(?:mock|doMock|setMock)$/.test(callee.property.name) && args[0]?.value)
        mockedModules.add(moduleId(args[0].value, testDir));
      const binding = testBindings.get(callee.object.name);
      if (MOCK_CONTROL.test(callee.property.name || "") && binding?.source.startsWith(".") && binding.imported !== "*")
        controlled.set(callee.object.name, binding);
    },
    MemberExpression(memberPath) {
      if (memberPath.node.property.name !== "__mockPrisma") return;
      const insideFactory = memberPath.findParent(
        (parent) => parent.isCallExpression() && parent.node.callee.property?.name === "mock",
      );
      if (insideFactory) definesSharedPrisma = true;
      else usesSharedPrisma = true;
    },
  });

  const mocks = [];
  const loads = [];
  const bySource = new Map();
  for (const binding of controlled.values()) {
    const id = moduleId(binding.source, testDir);
    if (mockedModules.has(id) || id === stripExtension(sourcePath)) continue;
    bySource.set(binding.source, [...(bySource.get(binding.source) || []), binding.imported]);
  }
  for (const [source, names] of bySource) {
    mocks.push(
      `jest.mock('${source}', () => {\n  const actual = jest.requireActual('${source}');\n  return { ...actual, ${[...new Set(names)]
        .map((name) => `${name}: jest.fn(actual.${name})`)
        .join(", ")} };\n});`,
    );
  }

  if (undeclared.length) {
    const source = sourceCode ?? (fs.existsSync(sourcePath) ? fs.readFileSync(sourcePath, "utf8") : "");
    const parsedSource = source ? parseJavaScriptCode(source, { filePath: sourceFile }) : { success: false };
    const sourceBindings = parsedSource.success ? collectBindings(parsedSource.ast) : new Map();
    for (const name of undeclared) {
      const binding = sourceBindings.get(name);
      if (!binding) continue;
      const target = `require('${fromTest(binding.source)}')`;
      if (binding.imported === "*") loads.push(`const ${name} = ${target};`);
      else if (binding.imported === "default") loads.push(`const ${name} = ${target}.default || ${target};`);
      else loads.push(`const { ${binding.imported === name ? name : `${binding.imported}: ${name}`} } = ${target};`);
    }
  }
  const loadsPrisma = [...testBindings.values()].some((binding) => binding.source === "@prisma/client");
  if (usesSharedPrisma && definesSharedPrisma && !loadsPrisma && !/^require\(['"]@prisma\/client['"]\);/m.test(code))
    loads.push("require('@prisma/client'); // creates globalThis.__mockPrisma");

  if (!mocks.length && !loads.length) return code;
  // Jest hoists mocks, so they go first; the loads have to come after every directive and mock factory.
  const body = parsed.ast.program.body;
  const lastMock = [...body].reverse().find(
    (node) => node.type === "ExpressionStatement" && node.expression.callee?.object?.name === "jest",
  );
  const firstTest = body.find(
    (node) => node.type === "ExpressionStatement" && /^(?:describe|test|it|beforeEach|beforeAll|afterEach|afterAll)$/.test(node.expression.callee?.name || ""),
  );
  const at = lastMock && (!firstTest || lastMock.end < firstTest.start) ? lastMock.end : body[0]?.start ?? 0;
  return `${code.slice(0, at)}\n${[...mocks, ...loads].join("\n")}\n${code.slice(at)}`;
}
