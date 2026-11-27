import { defineConfig, devices } from "@playwright/test";

const port = 5173;
// Set BASE_URL to run the tests against a server that's already up (the live
// site, or `pnpm preview:worker`) instead of starting Vite.
const baseURL = process.env.BASE_URL;

/** `wrangler dev` serving dist/ (run `pnpm build` first) with the settings in tests/e2e/network/<env>.env. */
const wranglerDev = (env: string, workerPort: number) => ({
  command: `pnpm exec wrangler dev --port ${workerPort} --ip 127.0.0.1 --env-file tests/e2e/network/${env}.env --persist-to .wrangler/e2e-${env} --show-interactive-dev-session=false`,
  url: `http://localhost:${workerPort}/vm/`,
  reuseExistingServer: !process.env.CI,
  timeout: 60_000,
});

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
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] }, testIgnore: "network.spec.ts" },
    // Guest networking needs the Worker, so these run under `wrangler dev`
    // (allowlist off on 8787, on at 8788) with Turnstile's test keys, and a
    // fixture server standing in for the outside world. They skip themselves
    // when BASE_URL is set.
    {
      name: "network",
      use: { ...devices["Desktop Chrome"], baseURL: "http://localhost:8787/" },
      testMatch: "network.spec.ts",
    },
  ],
  webServer: baseURL
    ? undefined
    : [
        {
          command: `pnpm exec vite --port ${port} --strictPort`,
          url: `http://localhost:${port}/`,
          reuseExistingServer: !process.env.CI,
        },
        {
          command: "node tests/e2e/network/fixture-server.mjs 8790",
          url: "http://127.0.0.1:8790/health",
          reuseExistingServer: !process.env.CI,
        },
        wranglerDev("open", 8787),
        wranglerDev("allowlist", 8788),
      ],
});
