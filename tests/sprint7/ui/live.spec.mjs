import { chromium, expect, firefox, webkit } from "@playwright/test";
import { dismissTours, test } from "../../helpers/ui.mjs";

const timeout = { timeout: 20_000 };
const live = new URL(process.env.LIVE_URL);
const url = (path) => new URL(path, live).href;
const title = "CovAI - Test Coverage Analysis";

test.use({ trace: "off", screenshot: "off" });

async function click(locator) {
  await expect(locator).toBeEnabled(timeout);
  await locator.click();
}

async function liveLogin(page) {
  await dismissTours(page);
  await page.goto(url("/login"));
  await page.locator("#auth-email").fill(process.env.taikhoan_covaitech);
  await page.locator("#auth-password").fill(process.env.matkhau_covaitech);
  await click(page.locator("#auth-submit-btn"));
  await expect(page).toHaveURL(url("/projects"), timeout);
}

test("TC_DVT_03 serves scripts, styles, images, fonts and the favicon on both routes", async ({ browser }) => {
  const types = new Set(["script", "stylesheet", "image", "font"]);
  for (const path of ["/", "/login"]) {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      const assets = [];
      page.on("request", (request) => {
        if (types.has(request.resourceType()) && new URL(request.url()).origin === live.origin) {
          assets.push(request);
        }
      });
      await page.goto(url(path), { waitUntil: "load" });
      const href = await page.locator('link[rel="icon"]').getAttribute("href", timeout);
      const favicon = new URL(href, page.url()).href;
      if (!assets.some((request) => request.url() === favicon)) {
        const response = await page.request.get(favicon, { maxRedirects: 0 });
        expect([200, 304], favicon).toContain(response.status());
      }
      await Promise.all(assets.map(async (request) => {
        const response = await request.response();
        const failure = request.failure()?.errorText;
        expect([200, 304], failure ? `${request.url()} (${failure})` : request.url())
          .toContain(response?.status() ?? null);
      }));
    } finally {
      await context.close();
    }
  }
});

test("TC_DVT_04 boots and reloads the public pages without page errors", async ({ page }) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(url("/"), { waitUntil: "load" });
  await page.goto(url("/login"), { waitUntil: "load" });
  await page.reload({ waitUntil: "load" });
  expect(errors).toEqual([]);
});

test("TC_DVT_12 sends a signed-out visitor back to the landing page", async ({ page }) => {
  await liveLogin(page);
  await click(page.getByRole("button", { name: "Sign Out", exact: true }));
  await click(page.getByRole("dialog", { name: "Sign Out" }).getByRole("button", { name: "Sign Out", exact: true }));
  await expect(page).toHaveURL(url("/"), timeout);
  await page.goto(url("/projects"));
  await expect(page).toHaveURL(url("/"), timeout);
});

test("TC_DVT_17 shows the login branding only on desktop", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url("/login"));
  await expect(page.locator("#auth-logo")).toBeVisible(timeout);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(url("/login"));
  await expect(page.locator("#auth-logo")).toBeHidden(timeout);
});

test("TC_DEMO_01 shows the landing page document title", async ({ page }) => {
  await page.goto(url("/"));
  await expect(page).toHaveTitle(title, timeout);
});

test("TC_DEMO_02 opens the IDE preview in Chromium, Firefox and WebKit", async () => {
  test.setTimeout(120_000);
  for (const engine of [chromium, firefox, webkit]) {
    const browser = await engine.launch({
      channel: engine === chromium && process.env.PLAYWRIGHT_CHANNEL ? process.env.PLAYWRIGHT_CHANNEL : undefined,
      headless: true,
    });
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      await page.goto(url("/"));
      await click(page.getByRole("link", { name: "Live sandbox", exact: true }));
      await expect(page, engine.name()).toHaveURL(url("/#ide-preview"), timeout);
    } finally {
      await browser.close();
    }
  }
});

test("TC_DEMO_04 shows an empty project directory when the search has no matches", async ({ page }) => {
  await liveLogin(page);
  const directory = page.locator('[data-guide="portfolio-directory"]');
  await directory.getByPlaceholder("Search projects...").fill("zzz-no-project");
  await expect(directory.getByText("No projects found", { exact: true })).toBeVisible(timeout);
});

test("TC_DEMO_16 points Back to home to Projects for a signed-in visitor", async ({ page }) => {
  await liveLogin(page);
  await page.goto(url("/abc-not-exist"));
  await click(page.getByRole("link", { name: "Back to home", exact: true }));
  await expect(page).toHaveURL(url("/projects"), timeout);
});

test("TC_DEMO_18 opens Projects after signing in with the demo account", async ({ page }) => {
  await liveLogin(page);
});

test("TC_DEMO_19 loads the production entry module", async ({ page }) => {
  const responses = new Map();
  page.on("response", (response) => responses.set(response.url(), response.status()));
  await page.goto(url("/"), { waitUntil: "load" });
  const source = await page.locator('script[type="module"][src]').getAttribute("src", timeout);
  expect(source).toBeTruthy();
  expect(responses.get(new URL(source, page.url()).href)).toBe(200);
});

test("TC_DEMO_20 serves the declared favicon as SVG", async ({ page }) => {
  await page.goto(url("/"), { waitUntil: "commit" });
  const icon = page.locator('link[rel="icon"]');
  await expect(icon).toHaveAttribute("href", "/favicon.svg?v=2", timeout);
  const response = await page.request.get(url("/favicon.svg?v=2"));
  expect(response.headers()["content-type"]).toMatch(/^image\/svg\+xml(?:\s*;|$)/i);
  const body = await response.text();
  expect(await page.evaluate((source) => {
    const document = new DOMParser().parseFromString(source, "image/svg+xml");
    return document.documentElement.localName === "svg"
      && document.documentElement.namespaceURI === "http://www.w3.org/2000/svg";
  }, body)).toBe(true);
});

test("TC_DEMO_21 lists the canonical homepage in the sitemap", async ({ page }) => {
  const response = await page.request.get(url("/sitemap.xml"));
  const locations = await page.evaluate((source) => {
    const document = new DOMParser().parseFromString(source, "application/xml");
    return Array.from(document.getElementsByTagName("loc"), (element) => element.textContent);
  }, await response.text());
  expect(locations).toContain("https://covai.tech/");
});
