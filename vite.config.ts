import { fileURLToPath } from "node:url";
import figlet, { type FontName } from "figlet";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";
import versions from "./rubies/versions.json" with { type: "json" };
import { rubyCommand } from "./src/rubies.ts";

const page = (path: string) => fileURLToPath(new URL(path, import.meta.url));

const escapeHtml = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/**
 * Renders `<pre data-figlet="Text"></pre>` as ASCII art at build time (and on
 * every dev request), so the page ships the art as plain text with no figlet
 * in the bundle. `data-font` picks a figlet font; ANSI Shadow by default.
 */
function figletHtml(): Plugin {
  return {
    name: "strata:figlet",
    transformIndexHtml(html) {
      return html.replace(/<pre([^>]*?)\sdata-figlet="([^"]*)"([^>]*)><\/pre>/g, (_, before, text, after) => {
        const font = /\sdata-font="([^"]*)"/.exec(before + after)?.[1] ?? "ANSI Shadow";
        // Fonts reserve a descender row, so the art usually ends with a blank
        // line that would read as padding under it.
        const lines = figlet.textSync(text, { font: font as FontName }).split("\n");
        while (lines.length && !lines[0].trim()) lines.shift();
        while (lines.length && !lines.at(-1)!.trim()) lines.pop();
        // The widest line, so the stylesheet can scale the art to fit.
        const cols = Math.max(0, ...lines.map((l) => l.length));
        const label = text.replace(/\s+/g, " ").trim();
        return `<pre${before}${after} role="img" aria-label="${escapeHtml(label)}" style="--ascii-cols: ${cols}">${escapeHtml(lines.join("\n"))}</pre>`;
      });
    },
  };
}

/** Fills `<!-- rubies -->` with the Rubies in rubies/versions.json, oldest first. */
function rubiesHtml(): Plugin {
  return {
    name: "strata:rubies",
    transformIndexHtml(html) {
      const items = Object.entries(versions)
        .sort(([, a], [, b]) => a.released.localeCompare(b.released))
        .map(
          ([version, { released }]) =>
            `<li><code>${escapeHtml(rubyCommand(version))}</code> <span class="dim">released <time datetime="${released}">${released}</time></span></li>`,
        );
      return html.replace("<!-- rubies -->", items.join("\n"));
    },
  };
}

/**
 * libv86.mjs reaches for fs, crypto and perf_hooks only once it has detected
 * Node, so in the browser those imports never run. Resolving them to an empty
 * module keeps Vite from warning about (and emitting stubs for) each one.
 */
function v86NodeBuiltins(): Plugin {
  const builtins = new Set(["fs", "crypto", "perf_hooks", "node:crypto", "node:fs/promises"]);
  const empty = "\0strata:v86-node-builtin";
  return {
    name: "strata:v86-node-builtins",
    enforce: "pre",
    resolveId(id, importer) {
      if (builtins.has(id) && importer?.includes("/node_modules/v86/")) return empty;
    },
    load(id) {
      if (id === empty) return "export default {};";
    },
  };
}

export default defineConfig({
  // Relative asset URLs so dist/ can be served from any path.
  base: "./",
  plugins: [figletHtml(), rubiesHtml(), v86NodeBuiltins()],
  build: {
    target: "es2022",
    // public/ (BIOS images and the guest's 9p store) is copied verbatim.
    copyPublicDir: true,
    // v86 and ghostty-web (which inlines its wasm) are about 1 MB together.
    chunkSizeWarningLimit: 1500,
    rollupOptions: {
      // The home page, and the VM's terminal under vm/.
      input: { home: page("./index.html"), vm: page("./vm/index.html") },
    },
  },
  test: {
    include: ["tests/unit/**/*.test.ts", "tests/integration/**/*.test.ts"],
  },
});
