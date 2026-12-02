import { join } from "node:path";
import { Writable } from "node:stream";
import { jest, test, expect } from "@jest/globals";
import { parseLcovFile } from "../../../server/src/services/lcovParser.service.js";
import { aggregateCoverageReports } from "../../../server/src/services/coverageAggregator.service.js";
import { parseCoverageSummary } from "../../../server/src/services/coverageSummaryParser.service.js";
import { parseCoverageFinal } from "../../../server/src/services/coverageFinalParser.service.js";
import { withFiles } from "./temp-fixtures.mjs";

test("TC_COV_04 rejects a directory containing only XML reports", () => withFiles({
  "cobertura-coverage.xml": '<coverage line-rate="0.8"/>',
  "jacoco.xml": '<report name="demo"/>',
}, async (root) => {
  await expect(aggregateCoverageReports(root, "s1")).rejects.toHaveProperty(
    "message", "No coverage files found in project.",
  );
}));

test("TC_COV_05 parses zero, complete, and empty LCOV line coverage", () => withFiles({
  "lcov.info": [
    "SF:src/none.js", "LF:10", "LH:0", "end_of_record",
    "SF:src/full.js", "LF:5", "LH:5", "end_of_record",
    "SF:src/empty.js", "LF:0", "LH:0", "end_of_record", "",
  ].join("\n"),
}, (root) => {
  const { files } = parseLcovFile(join(root, "lcov.info"));
  for (const [path, pct] of [["src/none.js", 0], ["src/full.js", 100], ["src/empty.js", 100]]) {
    expect(files[path].lines.pct).toBe(pct);
  }
}));

test("TC_COV_09 returns HTTP 422 parse errors for truncated reports", () => withFiles({
  "coverage-summary.json": "{",
  "coverage-final.json": "{",
}, async (root) => {
  for (const [parse, message] of [
    [parseCoverageSummary, /^Unable to parse coverage-summary\.json: /],
    [parseCoverageFinal, /^Failed to parse coverage-final\.json: /],
  ]) {
    await expect(parse(root, "s1")).rejects.toMatchObject({
      statusCode: 422, message: expect.stringMatching(message),
    });
  }
}));

test("TC_COV_11 writes coverage artifacts under the snapshot prefix", () => withFiles({
  "coverage-summary.json": "{}",
  "coverage-final.json": "{}",
  "lcov.info": "SF:src/calc.js",
}, async (root) => {
  const file = jest.fn(() => ({
    createWriteStream: () => new Writable({ write(_chunk, _encoding, done) { done(); } }),
  }));
  jest.unstable_mockModule("../../../server/src/config/firebase.js", () => ({
    getBucket: () => ({ file }),
  }));
  const { storeCoverageOutputs } = await import("../../../server/src/services/coverageStorage.service.js");
  await storeCoverageOutputs("s1", "p1", root);
  const prefix = "projects/p1/snapshots/s1/coverage/";
  expect(file.mock.calls.map(([destination]) => destination).sort()).toEqual(
    ["coverage-final.json", "coverage-summary.json", "lcov.info"].map((name) => prefix + name),
  );
}));
