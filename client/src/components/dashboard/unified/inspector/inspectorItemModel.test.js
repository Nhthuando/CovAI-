import test from "node:test";
import assert from "node:assert/strict";
import { resolveInspectorDisplayModel } from "./inspectorItemModel.js";

test("TC_PM_17: preserves portfolio run heading with project name and TEST_EXECUTION", () => {
  const portfolioItem = {
    id: "cmx2ori420001abc",
    runId: "cmx2ori420001abc",
    inspectorType: "run",
    projectName: "checkout-service",
    title: "checkout-service • TEST_EXECUTION",
    type: "TEST_EXECUTION",
    startedAt: "2026-12-05T09:00:00.000Z",
    status: "pass",
  };

  const display = resolveInspectorDisplayModel(portfolioItem);
  assert.equal(display.isRun, true);
  assert.equal(display.title, "checkout-service • TEST_EXECUTION");
  assert.match(display.title, /checkout-service/);
  assert.match(display.title, /TEST_EXECUTION/);
});

test("TC_PM_17: preserves explicit portfolio heading even after fetchedRunDetails merge", () => {
  const portfolioItem = {
    id: "cmx2ori420001abc",
    inspectorType: "run",
    projectName: "checkout-service",
    title: "checkout-service • TEST_EXECUTION",
    type: "TEST_EXECUTION",
    startedAt: "2026-12-05T09:00:00.000Z",
  };
  const fetchedRunDetails = {
    id: "cmx2ori420001abc",
    status: "fail",
    commitSha: "a1b2c3d",
  };

  const display = resolveInspectorDisplayModel({
    ...portfolioItem,
    ...fetchedRunDetails,
  });

  assert.equal(display.title, "checkout-service • TEST_EXECUTION");
  assert.equal(display.status, "fail");
});

test("derives projectName • type for run items without an explicit title", () => {
  const display = resolveInspectorDisplayModel({
    id: "run-1234567890",
    inspectorType: "run",
    projectName: "billing-api",
    type: "TEST_EXECUTION",
    startedAt: "2026-12-05T09:00:00.000Z",
  });

  assert.equal(display.title, "billing-api • TEST_EXECUTION");
});

test("falls back cleanly when a run lacks projectName or when inspecting non-run items", () => {
  const unnamedRun = resolveInspectorDisplayModel({
    id: "cmx2ori420999",
    startedAt: "2026-12-05T09:00:00.000Z",
    type: "unit",
    status: "pass",
  });
  assert.equal(unnamedRun.title, "unit • cmx2ori420");

  const bareRun = resolveInspectorDisplayModel({
    id: "cmx2ori420999",
    inspectorType: "run",
    startedAt: "2026-12-05T09:00:00.000Z",
    status: "pass",
  });
  assert.equal(bareRun.title, "Execution Run cmx2ori420");

  const moduleItem = resolveInspectorDisplayModel({
    moduleName: "src/checkout/cart.js",
    priority: "HIGH",
  });
  assert.equal(moduleItem.isRun, false);
  assert.equal(moduleItem.title, "src/checkout/cart.js");
  assert.equal(moduleItem.status, "fail");
});
