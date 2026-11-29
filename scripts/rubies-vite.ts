// A Vite plugin that serves `virtual:strata/rubies`: the Rubies in
// rubies/versions.toml, validated by scripts/rubies.ts, with only what the
// page needs (src/rubies.ts's WelcomeRuby). The rest, notes and patch
// descriptions included, stays out of the client bundle.
import { join } from "node:path";
import type { Plugin } from "vite";
import type { WelcomeRuby } from "../src/rubies.ts";
import { loadVersions, patchesDir, patchFiles, versionsFile } from "./rubies.ts";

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
      // Rebuilt when the file, or a patch it's checked against, changes. Only
      // files: in dev, Vite adds each watched path to the module's imports,
      // and a directory can't be resolved as one, which broke every page that
      // imports this module.
      const versions = loadVersions();
      this.addWatchFile(versionsFile);
      for (const { version } of versions) {
        for (const file of patchFiles(version)) this.addWatchFile(join(patchesDir, version, file));
      }
      const page: WelcomeRuby[] = versions.map(({ version, released, checks, repl }) => ({
        version,
        released,
        checks: { oneLiner: { code: checks.oneLiner.code } },
        irb: repl !== undefined,
      }));
      return `export default ${JSON.stringify(page)};`;
    },
  };
}
