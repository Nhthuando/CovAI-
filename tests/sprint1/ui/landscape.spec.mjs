import { expect } from "@playwright/test";
import { test } from "../../helpers/ui.mjs";

function primaryNavigation(page) {
  return page.getByRole("navigation", { name: "Primary navigation" });
}

async function openDesktopLanding(page) {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
}

test("TC_LS_01 the landing page shows its hero headline", async ({ page }) => {
  await openDesktopLanding(page);
  await expect(page.getByRole("heading", { level: 1 }))
    .toHaveText("Map untested branches. Ship verified tests.");
});

test("TC_LS_02 desktop navigation links target their landing sections", async ({ page }) => {
  const links = [
    ["Sandbox", "#ide-preview"],
    ["Architecture", "#features"],
    ["3D Pyramid", "#bento-pyramid"],
    ["Pipeline", "#workflow"],
    ["Pricing", "#pricing"],
  ];
  await page.setViewportSize({ width: 1280, height: 800 });
  for (const [name, hash] of links) {
    await page.goto("/");
    await primaryNavigation(page).getByRole("link", { name, exact: true }).click();
    await expect(page).toHaveURL((url) => url.hash === hash);
  }
});

test("TC_LS_03 the light theme stays selected after reload", async ({ page }) => {
  await openDesktopLanding(page);
  const nav = primaryNavigation(page);
  for (const name of [
    "Current theme is dark. Switch to system",
    "Current theme is system. Switch to light",
  ]) {
    await nav.getByRole("button", { name, exact: true }).click();
  }
  await page.reload();

  await expect(nav.getByRole("button", {
    name: "Current theme is light. Switch to dark",
    exact: true,
  })).toBeVisible();
});

test("TC_LS_04 guest navbar CTAs open their account pages", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  for (const [name, path] of [["Sign in", "/login"], ["Analyze repository", "/register"]]) {
    await page.goto("/");
    await primaryNavigation(page).getByRole("link", { name, exact: true }).click();
    await expect(page).toHaveURL((url) => url.pathname === path);
  }
});

test("TC_LS_05 the mobile toggle opens and closes navigation", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 667 });
  await page.goto("/");
  const toggle = primaryNavigation(page).getByRole("button", {
    name: "Toggle navigation menu",
    exact: true,
  });
  for (const expanded of ["true", "false"]) {
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", expanded);
  }
});

test("TC_LS_06 Connect repository opens registration", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Connect repository", exact: true }).click();
  await expect(page).toHaveURL((url) => url.pathname === "/register");
});

test("TC_LS_07 Live sandbox targets the IDE preview", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Live sandbox", exact: true }).click();
  await expect(page).toHaveURL((url) => url.hash === "#ide-preview");
});

test("TC_LS_08 Architecture contains the five specified capability cards", async ({ page }) => {
  await page.goto("/#features");
  const features = page.locator("#features");
  const headings = [
    "Unit, API contract, and browser coverage",
    "Predicate branch isolation",
    "Zero hollow assertions",
    "Multiplayer suite editor",
    "Isolated container verification",
  ];
  await expect(features.getByRole("heading", { level: 3 })).toHaveCount(headings.length);
  for (const name of headings) {
    await expect(features.getByRole("heading", { level: 3, name, exact: true })).toBeVisible();
  }
});

test("TC_LS_09 the pipeline stage headings appear in order", async ({ page }) => {
  await page.goto("/#workflow");
  const stages = page.locator("#workflow").getByRole("heading", { level: 3 });
  await expect(stages).toHaveText([
    "Index source tree & runners",
    "Build Control Flow Graphs",
    "Generate Unit, API & E2E suites",
    "Execute in isolated Docker",
  ]);
});

test("TC_LS_10 Run on your repo opens registration", async ({ page }) => {
  await page.goto("/#workflow");
  await page.locator("#workflow").getByRole("link", { name: "Run on your repo", exact: true }).click();
  await expect(page).toHaveURL((url) => url.pathname === "/register");
});

test("TC_LS_11 the Team plan shows the selected billing price", async ({ page }) => {
  await page.goto("/#pricing");
  const pricing = page.locator("#pricing");
  const team = pricing.locator("#pricing-pro");
  for (const [name, price] of [["Annual (20% off)", "$24"], ["Monthly", "$29"]]) {
    await pricing.getByRole("button", { name, exact: true }).click();
    await expect(team.getByText(price, { exact: true })).toBeVisible();
  }
});

test("TC_LS_12 pricing CTAs open their configured account pages", async ({ page }) => {
  const links = [
    ["Create free workspace", "/register"],
    ["Start 14-day trial", "/register"],
    ["Contact sales", "/login"],
  ];
  for (const [name, path] of links) {
    await page.goto("/#pricing");
    await page.locator("#pricing").getByRole("link", { name, exact: true }).click();
    await expect(page).toHaveURL((url) => url.pathname === path);
  }
});
