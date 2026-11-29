import { resolve } from "node:path";
import { defineConfig, devices } from "@playwright/test";
import { noAssetWatchers } from "./tests/support/wrangler.ts";

const port = 5173;
// Set BASE_URL to run the tests against a server that's already up (the live
// site, or `pnpm preview`) instead of starting `astro dev`.
const baseURL = process.env.BASE_URL;

/**
 * The Worker and assets from `pnpm build` (run it first) under `wrangler dev`,
 * with the settings in tests/e2e/network/<env>.env. (`astro preview` runs the
 * same build but takes its settings only from .dev.vars.) The env file's path
 * is absolute: with --config in dist/server/, wrangler reads a relative one
 * from there and silently ignores it if it's missing. Without
 * --infer-origin-from-routes=false, the Worker would see every request as one
 * to the custom domain in wrangler.jsonc.
 */
const wranglerDev = (env: string, workerPort: number) => ({
  command: `pnpm exec wrangler dev --config dist/server/wrangler.json --port ${workerPort} --ip 127.0.0.1 --infer-origin-from-routes=false --env-file ${JSON.stringify(resolve(import.meta.dirname, `tests/e2e/network/${env}.env`))} --persist-to .wrangler/e2e-${env} --show-interactive-dev-session=false`,
  env: noAssetWatchers,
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
  // On CI, also write an HTML report for the workflow to upload.
  reporter: process.env.CI ? [["list"], ["github"], ["html", { open: "never" }]] : "list",
  // A test that passes on its second try is reported as flaky, with the first try's trace.
  retries: process.env.CI ? 1 : 0,
  use: {
    baseURL: baseURL ?? `http://localhost:${port}/`,
    trace: "retain-on-first-failure",
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] }, testIgnore: ["network.spec.ts", "cold-boot.spec.ts"] },
    // These run against the real build under `wrangler dev` (Turnstile
    // stubbed on 8787, and the real one at 8789) with Turnstile's test
    // keys, and a fixture server standing in for the outside world and, except
    // at 8789, for siteverify. They skip themselves when BASE_URL is set.
    {
      name: "network",
      use: { ...devices["Desktop Chrome"], baseURL: "http://localhost:8787/" },
      testMatch: ["network.spec.ts", "cold-boot.spec.ts"],
    },
  ],
  webServer: baseURL
    ? undefined
    : [
        // Networking is off here (no secrets) unless there's a .dev.vars.
        // --ignore-lock keeps the server in the foreground for Playwright to
        // stop: under a coding agent, Astro would otherwise move it into the
        // background and exit, which reads as the server failing to start.
        {
          command: `pnpm exec astro dev --port ${port} --ignore-lock`,
          url: `http://localhost:${port}/`,
          reuseExistingServer: !process.env.CI,
        },
        {
          command: "node tests/e2e/network/fixture-server.mjs 8790",
          url: "http://127.0.0.1:8790/health",
          reuseExistingServer: !process.env.CI,
        },
        wranglerDev("open", 8787),
        wranglerDev("real-turnstile", 8789),
      ],
});
