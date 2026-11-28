// Types for rubies.mjs, so the TypeScript tests can import it.

export interface SampleCheck {
  /** A file in the release's sample/ directory, run from that directory. */
  script: string;
  args?: string[];
  /** The exact stdout and stderr expected. */
  output: string;
}

export interface RubyChecks {
  /** Run with `ruby-<v> -e`; `output` is the exact output expected. */
  oneLiner: { code: string; output: string };
  /** Lines typed on stdin, ended with Ctrl-D; `output` is the first line printed. */
  stdin: { script: string[]; output: string };
  /** Code for `-e` that never finishes, for the Ctrl-C test. */
  busyLoop: string;
  /**
   * Code for `-e` that prints the UTC offset of `Time.now` like `date +%z`
   * (e.g. `+0530`), for the time zone test.
   */
  localOffset: string;
  /**
   * The exit status after Ctrl-C: 130 (killed by SIGINT) when omitted. Ruby 1.0
   * raises Interrupt instead, and exits with 1.
   */
  interruptStatus?: number;
  /**
   * Code for `-e` that makes a plain HTTP GET with whatever this version has
   * and prints the whole response, run as `ruby -e <code> <host> <path>`,
   * for the networking test. Omitted for versions with nothing usable (0.95
   * has no socket extension).
   */
  http?: string;
  /** Bundled sample scripts for test:ruby. */
  samples: SampleCheck[];
}

export interface RubyVersion {
  version: string;
  /** Release date, YYYY-MM-DD, shown in the page's welcome. */
  released: string;
  url: string;
  sha256: string;
  /** sample/test.rb cases that fail because of bugs in the release itself. */
  knownTestFailures: string[];
  /**
   * false for a release whose sample/test.rb isn't a test suite (0.49's
   * prints its arguments), so test:ruby doesn't run it.
   */
  testSuite?: boolean;
  checks: RubyChecks;
}

export const root: string;
export const versionsFile: string;
export function parseVersions(data: unknown): RubyVersion[];
export function loadVersions(file?: string): RubyVersion[];
export function selectVersions(entries: RubyVersion[], version?: string): RubyVersion[];
export function rubyCommand(version: string): string;
export function shellQuote(s: string): string;
