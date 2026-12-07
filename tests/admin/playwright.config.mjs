import { defineConfig } from "@playwright/test";
import "../helpers/loadEnv.mjs";

export default defineConfig({
  testDir: ".",
  testMatch: "ui/**/*.spec.mjs",
  workers: 1,
  retries: 0,
  timeout: 60_000,
  use: {
    baseURL: process.env.CLIENT_URL,
    channel: "msedge",
    headless: true,
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  reporter: [
    ["list"],
    ["json", { outputFile: "../reports/admin-ui-results.json" }],
    ["html", { outputFolder: "../reports/admin-ui-html", open: "never" }],
  ],
  outputDir: "../reports/admin-ui-artifacts",
});
