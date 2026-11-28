// A Vite plugin that serves `virtual:strata/rubies`: the Rubies in
// rubies/versions.toml, validated by scripts/rubies.ts, with only what the
// page needs (src/rubies.ts's WelcomeRuby). The rest, notes and patch
// descriptions included, stays out of the client bundle.
import type { Plugin } from "vite";
import type { WelcomeRuby } from "../src/rubies.ts";
import { loadVersions, patchesDir, versionsFile } from "./rubies.ts";

const id = "virtual:strata/rubies";
const resolved = "\0" + id;

export function rubies(): Plugin {
  return {
    name: "strata:rubies",
    resolveId(source) {
      if (source === id) return resolved;
    },
    load(source) {
      if (source !== resolved) return;
      // Rebuilt when the file, or a patch directory it's checked against, changes.
      this.addWatchFile(versionsFile);
      this.addWatchFile(patchesDir);
      const page: WelcomeRuby[] = loadVersions().map(({ version, released, checks }) => ({
        version,
        released,
        checks: { oneLiner: { code: checks.oneLiner.code } },
      }));
      return `export default ${JSON.stringify(page)};`;
    },
  };
}
