import test from "node:test";
import assert from "node:assert/strict";
import { measuredCoverage, coverageGoal } from "./systemMeasuredCoverage.js";

test("partial instrumentation never substitutes 100% or certifies the goal", () => {
  const result = measuredCoverage({ linesPct: 100, branchesPct: 0 });
  assert.equal(result.average, null);
  assert.equal(result.breakdown.functions, null);
  assert.equal(result.breakdown.branches, 0);
  assert.equal(measuredCoverage(null).measured, false);
});

test("system code coverage weights tier totals and uses a strict target", () => {
  const result = measuredCoverage({
    tiers: {
      frontend: { counters: {
        lines: { covered: 1, total: 1 }, functions: { covered: 1, total: 1 },
        branches: { covered: 2, total: 2 }, statements: { covered: 10, total: 10 },
      } },
      backend: { counters: { lines: { covered: 7, total: 9 } } },
    },
  });
  assert.equal(result.breakdown.lines, 80);
  assert.equal(result.average, 95);
  assert.match(coverageGoal(result.average), /not yet/);
  assert.equal(coverageGoal(95.1), "Target >95% met");
});

test("an unmeasured tier or zero denominator cannot certify the coverage target", () => {
  const hit = { covered: 1, total: 1 };
  const counters = { lines: hit, functions: hit, statements: hit, branches: hit };
  const tiers = { frontend: { status: "MEASURED", counters }, backend: { status: "INVALID" } };
  assert.equal(measuredCoverage({ tiers }).average, null);
  tiers.backend = { status: "NOT_MEASURED", reasonCodes: ["TIER_NOT_SELECTED"] };
  assert.equal(measuredCoverage({ tiers }).average, 100);
  counters.functions = { covered: 0, total: 0 };
  assert.equal(measuredCoverage({ tiers, functionsPct: 100 }).average, null);
});
