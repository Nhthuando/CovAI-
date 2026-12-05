import { jest, test, expect } from "@jest/globals";
import { parseJavaScriptCode } from "../../../server/src/services/babelParser.service.js";
import { buildCFG } from "../../../server/src/services/cfgBuilder.service.js";
import { calculateComplexityFromAst } from "../../../server/src/services/cyclomaticCalculator.service.js";
import { ServiceError } from "../../../server/src/utils/serviceError.js";

function functionNode(source) {
  return parseJavaScriptCode(source).ast.program.body[0];
}

function graph(source) {
  return buildCFG(functionNode(source)).graphJson;
}

test("TC_CFG_01 connects the entry, statement, and return in order", () => {
  const { nodes, edges } = graph("function sum(a, b) {\n  const res = a + b;\n  return res;\n}");
  const expectedNodes = [["start", "start", 1], ["stmt_1", "statement", 2], ["return_2", "return", 3]];
  for (const [id, type, line] of expectedNodes) {
    expect(nodes).toContainEqual(expect.objectContaining({ id, type, line }));
  }
  expect(edges).toContainEqual({ from: "start", to: "stmt_1", label: null });
  expect(edges).toContainEqual({ from: "stmt_1", to: "return_2", label: null });
});

test("TC_CFG_02 connects both branches of an if to separate returns", () => {
  const { nodes, edges } = graph("function abs(n) { if (n < 0) { return -n; } else { return n; } }");
  expect(nodes).toContainEqual(expect.objectContaining({ id: "if_1", type: "condition" }));
  expect(edges).toContainEqual(expect.objectContaining({ from: "start", to: "if_1" }));
  const returns = nodes.filter(({ type }) => type === "return").map(({ id }) => id);
  expect(returns).toHaveLength(2);
  expect(edges.filter(({ from }) => from === "if_1").map(({ to }) => to).sort())
    .toEqual(returns.sort());
});

test("TC_CFG_03 links each loop body back to its condition", () => {
  for (const loop of [
    "for(let i=0;i<2;i++){log(i);}", "for(const k in obj){log(k);}",
    "for(const x of arr){log(x);}", "while(more){log(1);}", "do{log(1);}while(more);",
  ]) {
    expect(graph(`function iterate(obj, arr, more) { ${loop} }`).edges)
      .toContainEqual({ from: "stmt_3", to: "loop_1", label: "next" });
  }
});

test("TC_CFG_04 links switch conditions, matched cases, and default", () => {
  const { nodes, edges } = graph("function role(r) { switch(r) { case 'A': return 1; case 'B': return 2; default: return 0; } }");
  for (const id of ["switch_1", "case_4", "case_6"]) {
    expect(nodes).toContainEqual(expect.objectContaining({ id, type: "condition" }));
  }
  for (const [from, to, label] of [
    ["switch_1", "case_4", null], ["case_4", "case_6", null],
    ["case_4", "case_body_3", "match"], ["case_6", "case_body_5", "match"],
    ["case_6", "case_body_7", "default"],
  ]) {
    expect(edges).toContainEqual({ from, to, label });
  }
});

test("TC_CFG_05 joins try and catch paths before finally", () => {
  const { edges } = graph("function safeRun() { try { work(); } catch (e) { fail(); } finally { cleanup(); } }");
  for (const [from, to] of [["stmt_2", "join_5"], ["stmt_4", "join_5"], ["join_5", "finally_6"]]) {
    expect(edges).toContainEqual(expect.objectContaining({ from, to }));
  }
});

test("TC_CFG_06 rejects invalid AST inputs with ServiceError 400", () => {
  for (const input of [null, "invalid", undefined]) {
    expect(() => buildCFG(input)).toThrow(expect.objectContaining({
      constructor: ServiceError, statusCode: 400, message: "Invalid AST node",
    }));
  }
});

test("TC_CFG_08 defaults linear and null input to complexity one", () => {
  for (const ast of [functionNode("function add(a, b) { return a + b; }"), null]) {
    expect(calculateComplexityFromAst(ast)).toEqual({ value: 1, decisionPoints: 0 });
  }
});

test("TC_CFG_09 counts branching statements and catch clauses", () => {
  const ast = functionNode("function f(a) { if(a) {} for(let i=0;i<2;i++){} while(false){} const x = a ? 1 : 2; try{}catch(e){} }");
  expect(calculateComplexityFromAst(ast)).toEqual({ value: 6, decisionPoints: 5 });
});

test("TC_CFG_10 counts explicit switch cases", () => {
  const ast = functionNode("function f(x) { switch(x) { case 1: break; case 2: break; case 3: break; default: break; } }");
  expect(calculateComplexityFromAst(ast)).toEqual({ value: 4, decisionPoints: 3 });
});

test("TC_CFG_11 counts all three short-circuit operators", () => {
  const ast = functionNode("function auth(u, cfg) { return (u && u.active) || (cfg ?? false); }");
  expect(calculateComplexityFromAst(ast)).toEqual({ value: 4, decisionPoints: 3 });
});

test("TC_CFG_12 ignores metadata and handles a circular parent", () => {
  const ast = functionNode("function f() { return 1; }");
  for (const key of ["loc", "leadingComments", "trailingComments", "innerComments", "extra"]) {
    ast.body[key] = { type: "IfStatement" };
  }
  ast.body.parent = ast.body;
  expect(calculateComplexityFromAst(ast)).toEqual({ value: 1, decisionPoints: 0 });
});

test("TC_CFG_23 excludes decisions from nested functions", () => {
  const ast = functionNode("function outer(x) { function inner(y) { if (y) return 1; } return x ? 1 : 0; }");
  expect(calculateComplexityFromAst(ast)).toEqual({ value: 2, decisionPoints: 1 });
});
