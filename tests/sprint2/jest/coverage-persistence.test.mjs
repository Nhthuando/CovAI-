import { jest, test, expect } from "@jest/globals";
import { withFiles } from "./temp-fixtures.mjs";

const upsertSummary = jest.fn();
jest.unstable_mockModule("../../../server/src/config/prisma.js", () => ({
  default: {
    coverageSummary: { upsert: upsertSummary },
    coverageFile: { createMany: jest.fn(), deleteMany: jest.fn(), upsert: jest.fn() },
  },
}));

const { parseCoverageSummary } = await import("../../../server/src/services/coverageSummaryParser.service.js");
const { aggregateCoverageReports } = await import("../../../server/src/services/coverageAggregator.service.js");

function expectSummary(metrics) {
  expect(upsertSummary).toHaveBeenCalledTimes(1);
  expect(upsertSummary).toHaveBeenCalledWith({
    where: { snapshotId: "s1" },
    create: expect.objectContaining({ snapshotId: "s1", ...metrics }),
    update: expect.objectContaining(metrics),
  });
}

test("TC_COV_01 persists filtered statement coverage rounded to one decimal", () => withFiles({
  "src/calc.js": "export const add = (a, b) => a + b;",
  "coverage-summary.json": JSON.stringify({
    total: {}, "src/calc.js": { statements: { total: 22, covered: 16, pct: 72.73 } },
  }),
}, async (root) => {
  upsertSummary.mockClear();
  await parseCoverageSummary(root, "s1", { filterUnitFiles: true, rootDir: root });
  expectSummary({ stmtsPct: 72.7 });
}));

test("TC_COV_02 aggregates LCOV files into a snapshot summary", () => withFiles({
  "src/calc.js": "export const add = (a, b) => a + b;",
  "src/utils/helper.js": "export const identity = (value) => value;",
  "lcov.info": [
    "SF:src/calc.js", "LF:10", "LH:8", "FNF:2", "FNH:2", "BRF:4", "BRH:3", "end_of_record",
    "SF:src/utils/helper.js", "LF:5", "LH:2", "FNF:1", "FNH:0", "BRF:2", "BRH:1", "end_of_record", "",
  ].join("\n"),
}, async (root) => {
  upsertSummary.mockClear();
  await aggregateCoverageReports(root, "s1");
  expectSummary({ linesPct: 66.7, branchesPct: 66.7, funcsPct: 66.7, stmtsPct: 66.7 });
}));

const zero = { total: 0, covered: 0, pct: 0 };

test("TC_COV_06 persists zero percentages from a total-only Jest report", () => withFiles({
  "coverage-summary.json": JSON.stringify({
    total: { lines: zero, branches: zero, functions: zero, statements: zero },
  }),
}, async (root) => {
  upsertSummary.mockClear();
  await parseCoverageSummary(root, "s1");
  expectSummary({ linesPct: 0, branchesPct: 0, funcsPct: 0, stmtsPct: 0 });
}));
