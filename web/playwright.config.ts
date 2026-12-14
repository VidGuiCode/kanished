// Playwright config (P1-13, D-014): Chromium only, one worker, no retries. The server is built and
// started in globalSetup (a random port there would differ per worker, so the port travels through
// process.env — the documented Playwright pattern; tests read it via helpers.baseUrl()).
import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "e2e",
  globalSetup: "./e2e/global-setup.ts",
  globalTeardown: "./e2e/global-teardown.ts",
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 30_000,
  reporter: [["list"]],
  use: { trace: "retain-on-failure" },
  projects: [
    {
      name: "desktop",
      use: { ...devices["Desktop Chrome"] },
      testIgnore: /phone\.spec/,
    },
    {
      name: "phone",
      use: {
        ...devices["Pixel 7"],
        viewport: { width: 360, height: 740 },
        hasTouch: true,
        isMobile: true,
      },
      testMatch: /phone\.spec/,
    },
  ],
});
