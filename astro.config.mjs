// @ts-check
// The pages in src/pages/ are prerendered to static files; only the
// endpoints that say `prerender = false` (/session and /proxy) run in the
// Worker. See "Running locally" in the README, and docs/networking.md.
import cloudflare from "@astrojs/cloudflare";
import { defineConfig } from "astro/config";
import { rubies } from "./scripts/rubies-vite.ts";

/**
 * libv86.mjs reaches for fs, crypto and perf_hooks only once it has detected
 * Node, so in the browser those imports never run. Resolving them to an empty
 * module keeps Vite from warning about (and emitting stubs for) each one.
 * @returns {import("vite").Plugin}
 */
function v86NodeBuiltins() {
  const builtins = new Set(["fs", "crypto", "perf_hooks", "node:crypto", "node:fs/promises"]);
  const empty = "\0strata:v86-node-builtin";
  return {
    name: "strata:v86-node-builtins",
    enforce: "pre",
    applyToEnvironment: (environment) => environment.name === "client",
    resolveId(id, importer) {
      if (builtins.has(id) && importer?.includes("/node_modules/v86/")) return empty;
    },
    load(id) {
      if (id === empty) return "export default {};";
    },
  };
}

export default defineConfig({
  // For the absolute URLs in the pages' Open Graph metadata.
  site: "https://strata.matiaskorhonen.fi",
  adapter: cloudflare({
    // Figlet (src/components/Figlet.astro) reads its fonts with node:fs.
    prerenderEnvironment: "node",
    // No images to transform, so no IMAGES binding.
    imageService: "passthrough",
  }),
  // Astro's sessions would need a KV namespace. (Our session cookies, in
  // src/server/session.ts, are unrelated.)
  session: false,
  security: {
    // Astro's CSRF check would refuse the guest's form-encoded and text/plain
    // POSTs that come without an Origin header. handleSession and handleProxy
    // only accept same-origin fetch()es (Sec-Fetch-Site and Sec-Fetch-Dest).
    checkOrigin: false,
  },
  // Compressing drops the space between a line's last word and an inline tag
  // that starts the next ("in a<a …>wterm</a>").
  compressHTML: false,
  // It would take keyboard focus and clicks from the terminal and the e2e tests.
  devToolbar: { enabled: false },
  vite: {
    plugins: [v86NodeBuiltins(), rubies()],
    build: {
      target: "es2022",
      // v86 and wterm are about 575 KB together.
      chunkSizeWarningLimit: 700,
    },
  },
});
