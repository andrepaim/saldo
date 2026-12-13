import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defineConfig } from "@playwright/test";

// Use Playwright's pinned Chromium in CI, including local CI reproductions.
// The system snap stays available for local runs without a browser download.
const CI = Boolean(process.env.CI);
const SNAP_CHROMIUM = "/snap/bin/chromium";
const executablePath = process.env.PLAYWRIGHT_EXECUTABLE_PATH
  ?? (!CI && fs.existsSync(SNAP_CHROMIUM) ? SNAP_CHROMIUM : undefined);

const PORT = Number(process.env.SALDO_E2E_PORT ?? 4312);

export default defineConfig({
  testDir: "./e2e",
  // One worker, in order: every spec shares a single server and database, and
  // some of them write to it.
  workers: 1,
  fullyParallel: false,
  // On CI a failed run must leave something to download: the HTML report and
  // the traces sit inside the workspace (ignored by git) where the workflow
  // uploads them. Locally the per-test output stays out of the tree.
  outputDir: CI ? "test-results" : path.join(os.tmpdir(), "saldo-playwright-results"),
  reporter: [["list"], ["html", { outputFolder: "playwright-report", open: "never" }]],
  forbidOnly: CI,
  timeout: 30_000,
  use: {
    screenshot: "only-on-failure",
    trace: CI ? "retain-on-failure" : "off",
    baseURL: `http://127.0.0.1:${PORT}`,
    headless: true,
    timezoneId: Intl.DateTimeFormat().resolvedOptions().timeZone,
    launchOptions: executablePath ? { executablePath } : {},
  },
  webServer: {
    command: "node e2e/launch.mjs",
    url: `http://127.0.0.1:${PORT}/api/health`,
    reuseExistingServer: false,
    timeout: 20_000,
  },
});
