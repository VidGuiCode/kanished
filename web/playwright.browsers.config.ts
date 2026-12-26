// The browser tests in Firefox and WebKit (the engine of Safari), and phone.spec.ts as an iPhone (D-014):
// `npm run e2e:browsers`, not part of verify.sh or CI (docs/TESTING.md §1). One project for each run: the server
// takes a limited number of new AI connections and personal codes a day from one address.
import { defineConfig, devices } from "@playwright/test";
import base from "./playwright.config";

export default defineConfig({
  ...base,
  timeout: 90_000, // WebKit draws slowly on a computer without a graphics card
  projects: [
    { name: "firefox", use: { ...devices["Desktop Firefox"] }, testIgnore: /phone\.spec/ },
    { name: "webkit", use: { ...devices["Desktop Safari"] }, testIgnore: /phone\.spec/ },
    { name: "iphone", use: { ...devices["iPhone 15"], viewport: { width: 360, height: 740 } }, testMatch: /phone\.spec/ },
  ],
});
