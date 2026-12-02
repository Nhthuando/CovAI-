import { jest, test, expect } from "@jest/globals";
import { diagnoseApiFailureLayer } from "../../../server/src/services/apiCoverageTracer.service.js";

test("TC_INT_PIPE_05 diagnoses an unmatched API route", () => {
  expect(diagnoseApiFailureLayer({
    endpoint: { method: "GET", path: "/api/v1/legacy-cart" },
    scenario: { actualStatus: 404, expectedStatus: 200 },
  }).failureLayer).toBe("ROUTER_NOT_FOUND");
});

test("TC_INT_PIPE_06 diagnoses authorization failures as middleware rejections", () => {
  for (const actualStatus of [401, 403]) {
    expect(diagnoseApiFailureLayer({
      endpoint: { method: "POST", path: "/api/orders" },
      scenario: { actualStatus, expectedStatus: 201 },
    }).failureLayer).toBe("MIDDLEWARE_REJECTED");
  }
});

test("TC_INT_PIPE_07 distinguishes database errors from controller crashes", () => {
  for (const [serverErrorMessage, failureLayer] of [
    ["Prisma P2002 Unique constraint failed", "DATABASE_FAILURE"],
    ["TypeError: Cannot read properties of null", "CONTROLLER_CRASH"],
  ]) {
    expect(diagnoseApiFailureLayer({
      endpoint: { method: "POST", path: "/api/users" },
      scenario: { actualStatus: 500, expectedStatus: 201, serverErrorMessage },
    }).failureLayer).toBe(failureLayer);
  }
});
