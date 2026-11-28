import { defineConfig } from "vitest/config";

// A plain config, not Astro's getViteConfig(): the tests import src/ and
// src/server/ modules directly, not .astro files or cloudflare:workers.
export default defineConfig({
  test: {
    include: ["tests/unit/**/*.test.ts", "tests/integration/**/*.test.ts"],
  },
});
