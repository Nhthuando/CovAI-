import test from "node:test";
import assert from "node:assert/strict";
import {
  getMissingSystemEnvVariables,
  shouldPromptSetupBeforeRun,
} from "./systemSetupPreflight.js";

test("returns empty missing list and false prompt when app setup and keys are present", () => {
  const report = {
    ready: true,
    externalServices: [
      {
        id: "ai:gemini",
        label: "Gemini",
        status: "READY",
        variables: [{ envFile: ".env", name: "GEMINI_API_KEY", status: "PRESENT" }],
      },
    ],
    environment: [
      { envFile: ".env", name: "PORT", status: "MANAGED" },
      { envFile: ".env", name: "GEMINI_API_KEY", status: "PRESENT", provider: "ai:gemini" },
    ],
  };
  assert.deepEqual(getMissingSystemEnvVariables(report), []);
  assert.equal(shouldPromptSetupBeforeRun(report), false);
});

test("detects unconfigured optional service keys and prompts before run", () => {
  const report = {
    ready: true,
    externalServices: [
      {
        id: "ai:gemini",
        label: "Gemini",
        status: "OPTIONAL",
        variables: [{ envFile: "server/.env", name: "GEMINI_API_KEY", status: "MISSING" }],
      },
      {
        id: "payments:stripe",
        label: "Stripe",
        status: "OPTIONAL",
        variables: [{ envFile: "server/.env", name: "STRIPE_SECRET_KEY", status: "MISSING" }],
      },
    ],
    environment: [],
  };
  const missing = getMissingSystemEnvVariables(report);
  assert.equal(missing.length, 2);
  assert.equal(missing[0].name, "GEMINI_API_KEY");
  assert.equal(missing[0].required, false);
  assert.equal(shouldPromptSetupBeforeRun(report), true);
});

test("prompts when report.ready is false even without externalServices", () => {
  assert.equal(shouldPromptSetupBeforeRun({ ready: false, externalServices: [], environment: [] }), true);
});

test("full runs wait for a valid preflight response", () => {
  assert.equal(shouldPromptSetupBeforeRun(null), true);
  assert.equal(shouldPromptSetupBeforeRun({}), true);
  assert.equal(shouldPromptSetupBeforeRun(null, { executionMode: "frontend" }), false);
});

test("a required startup key overrides an optional service entry for the same file", () => {
  const missing = getMissingSystemEnvVariables({
    externalServices: [{ id: "provider", status: "OPTIONAL", variables: [{ name: "TEST_KEY", status: "MISSING" }] }],
    environment: [{ name: "TEST_KEY", envFile: ".env", required: true, status: "MISSING" }],
  });
  assert.equal(missing.length, 1);
  assert.equal(missing[0].required, true);
  assert.equal(missing[0].serviceId, "provider");
});

test("lazy NEEDS_CONFIG external service keys do not mark required=true when report.ready is true (allowing Skip & Run Tests)", () => {
  const report = {
    ready: true,
    externalServices: [
      {
        id: "stripe",
        label: "Stripe",
        status: "NEEDS_CONFIG",
        variables: [{ envFile: "backend/.env.test", name: "STRIPE_SECRET_KEY", status: "MAY_BE_NEEDED", required: false }],
      },
    ],
    environment: [
      { envFile: "backend/.env.test", name: "AI_SUPPORT_ENABLED", status: "MAY_BE_NEEDED", required: false, provider: null },
      { envFile: "backend/.env.test", name: "STRIPE_SECRET_KEY", status: "MAY_BE_NEEDED", required: false, provider: { id: "stripe", label: "Stripe" } },
    ],
  };
  const missing = getMissingSystemEnvVariables(report);
  assert.equal(missing.length, 1);
  assert.equal(missing[0].name, "STRIPE_SECRET_KEY");
  assert.equal(missing[0].required, false);
});
