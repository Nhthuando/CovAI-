import { expect } from "@playwright/test";
import { createTestProject, createTestUser } from "../../helpers/fixtures.mjs";
import { cleanupProject } from "../../helpers/project-fixtures.mjs";
import { dismissTours, newIsolatedPage, test, uiLogin } from "../../helpers/ui.mjs";

const timeout = { timeout: 20_000 };
const prefix = "covai_tour_seen_v1_";
const portfolio = '[data-guide="portfolio-add-project"]';
let storageState;
let owner;
let project;

test.describe.configure({ timeout: 300_000 });

test.beforeAll(async ({ browser }) => {
  owner = await createTestUser("s7-guidance");
  project = await createTestProject(owner, "s7-guidance");
  const { context, page } = await newIsolatedPage(browser);
  try {
    await dismissTours(page);
    await uiLogin(page, owner.email, owner.password);
    await expect(page).toHaveURL(/\/projects$/, timeout);
    storageState = await context.storageState();
  } finally {
    await context.close();
  }
});

test.afterAll(async () => {
  if (project) await cleanupProject(owner, project.id);
});

async function withTourPage(browser, unseen, run) {
  const state = structuredClone(storageState);
  for (const origin of state.origins) {
    for (const item of origin.localStorage) {
      if (item.name.startsWith(prefix) && unseen) {
        const seen = JSON.parse(item.value);
        delete seen[unseen];
        item.value = JSON.stringify(seen);
      }
    }
  }
  const context = await browser.newContext({ baseURL: process.env.CLIENT_URL, storageState: state });
  try {
    await run(await context.newPage());
  } finally {
    await context.close();
  }
}

const tour = (page) => page.getByRole("dialog").filter({ has: page.getByRole("button", { name: "Close tour" }) });
const button = (loc, name) => loc.getByRole("button", { name, exact: true });
const step = (loc, counter) => expect(loc.getByText(counter, { exact: true })).toBeVisible(timeout);

async function click(locator) {
  await expect(locator).toBeEnabled(timeout);
  await locator.click();
}

test("TC_MAN_04 closes the Projects Portfolio tour on Done", async ({ browser }) => {
  await withTourPage(browser, "portfolio", async (page) => {
    await page.goto("/projects");
    const dialog = tour(page);
    await expect(dialog.getByRole("heading", { name: "Import a Project" })).toBeVisible(timeout);
    await step(dialog, "01 / 04");
    for (const counter of ["02 / 04", "03 / 04", "04 / 04"]) {
      await click(button(dialog, "Next"));
      await step(dialog, counter);
    }
    await expect(dialog.getByRole("heading", { name: "Portfolio AI Assistant" })).toBeVisible(timeout);
    await click(button(dialog, "Done"));
    await expect(dialog).toBeHidden(timeout);
  });
});

test("TC_MAN_05 keeps the portfolio tour closed for seven seconds after reload", async ({ browser }) => {
  for (const control of ["Skip", "Close tour"]) {
    await withTourPage(browser, "portfolio", async (page) => {
      await page.goto("/projects");
      await click(button(tour(page), control));
      await page.addInitScript(() => {
        window.s7TourAppeared = false;
        const remember = () => {
          if (document.querySelector('[role="dialog"] button[aria-label="Close tour"]')) window.s7TourAppeared = true;
        };
        new MutationObserver(remember).observe(document, { childList: true, subtree: true, attributes: true });
      });
      await page.reload();
      await expect(page.locator(portfolio)).toBeVisible(timeout);
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 7000)));
      expect(await page.evaluate(() => window.s7TourAppeared)).toBe(false);
      await expect(tour(page)).toBeHidden(timeout);
    });
  }
});

test("TC_MAN_06 moves between the portfolio steps with the arrow keys", async ({ browser }) => {
  await withTourPage(browser, "portfolio", async (page) => {
    await page.goto("/projects");
    const dialog = tour(page);
    await step(dialog, "01 / 04");
    for (const [key, counter] of [["ArrowRight", "02 / 04"], ["ArrowLeft", "01 / 04"], ["ArrowLeft", "01 / 04"]]) {
      await page.keyboard.press(key);
      await step(dialog, counter);
    }
  });
});

test("TC_MAN_09 opens the Chatbot Evaluation guide on first visit", async ({ browser }) => {
  await withTourPage(browser, "trustworthiness", async (page) => {
    await page.goto(`/main-editor?projectId=${project.id}&tab=overview`);
    await click(page.locator("#activity-trustworthiness"));
    const dialog = tour(page);
    await step(dialog, "01 / 04");
    await expect(dialog.getByRole("heading", { name: "1. Enable Chatbot Evaluation", exact: true })).toBeVisible(timeout);
  });
});

test("TC_MAN_10 clears all tour completion keys on sign-out", async ({ browser }) => {
  await withTourPage(browser, null, async (page) => {
    await page.goto("/projects");
    await click(button(page, "Sign Out"));
    await click(button(page.getByRole("dialog", { name: "Sign Out" }), "Sign Out"));
    await expect(page).toHaveURL(new URL("/", process.env.CLIENT_URL).href, timeout);
    const keys = await page.evaluate((prefix) => Object.keys(localStorage).filter((key) => key.startsWith(prefix)), prefix);
    expect(keys).toEqual([]);
  });
});
