import { join } from "node:path";
import { jest, test, expect } from "@jest/globals";
import { parseJavaScriptCode, parseJavaScriptFile } from "../../../server/src/services/babelParser.service.js";
import { extractFunctions } from "../../../server/src/services/functionExtraction.service.js";
import { analyzeProjectStructure } from "../../../server/src/services/projectStructureAnalyzer.service.js";
import { discoverSnapshotSourceFiles } from "../../../server/src/services/fileDiscovery.service.js";
import { withFiles } from "./temp-fixtures.mjs";

function extract(source, filePath = "types.js") {
  return extractFunctions(parseJavaScriptCode(source, { filePath }).ast, filePath);
}

test("TC_AST_01 parses mixed ESM and CommonJS into a Babel File", () => {
  const { success, ast } = parseJavaScriptCode('import v from "pkg"; const x = v?.name ?? "default"; module.exports.x = x;');
  expect(success).toBe(true);
  expect(ast.type).toBe("File");
  expect(ast.program.body.map(({ type }) => type)).toEqual([
    "ImportDeclaration", "VariableDeclaration", "ExpressionStatement",
  ]);
});

test("TC_AST_02 parses a TypeScript generic arrow", () => {
  const { ast } = parseJavaScriptCode("export const identity = <T>(val: T): T => val;", { filePath: "utils.ts" });
  expect(ast.program.body[0].declaration.declarations[0].init.type).toBe("ArrowFunctionExpression");
});

test("TC_AST_03 parses JSX in JSX, TSX, and JS files", () => {
  for (const filePath of ["App.jsx", "App.tsx", "comp.js"]) {
    const { ast } = parseJavaScriptCode("export const App = () => <div>CovAI</div>;", { filePath });
    expect(ast.program.body[0].declaration.declarations[0].init.body.type).toBe("JSXElement");
  }
});

test("TC_AST_04 parses decorators, private methods, and top-level await", () => {
  const { ast } = parseJavaScriptCode("@Injectable() class Svc { #secret() {} } await init();");
  const [svc, statement] = ast.program.body;
  expect(svc.decorators[0].type).toBe("Decorator");
  expect(svc.body.body[0].type).toBe("ClassPrivateMethod");
  expect(statement.type).toBe("ExpressionStatement");
  expect(statement.expression.type).toBe("AwaitExpression");
});

test("TC_AST_05 fails on unrecoverable syntax", () => {
  expect(parseJavaScriptCode("const = ;")).toMatchObject({ success: false, ast: null });
});

test("TC_AST_06 accepts a recovered AST when enabled", () => {
  const result = parseJavaScriptCode("function validFn() { return 1; }\nlet n = 1;\nlet n = 2;", { allowRecoveredAst: true });
  expect(result.success).toBe(true);
  expect(result.ast.errors.length).toBeGreaterThan(0);
});

test("TC_AST_07 counts three CRLF lines", () => withFiles({
  "temp.js": "function f() {\r\n  return 1;\r\n}",
}, (root) => {
  expect(parseJavaScriptFile(join(root, "temp.js")).lineCount).toBe(3);
}));

test("TC_AST_08 classifies and names supported functions", () => {
  const source = [
    "function decl() {}", "const arrow = () => {};", "const expr = function() {};",
    "class C { m() {} }", "class D { c = () => {}; }", "const o = { om() {} };",
  ].join("\n");
  expect(extract(source).map(({ name, type, isAnonymous }) => [name, type, isAnonymous])).toEqual([
    ["decl", "FunctionDeclaration", false], ["arrow", "ArrowFunctionExpression", false],
    ["expr", "FunctionExpression", false], ["m", "ClassMethod", false],
    ["c", "ArrowFunctionExpression", false], ["om", "ObjectMethod", false],
  ]);
});

test("TC_AST_09 names string, numeric, and computed method keys", () => {
  const methods = extract('const obj = { "hello"() {}, 123() {}, ["save"]() {} };', "keys.js");
  expect(methods).toHaveLength(3);
  expect(methods).toEqual(expect.arrayContaining(["hello", "123", "save"].map((name) =>
    expect.objectContaining({ name, type: "ObjectMethod", isAnonymous: false }),
  )));
});

test("TC_AST_10 extracts async and generator flags", () => {
  const functions = extract("function sync() {}\nasync function fetchUser() {}\nfunction* idGen() {}");
  expect(functions.map(({ async, generator }) => [async, generator])).toEqual([
    [false, false], [true, false], [false, true],
  ]);
});

test("TC_AST_11 extracts default, destructured, and rest parameters", () => {
  expect(extract("function calc(id, limit = 10, { active }, ...tags) {}")[0].parameters)
    .toEqual(["id", "limit", "pattern", "...tags"]);
});

test("TC_AST_12 marks ESM and CommonJS exports", () => {
  const source = "export function a() {} export default () => {} exports.b = () => {}; module.exports.c = function(){}; function helper() {}";
  const functions = extract(source);
  expect(functions).toHaveLength(5);
  expect(functions).toEqual(expect.arrayContaining([
    ...["a", "default export", "b", "c"].map((displayName) =>
      expect.objectContaining({ displayName, exported: true }),
    ),
    expect.objectContaining({ name: "helper", exported: false }),
  ]));
});

test("TC_AST_13 labels contextual callbacks with line numbers", () => {
  const source = [
    "const [cart, setCart] = useState(() => []);", "useEffect(() => {});",
    "items.map(i => i);", "setCart(prev => prev);", "const el = <button onClick={() => {}} />;",
  ].join("\n");
  expect(extract(source, "Comp.jsx").map(({ label }) => label)).toEqual([
    "cart (useState)@L1", "useEffect callback@L2", "items.map callback@L3",
    "setCart updater@L4", "onClick handler@L5",
  ]);
});

test("TC_AST_14 returns outer and nested functions in source order", () => {
  expect(extract("function outer() {\n  function innerA() {}\n  const innerB = () => {};\n}")
    .map(({ name }) => name)).toEqual(["outer", "innerA", "innerB"]);
});

test("TC_AST_15 returns no functions for null and constant-only ASTs", () => {
  for (const ast of [null, parseJavaScriptCode("const PI = 3.14;").ast]) {
    expect(extractFunctions(ast, "constants.js")).toEqual([]);
  }
});

test("TC_AST_16 includes the condition in extracted control flow", () => {
  const [check] = extract("function check(x) { if (x > 0) return true; return false; }");
  expect(check.controlFlow.nodes).toContainEqual(expect.objectContaining({
    id: "if_1", type: "condition", line: 1,
  }));
});

test("TC_AST_17 reports a broken source file as a parse warning", () => withFiles({
  "good.js": "export function ok() {}", "broken.js": "const = ;",
}, (root) => {
  expect(analyzeProjectStructure(root).diagnostics).toContainEqual(expect.objectContaining({
    path: "broken.js", category: "parse", severity: "warning",
  }));
}));

test("TC_AST_20 retains the recovered AST but reports failure by default", () => {
  const { success, ast } = parseJavaScriptCode("let n = 1;\nlet n = 2;");
  expect(success).toBe(false);
  expect(ast.errors.length).toBeGreaterThan(0);
});

test("TC_AST_21 discovers supported sources in relative path order", () => withFiles({
  "app.cjs": "", "src/Panel.TSX": "", "src/start.mjs": "", "README.txt": "", "dist/bundle.js": "",
}, (root) => {
  expect(discoverSnapshotSourceFiles(root).files.map(({ relativePath }) => relativePath))
    .toEqual(["app.cjs", "src/Panel.TSX", "src/start.mjs"]);
}));
