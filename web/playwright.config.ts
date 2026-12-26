// Playwright config (P1-13, D-014): Chromium only, one worker, no retries. The server is built and
// started in globalSetup (a random port there would differ per worker, so the port travels through
// process.env — the documented Playwright pattern; tests read it via helpers.baseUrl()).
import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";

// On Linux every computer shows the pages with the same font (e2e/fonts.conf).
process.env.FONTCONFIG_FILE ??= fileURLToPath(new URL("e2e/fonts.conf", import.meta.url));

export default defineConfig({
  testDir: "e2e",
  globalSetup: "./e2e/global-setup.ts",
  globalTeardown: "./e2e/global-teardown.ts",
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 30_000,
  reporter: [["list"]],
  // The suite runs with "reduce motion", so a box is measured where it stays and an overlay that
  // closes is gone at once. The motion itself is tested in motion.spec.ts, which turns it on.
  use: { trace: "retain-on-failure", contextOptions: { reducedMotion: "reduce" } },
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
