import { defineConfig } from "@playwright/test";
import "./helpers/loadEnv.mjs";

export default defineConfig({
  testDir: ".",
  testMatch: "sprint*/ui/**/*.spec.mjs",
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
    ["json", { outputFile: "reports/ui-results.json" }],
    ["html", { outputFolder: "reports/ui-html", open: "never" }],
  ],
  outputDir: "reports/ui-artifacts",
});
