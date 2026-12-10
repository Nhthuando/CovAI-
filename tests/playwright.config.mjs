import { defineConfig } from "@playwright/test";
import "./helpers/loadEnv.mjs";

export default defineConfig({
  testDir: ".",
  testMatch: "sprint*/ui/**/*.spec.mjs",
  workers: 1,
  retries: 0,
  timeout: 60_000,
  use: {
    baseURL: process.env.CLIENT_URL || "http://127.0.0.1:5173",
    ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}),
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
