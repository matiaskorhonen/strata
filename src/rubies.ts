// Helpers for the historic Rubies in rubies/versions.toml that the page needs
// as well as the build scripts. No imports, so scripts/rubies.ts (under
// Node) and the page can both use it.

/** The command a version is installed as, in its image and in the guest. */
export function rubyCommand(version: string): string {
  return `ruby-${version}`;
}

/** Where a version's page is on the site. */
export function rubyPath(version: string): string {
  return `/rubies/${version}/`;
}

/**
 * A patch's name without its number, which `sameAs` matches on, and its anchor
 * on the version's page.
 */
export function patchName(file: string): string {
  return file.replace(/^\d+-/, "");
}

/** Quotes a string as one word for a POSIX shell. */
export function shellQuote(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

/** What the welcome needs to know about one version. */
export interface WelcomeRuby {
  version: string;
  /** Release date, YYYY-MM-DD. */
  released: string;
  checks: { oneLiner: { code: string } };
  /** Whether it has an irb-<version> command. */
  irb?: boolean;
}

const BOLD = (s: string) => `\x1b[1m${s}\x1b[22m`;
const DIM = (s: string) => `\x1b[2m${s}\x1b[22m`;

/**
 * The few lines the page prints above the first prompt: every Ruby with its
 * release date, oldest first, a one-liner to try with the newest, which
 * have an irb-<version>, where the bundled samples are, with `disk`, whether
 * files in the persistent disk's mount are kept and how to get files in and
 * out, and with `network`, a note on what the network can do. Lines end in
 * CRLF, ready for the terminal.
 */
export function welcomeText(
  rubies: WelcomeRuby[],
  { network = false, disk }: { network?: boolean; disk?: { mount: string; kept: boolean } } = {},
): string {
  const sorted = [...rubies].sort((a, b) => a.released.localeCompare(b.released));
  const width = Math.max(...sorted.map((r) => rubyCommand(r.version).length));
  const newest = sorted.at(-1)!;
  const firstIrb = sorted.find((r) => r.irb);
  const lines = [
    "Historic Rubies, running in your browser:",
    ...sorted.map((r) => `  ${BOLD(rubyCommand(r.version).padEnd(width))}  ${DIM(`released ${r.released}`)}`),
    `Try: ${BOLD(`${rubyCommand(newest.version)} -e ${shellQuote(newest.checks.oneLiner.code)}`)}`,
    ...(firstIrb ? [`For an interactive Ruby, run ${BOLD("irb-<version>")} (from ${firstIrb.version} on).`] : []),
    `Each release's example scripts are in ${BOLD("~/samples/<version>/")}.`,
    ...(disk
      ? [
          disk.kept
            ? `Files in ${BOLD(`${disk.mount}/`)} are kept in this browser; everything else is lost when you leave.`
            : `Files in ${BOLD(`${disk.mount}/`)} won't be kept this time (see the top of the page).`,
          `Drop files on the page to upload them there; ${BOLD("download FILE")} saves to your computer.`,
      ]
      : []),
    ...(network ? [DIM("Plain HTTP requests are enabled, through this site's proxy.")] : []),
    "",
  ];
  return lines.join("\r\n") + "\r\n";
}
