import { defineConfig, devices } from "@playwright/test";

const port = 5173;
// Set BASE_URL to run the tests against a server that's already up (the live
// site, or `pnpm preview:worker`) instead of starting Vite.
const baseURL = process.env.BASE_URL;

export default defineConfig({
  testDir: "tests/e2e",
  // Booting Debian under emulation takes a while, especially on CI.
  timeout: 5 * 60_000,
  expect: { timeout: 30_000 },
  fullyParallel: false,
  workers: 1,
  // On CI, also write an HTML report for the workflow to upload on failure.
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: baseURL ?? `http://localhost:${port}/`,
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: baseURL
    ? undefined
    : {
        command: `pnpm exec vite --port ${port} --strictPort`,
        url: `http://localhost:${port}/`,
        reuseExistingServer: !process.env.CI,
      },
});
