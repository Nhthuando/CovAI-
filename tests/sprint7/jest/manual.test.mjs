import { readFileSync } from "node:fs";
import { expect, test } from "@jest/globals";
import { chromium } from "playwright";
import { GUIDANCE_TOURS, resolveTourKey } from "../../../client/src/components/dashboard/guidance/platformGuidanceData.js";
import { hasSeenTour, markTourSeen } from "../../../client/src/components/dashboard/guidance/guidanceStorage.js";
import { computeWilsonInterval } from "../../../server/src/services/aiEvaluation/scoring.service.js";
import { maskApiKey } from "../../../server/src/services/geminiTokenTracker.service.js";
import { loginUser } from "../../helpers/api.mjs";
import { createTestUser } from "../../helpers/fixtures.mjs";
import { dismissTours, newIsolatedPage } from "../../helpers/ui.mjs";

const readRepo = (path) => readFileSync(new URL(`../../../${path}`, import.meta.url), "utf8");

test("TC_MAN_01 defines all twelve tours and their required step fields", () => {
  const minimums = {
    portfolio: 1, explorer: 1, overview: 1, unit: 5, integration: 5, system: 5,
    trustworthiness: 4, architecture: 1, "logic-analysis": 1, "version-control": 1, jobs: 1, settings: 1,
  };
  for (const [key, minimum] of Object.entries(minimums)) {
    const { steps } = GUIDANCE_TOURS[key];
    expect(steps.length).toBeGreaterThanOrEqual(minimum);
    for (const step of steps) {
      expect(step).toEqual(expect.objectContaining(Object.fromEntries(
        ["id", "selector", "title", "description"].map((field) => [field, expect.stringMatching(/\S/)]),
      )));
    }
  }
});

test("TC_MAN_02 resolves exact tour keys from workspace state", () => {
  const cases = [
    [{ page: "portfolio" }, "portfolio"],
    ...["unit", "integration", "system"].map((coverageType) => [{ activeActivity: "coverage", coverageType }, coverageType]),
    [{ showCFG: true }, "logic-analysis"],
    [{ activeActivity: "trustworthiness" }, "trustworthiness"],
    [{ activeActivity: "version-control" }, "version-control"],
  ];
  for (const [state, key] of cases) expect(resolveTourKey(state)).toBe(key);
});

test("TC_MAN_03 keeps completion separate by user and tour", () => {
  const entries = new Map();
  const storage = {
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => entries.set(key, value),
  };
  markTourSeen("user_1", "unit", storage);
  expect([
    hasSeenTour("user_1", "unit", storage),
    hasSeenTour("user_1", "integration", storage),
    hasSeenTour("user_2", "unit", storage),
  ]).toEqual([true, false, false]);
});

test("TC_MAN_07 opens the documented archive import from Projects", async () => {
  const section = readRepo("README.md").match(/^### .*Project Management & Source Ingestion[^\n]*\n([\s\S]*?)(?=^### |(?![\s\S]))/m)?.[1];
  expect(section).toMatch(/^- .*ZIP \/ RAR/m);
  const user = await createTestUser("s7-doc-archive");
  const browser = await chromium.launch({ channel: "msedge" });
  try {
    const { page } = await newIsolatedPage(browser);
    await dismissTours(page);
    await page.goto(new URL("/login", process.env.CLIENT_URL).href);
    await page.locator("#auth-email").fill(user.email);
    await page.locator("#auth-password").fill(user.password);
    await page.locator("#auth-submit-btn:enabled").click({ timeout: 20_000 });
    await page.waitForURL(new URL("/projects", process.env.CLIENT_URL).href, { timeout: 20_000 });
    await page.locator('[data-guide="portfolio-add-project"]:enabled').click({ timeout: 20_000 });
    const archive = page.getByRole("dialog", { name: "Add repository", exact: true })
      .getByRole("heading", { name: "Codebase archive", exact: true });
    await archive.waitFor({ state: "visible", timeout: 20_000 });
  } finally {
    await browser.close();
  }
});

test("TC_MAN_08 declares both persistent mounts under server volumes", () => {
  const compose = readRepo("docker-compose.yml");
  const server = compose.match(/^  server:[^\n]*\n([\s\S]*?)(?=^  \w|^\w|(?![\s\S]))/m)?.[1];
  const volumes = server?.match(/^    volumes:[^\n]*\n([\s\S]*?)(?=^ {4}[^\s#]|(?![\s\S]))/m)?.[1] ?? "";
  const mounts = Array.from(volumes.matchAll(/^      -[ \t]+([^\r\n]*?)(?:[ \t]+#[^\r\n]*)?\r?$/gm),
    ([, mount]) => mount.trim());
  expect(mounts).toEqual(expect.arrayContaining([
    "server_storage_prod:/app/storage", "server_uploads_prod:/app/uploads",
  ]));
});

test("TC_MAN_13 returns an access token from the documented login request", async () => {
  expect(readRepo("README.md")).toMatch(/^POST \/api\/auth\/login\b/m);
  expect(readRepo("api.http")).toMatch(/^@baseUrl = http:\/\/localhost:5000\/api\r?$/m);
  expect(readRepo("api.http")).toMatch(/^POST \{\{baseUrl\}\}\/auth\/login\r?$/m);
  const user = await createTestUser("s7-doc-login", { password: "DocsTest!7042" });
  const session = await loginUser(user);
  expect(session.status).toBe(200);
  expect(session.accessToken).toEqual(expect.stringMatching(/\S/));
});

test("TC_MAN_11 masks the Unit Test Generation key", () => {
  expect(maskApiKey("abcdefghijklmnopqrstuvwxyz")).toBe("abcdef...wxyz");
});

test("TC_MAN_14 reports no Wilson interval with zero graded scenarios", () => {
  expect(computeWilsonInterval(0, 0)).toMatchObject({ rate: null, lower: null, upper: null });
});
