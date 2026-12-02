import { expect, test } from "@jest/globals";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { mockGemini, withWorkspace } from "../../helpers/sprint3-jest.mjs";

mockGemini();
const { resolveAndValidateAiTestPath, saveAiTestsToFilesystem } =
  await import("../../../server/src/services/aiTestStorage.service.js");
const { autoRepairTestSyntaxWithAst, validateGeneratedTestCode } =
  await import("../../../server/src/validators/aiTestCode.validator.js");
const { processAiSuggestions } = await import("../../../server/src/services/aiSuggestionParser.service.js");

function expectServiceError(run, statusCode, message) {
  expect(run).toThrow(expect.objectContaining({ name: "ServiceError", statusCode, message }));
}

test("TC_AIG_02 repairs the app import when saving a generated test", () =>
  withWorkspace({ "src/app.js": "export default function app() {}" }, async (root) => {
    const filePath = "tests/api/app.test.js";
    await saveAiTestsToFilesystem(root, [{ filePath, content: "import app from '../../missing/app.js';" }]);
    expect(await readFile(join(root, filePath), "utf8")).toContain("import app from '../../src/app.js';");
  }));

test("TC_AIG_04 rejects invalid JavaScript syntax", () => {
  expectServiceError(() => validateGeneratedTestCode("test('bad syntax', () => { const x = === ; });"),
    422, expect.stringMatching(/^Generated test code has invalid JS\/TS syntax:/));
});

test("TC_AIG_05 rejects whitespace-only generated code", () => {
  expectServiceError(() => validateGeneratedTestCode(" \t\n"), 422, "Generated test code is empty");
});

test("TC_AIG_06 rejects non-array suggestions and tests", () => {
  for (const [response, field] of [
    ['{"suggestions":"wrong","tests":[]}', "suggestions"],
    ['{"suggestions":[],"tests":123}', "tests"],
  ]) {
    expectServiceError(() => processAiSuggestions(response, "project-a", "snap-a"),
      400, "parsedData." + field + " must be an array");
  }
});

test("TC_AIG_07 rejects forbidden imports, requires, and eval", () => {
  for (const [code, detail] of [
    ["import 'child_process';", "module import: child_process"],
    ["require('node:child_process');", "module require: node:child_process"],
    ["eval('1');", "call: eval()"],
  ]) {
    expectServiceError(() => validateGeneratedTestCode(code), 422, "Generated test code contains forbidden " + detail);
  }
});

test("TC_AIG_08 rejects generated process exit and filesystem removals", () => {
  for (const [code, call] of [
    ["process.exit(1)", "process.exit()"],
    ["fs.rmSync('fixture.txt')", "fs.rmSync()"],
    ["fs.rm('fixture.txt')", "fs.rm()"],
  ]) {
    expectServiceError(() => validateGeneratedTestCode(code), 422, "Generated test code contains forbidden call: " + call);
  }
});

test("TC_AIG_09 rejects escaping, absolute, and reserved generated paths", () => {
  const reserved = "Generated test path uses a reserved workspace location";
  for (const [path, message] of [
    ["../../outside.test.js", "Generated path attempts to escape snapshot root: ../../outside.test.js"],
    ["C:/tmp/outside.test.js", "Generated path must be relative: C:/tmp/outside.test.js"],
    [".git/hooks/check.test.js", reserved], [".env.test.js", reserved], ["node_modules/check.js", reserved],
  ]) {
    expectServiceError(() => resolveAndValidateAiTestPath("C:/tmp/covai-fixture", path), 400, message);
  }
});

test("TC_AIG_10 bounds AST syntax repair to three attempts", () => {
  const result = autoRepairTestSyntaxWithAst("const x = ;;; {{{ @@@", { maxAttempts: 3 });
  expect(result.attempts).toBeLessThanOrEqual(3);
});
