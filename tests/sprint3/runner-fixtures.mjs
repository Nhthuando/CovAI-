export const supertestSpec = "tests/api/health.test.js";
export const supertestFiles = {
  "package.json": JSON.stringify({
    name: "qa-supertest", version: "1.0.0",
    dependencies: { express: "4.21.2" },
    devDependencies: { jest: "29.7.0", supertest: "7.0.0" },
  }),
  "app.js": [
    'const app = require("express")();',
    'app.get("/health", (_req, res) => res.sendStatus(200));',
    "module.exports = app;",
  ].join("\n"),
  "jest.config.cjs": 'module.exports = { testEnvironment: "node" };',
  [supertestSpec]: [
    'const request = require("supertest");',
    'const app = require("../../app");',
    'test("GET /health returns 200", () => request(app).get("/health").expect(200));',
  ].join("\n"),
};

export const playwrightSpec = "e2e/health.spec.js";
export const playwrightFiles = {
  "package.json": JSON.stringify({
    name: "qa-playwright", version: "1.0.0",
    devDependencies: { "@playwright/test": "1.48.0" },
  }),
  "playwright.config.js": 'module.exports = { testDir: "./e2e" };',
  [playwrightSpec]: [
    'const { test, expect } = require("@playwright/test");',
    'test("Health page opens", async ({ page }) => {',
    '  await page.goto("/health");',
    '  await expect(page.getByRole("heading", { name: "Healthy" })).toBeVisible();',
    "});",
  ].join("\n"),
};

export const cypressFiles = {
  "package.json": JSON.stringify({
    name: "qa-cypress", version: "1.0.0", devDependencies: { cypress: "13.17.0" },
  }),
  "cypress.config.js": 'module.exports = { e2e: { baseUrl: "http://localhost:4173" } };',
  "cypress/e2e/health.cy.js": 'it("health page opens", () => { cy.visit("/health"); cy.contains("Healthy"); });',
};

export async function cancelRunnerJobs(client, body = {}) {
  const ids = new Set([
    body.jobId, body.installJobId, body.job?.id, body.data?.jobId, body.data?.installJobId,
    body.data?.job?.id, ...(body.data?.jobs || []).map(({ id }) => id),
  ].filter(Boolean));
  for (const id of ids) await client.post("/job/" + id + "/cancel");
}
