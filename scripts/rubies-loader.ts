// The content loader for the `rubies` collection (src/content.config.ts): the
// Rubies in rubies/versions.toml, validated by scripts/rubies.ts, with their
// Markdown rendered, for the version pages (src/pages/rubies/[version].astro)
// and the VM page's sidebar (src/components/RubySidebar.astro).
// The collection is only read while prerendering, so none of it is in the
// client bundle.
import { sep } from "node:path";
import type { Loader } from "astro/loaders";
import { rubyPath } from "../src/rubies.ts";
import { loadVersions, patchesDir, type RubyPatch, type RubyVersion, versionsFile } from "./rubies.ts";

const REPOSITORY = "https://github.com/matiaskorhonen/strata/blob/main/";

/** A patch with its Markdown rendered to HTML, and where to read it. */
export type RubyPagePatch = Pick<RubyPatch, "file" | "sameAs"> & {
  /** The patch file on GitHub. */
  url: string;
  whyHtml?: string;
  /** The all-ruby patches it corresponds to. */
  upstream: string[];
  upstreamNoteHtml?: string;
};

/** What a version's page shows. */
export type RubyPage = Pick<RubyVersion, "version" | "released" | "url" | "sha256" | "knownTestFailures"> & {
  /** The one-liner to try it with. */
  oneLiner: string;
  notesHtml: string;
  patches: RubyPagePatch[];
};

/**
 * Points the links in rendered notes at the site or GitHub: `#ruby-<version>`
 * at that version's page, and paths, which are relative to rubies/, at the
 * file in the repository (see "Markdown in `notes` and `why`" in
 * rubies/README.md).
 */
export function resolveLinks(html: string, versions: string[]): string {
  return html.replace(/(<a\s[^>]*?href=")([^"]*)"/g, (_, before: string, href: string) => {
    const version = href.startsWith("#ruby-") ? href.slice("#ruby-".length) : undefined;
    if (version !== undefined && versions.includes(version)) return `${before}${rubyPath(version)}"`;
    if (href.startsWith("#")) return `${before}${href}"`;
    return `${before}${new URL(href, `${REPOSITORY}rubies/`)}"`;
  });
}

export function rubiesLoader(): Loader {
  return {
    name: "strata:rubies",
    async load({ store, parseData, renderMarkdown, watcher, logger }) {
      const sync = async () => {
        // Read before clearing, so an invalid file leaves the last good entries.
        const entries = loadVersions();
        const versions = entries.map((e) => e.version);
        const render = async (markdown: string) => resolveLinks((await renderMarkdown(markdown)).html, versions);
        const renderOptional = async (markdown?: string) => (markdown === undefined ? undefined : render(markdown));

        const pages = await Promise.all(
          entries.map(
            async ({ version, released, url, sha256, knownTestFailures, notes, checks, patches }): Promise<RubyPage> => ({
              version,
              released,
              url,
              sha256,
              knownTestFailures,
              oneLiner: checks.oneLiner.code,
              notesHtml: await render(notes),
              patches: await Promise.all(
                patches.map(async ({ file, why, sameAs, upstream, upstreamNote }) => ({
                  file,
                  sameAs,
                  url: `${REPOSITORY}rubies/patches/${version}/${file}`,
                  whyHtml: await renderOptional(why),
                  upstream: upstream === undefined ? [] : [upstream].flat(),
                  upstreamNoteHtml: await renderOptional(upstreamNote),
                })),
              ),
            }),
          ),
        );
        store.clear();
        for (const page of pages) store.set({ id: page.version, data: await parseData({ id: page.version, data: page }) });
      };

      await sync();

      // In dev, when the file or a patch it's checked against changes.
      watcher?.add([versionsFile, patchesDir]);
      watcher?.on("all", (_event, path) => {
        if (path !== versionsFile && !path.startsWith(patchesDir + sep)) return;
        sync().catch((err: Error) => logger.error(err.message));
      });
    },
  };
}
