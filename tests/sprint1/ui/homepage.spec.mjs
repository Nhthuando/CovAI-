import { expect } from "@playwright/test";
import { registerUser } from "../../helpers/api.mjs";
import { uniqueEmail } from "../../helpers/net.mjs";
import { dismissTours, newIsolatedPage, test, uiLogin } from "../../helpers/ui.mjs";

const clipboardPermissions = ["clipboard-read", "clipboard-write"];
const notFoundPath = "/this-page-does-not-exist";

function copyButton(page) {
  return page.getByRole("button", { name: "Copy CLI command", exact: true });
}

function footerColumn(page, heading) {
  return page.getByRole("contentinfo")
    .getByRole("heading", { name: heading, exact: true })
    .locator("xpath=..");
}

test("TC_HP_01 pointer and keyboard copy the exact CLI command", async ({ browser }) => {
  for (const method of ["click", "Enter"]) {
    const { context, page } = await newIsolatedPage(browser, { permissions: clipboardPermissions });
    try {
      await page.goto("/");
      await page.bringToFront();
      await page.evaluate(() => navigator.clipboard.writeText(""));
      const button = copyButton(page);
      if (method === "click") {
        await button.click();
      } else {
        await button.focus();
        await page.keyboard.press("Enter");
      }

      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()))
        .toBe("npx covai-cli analyze --tier=all");
    } finally {
      await context.close();
    }
  }
});

test("TC_HP_02 the first clipboard feedback timer restores the copy icon", async ({ browser }) => {
  const { context, page } = await newIsolatedPage(browser, { permissions: clipboardPermissions });
  try {
    const initialTime = new Date("2030-06-15T12:00:00Z");
    await page.clock.install({ time: initialTime });
    await page.goto("/");
    await page.bringToFront();
    const button = copyButton(page);
    await button.scrollIntoViewIfNeeded();
    await page.clock.pauseAt(new Date(initialTime.getTime() + 60_000));

    await button.click({ force: true });
    await button.locator("svg.lucide-check").waitFor({ state: "visible" });
    await page.clock.runFor(1_500);
    await button.click({ force: true });
    await page.clock.runFor(550);

    await expect(button.locator("svg.lucide-copy")).toBeVisible();
  } finally {
    await context.close();
  }
});

test("TC_HP_03 the Unit Test Matrix card opens the unit coverage preview", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/");
  const studio = page.locator("#ide-preview");
  await studio.getByRole("heading", { name: "Inside CovAI Studio", exact: true }).scrollIntoViewIfNeeded();
  await studio.getByRole("button")
    .filter({ has: page.getByText("Unit Test Matrix", { exact: true }) })
    .click();

  const metric = studio.getByText("Unit code coverage", { exact: true }).locator("xpath=..");
  await expect(metric.getByText("92.4%", { exact: true })).toBeVisible();
});

test("TC_HP_04 Platform footer links open their homepage anchors", async ({ page }) => {
  const links = [
    ["Branch synthesis sandbox", "#ide-preview"],
    ["3D test architecture", "#bento-pyramid"],
    ["Core subsystems", "#features"],
    ["Verification pipeline", "#workflow"],
    ["Pricing & estimator", "#pricing"],
  ];
  for (const [label, hash] of links) {
    await page.goto("/");
    await footerColumn(page, "Platform").getByRole("link", { name: label, exact: true }).click();
    await expect(page).toHaveURL((url) => url.pathname === "/" && url.hash === hash);
  }
});

test("TC_HP_05 Governance legal links open the matching pages and headings", async ({ page }) => {
  const links = [
    ["Privacy policy", "/privacy", "Privacy Policy"],
    ["Terms of service", "/terms", "Terms of Service"],
    ["Data telemetry", "/telemetry", "Data Telemetry"],
  ];
  for (const [label, path, heading] of links) {
    await page.goto("/");
    await footerColumn(page, "Governance").getByRole("link", { name: label, exact: true }).click();
    await expect(page).toHaveURL((url) => url.pathname === path);
    await expect(page.getByRole("heading", { level: 1, name: heading, exact: true })).toBeVisible();
  }
});

test("TC_HP_06 footer copyright uses the current browser year", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2030-06-15T12:00:00Z"));
  await page.goto("/");
  const copyright = page.getByRole("contentinfo")
    .getByText("© 2030 CovAI. All rights reserved.", { exact: true });
  await copyright.scrollIntoViewIfNeeded();
  await expect(copyright).toBeVisible();
});

test("TC_HP_07 the homepage redirects an authenticated user to projects", async ({ page }) => {
  const email = uniqueEmail("hp07");
  const password = "password123";
  expect((await registerUser({ name: "Homepage Fixture", email, password })).status).toBe(201);
  await dismissTours(page);
  await uiLogin(page, email, password);
  await page.waitForURL((url) => url.pathname === "/projects");

  await page.goto("/");
  await expect(page).toHaveURL((url) => url.pathname === "/projects");
});

test("TC_HP_08 protected routes redirect signed-out visitors to the homepage", async ({ browser }) => {
  const paths = ["/projects", "/main-editor", "/project/abc123/reports/integration"];
  for (const path of paths) {
    const { context, page } = await newIsolatedPage(browser);
    try {
      await dismissTours(page);
      await page.goto(path);
      await expect(page).toHaveURL((url) => url.pathname === "/");
    } finally {
      await context.close();
    }
  }
});

test("TC_HP_09 an unknown URL displays the 404 heading", async ({ page }) => {
  await page.goto(notFoundPath);
  await expect(page.getByRole("heading", { name: "404 - Page not found", exact: true })).toBeVisible();
});

test("TC_HP_10 the homepage has the specified document title", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveTitle("CovAI - Test Coverage Analysis");
});

test("TC_HP_11 Explorer visibility follows the Studio breakpoint", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/");
  const studio = page.locator("#ide-preview");
  await studio.scrollIntoViewIfNeeded();
  const explorer = studio.getByText("Explorer", { exact: true });

  for (const [width, visible] of [[1280, true], [800, true], [375, false]]) {
    await page.setViewportSize({ width, height: 900 });
    if (visible) {
      await expect(explorer).toBeVisible();
    } else {
      await expect(explorer).toBeHidden();
    }
  }
});

test("TC_HP_12 the footer subsystem links have the configured hrefs", async ({ page }) => {
  const links = [
    ["Subsystems", "Babel AST & CFG solver", "#feature-cfg-analysis"],
    ["Subsystems", "Vitest & Jest synthesis", "#feature-test-synthesis"],
    ["Subsystems", "Mutation fault guard", "#feature-coverage-metrics"],
    ["Subsystems", "Docker container runner", "#feature-sandbox-execution"],
    ["Governance", "Container isolation", "#feature-sandbox-execution"],
    ["Subsystems", "Technical specifications", "https://github.com/Nhthuando/CovAI-/tree/develop/docs/specs"],
  ];
  await page.goto("/");
  await page.getByRole("contentinfo").scrollIntoViewIfNeeded();

  for (const [column, label, href] of links) {
    const link = footerColumn(page, column).getByRole("link", { name: label, exact: true });
    await expect(link).toHaveAttribute("href", href);
  }
});

test("TC_HP_13 Back to home opens the homepage from the 404 page", async ({ page }) => {
  await page.goto(notFoundPath);
  await page.getByRole("link", { name: "Back to home", exact: true }).click();
  await expect(page).toHaveURL((url) => url.pathname === "/");
});
