import { test as base } from "@playwright/test";
import "./loadEnv.mjs";
import { uniqueIp } from "./net.mjs";

function forwardedHeaders() {
  return { "X-Forwarded-For": uniqueIp() };
}

export const test = base.extend({
  extraHTTPHeaders: async ({}, use) => {
    await use(forwardedHeaders());
  },
});

export async function newIsolatedPage(browser, { permissions } = {}) {
  const context = await browser.newContext({
    baseURL: process.env.CLIENT_URL,
    extraHTTPHeaders: forwardedHeaders(),
    permissions,
  });
  return { context, page: await context.newPage() };
}

export async function dismissTours(page) {
  await page.addInitScript(() => {
    if (window !== window.top || !["http:", "https:"].includes(location.protocol)) return;

    const tourKeys = [
      "portfolio", "explorer", "overview", "unit", "integration", "system",
      "trustworthiness", "architecture", "logic-analysis", "version-control",
      "jobs", "settings",
    ];
    const seenTours = JSON.stringify(Object.fromEntries(tourKeys.map((key) => [key, true])));
    const storage = window.localStorage;
    const setItem = Storage.prototype.setItem;

    function markToursSeen(token) {
      let userId;
      try {
        const payload = token?.split(".")[1];
        if (payload) {
          userId = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))).userId;
        }
      } catch {
        return;
      }
      setItem.call(storage, `covai_tour_seen_v1_${userId || "anon"}`, seenTours);
    }

    markToursSeen(storage.getItem("token"));

    // Login and registration can navigate without reloading the document.
    Storage.prototype.setItem = function (key, value) {
      setItem.call(this, key, value);
      if (this === storage && key === "token") markToursSeen(value);
    };
  });
}

export async function uiLogin(page, email, password) {
  await page.goto("/login");
  await page.locator("#auth-email").fill(email);
  await page.locator("#auth-password").fill(password);
  await page.locator("#auth-submit-btn").click();
}
