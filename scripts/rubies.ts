// Reads and validates rubies/versions.json, the one place a historic Ruby is
// described: where its tarball comes from, which sample/test.rb cases are
// known to fail, and the version-specific data the smoke tests
// (scripts/test-ruby.mjs) and the browser tests (tests/e2e/ruby.spec.ts) run.
// The types come from the schema below.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as v from "valibot";
import { rubyCommand, shellQuote } from "../src/rubies.ts";

// Shared with the page, which shows the list of versions.
export { rubyCommand, shellQuote };

export const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const versionsFile = join(root, "rubies", "versions.json");

// Versions name Docker tags (strata/ruby-<v>), paths and commands (ruby-<v>).
const VERSION = /^[0-9a-z][0-9a-z._-]*$/;

const isPlainObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const isStrings = (x: unknown): x is string[] => Array.isArray(x) && x.every((s) => typeof s === "string");

/**
 * v.object, but only for plain objects (not arrays), and reporting a missing
 * entry with the message its own schema gives undefined, so `.url` says
 * "expected a non-empty string" whether it's missing or wrong.
 */
function object<const E extends v.ObjectEntries>(entries: E) {
  const message = "expected an object";
  return v.pipe(
    v.custom<Record<string, unknown>>(isPlainObject, message),
    v.object(entries, (issue) => {
      const key = issue.path?.at(-1)?.key;
      const schema = typeof key === "string" ? entries[key] : undefined;
      return (schema && v.safeParse(schema, undefined).issues?.[0].message) ?? message;
    }),
  );
}

const text = v.pipe(v.string("expected a non-empty string"), v.nonEmpty("expected a non-empty string"));
// Arrays of strings are reported as a whole (`.args`, not `.args[0]`).
const strings = v.custom<string[]>(isStrings, "expected an array of strings");

const DATE = "expected a release date, YYYY-MM-DD";
// A real calendar date, so 1995-02-30 is rejected as well as 1995-13-01.
const date = v.pipe(
  v.string(DATE),
  v.check((s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s, DATE),
);

const STATUS = "expected an exit status, 0 to 255";

const SampleCheck = object({
  /** A file in the release's sample/ directory, run from that directory. */
  script: text,
  args: v.optional(strings),
  /** The exact stdout and stderr expected. */
  output: text,
});

const RubyChecks = object({
  /** Run with `ruby-<v> -e`; `output` is the exact output expected. */
  oneLiner: object({ code: text, output: text }),
  /** Lines typed on stdin, ended with Ctrl-D; `output` is the first line printed. */
  stdin: object({
    script: v.custom<string[]>(
      (x) => isStrings(x) && x.length > 0 && x.every((line) => line.length > 0),
      "expected a non-empty array of non-empty lines",
    ),
    output: text,
  }),
  /** Code for `-e` that never finishes, for the Ctrl-C test. */
  busyLoop: text,
  /**
   * Code for `-e` that prints the UTC offset of `Time.now` like `date +%z`
   * (e.g. `+0530`), for the time zone test.
   */
  localOffset: text,
  /**
   * The exit status after Ctrl-C: 130 (killed by SIGINT) when omitted. Ruby 1.0
   * raises Interrupt instead, and exits with 1.
   */
  interruptStatus: v.optional(v.pipe(v.number(STATUS), v.integer(STATUS), v.minValue(0, STATUS), v.maxValue(255, STATUS))),
  /**
   * Code for `-e` that makes a plain HTTP GET with whatever this version has
   * and prints the whole response, run as `ruby -e <code> <host> <path>`,
   * for the networking test. Omitted for versions with nothing usable (0.95
   * has no socket extension).
   */
  http: v.optional(text),
  /** Bundled sample scripts for test:ruby. */
  samples: v.array(SampleCheck, "expected an array"),
});

const RubyEntry = object({
  /** Release date, YYYY-MM-DD, shown in the page's welcome. */
  released: date,
  url: text,
  sha256: v.pipe(v.string("expected 64 lowercase hex digits"), v.regex(/^[0-9a-f]{64}$/, "expected 64 lowercase hex digits")),
  /** sample/test.rb cases that fail because of bugs in the release itself. */
  knownTestFailures: v.optional(strings, []),
  /**
   * false for a release whose sample/test.rb isn't a test suite (0.49's
   * prints its arguments), so test:ruby doesn't run it.
   */
  testSuite: v.optional(v.boolean("expected a boolean")),
  checks: RubyChecks,
});

const Versions = v.record(
  v.pipe(v.string(), v.regex(VERSION, `version must match ${VERSION} (it names Docker tags and commands)`)),
  RubyEntry,
);

export type SampleCheck = v.InferOutput<typeof SampleCheck>;
export type RubyChecks = v.InferOutput<typeof RubyChecks>;
export type RubyVersion = { version: string } & v.InferOutput<typeof RubyEntry>;

/** Where an issue is, as `"1.8.7".checks.samples[0].output`. */
function where(issue: v.BaseIssue<unknown>): string {
  const [first, ...rest] = issue.path ?? [];
  return JSON.stringify(first?.key) + rest.map((p) => (typeof p.key === "number" ? `[${p.key}]` : `.${p.key}`)).join("");
}

/**
 * Checks parsed versions.json data and returns it as an array of entries, in
 * file order. Throws one error listing every problem found.
 */
export function parseVersions(data: unknown): RubyVersion[] {
  if (!isPlainObject(data)) throw new Error("rubies/versions.json: expected an object keyed by version");
  const result = v.safeParse(Versions, data);
  const invalid = (problems: string[]) => new Error(`Invalid rubies/versions.json:\n  ${problems.join("\n  ")}`);
  // One value can fail several checks with the same message (an exit status of 1.5 fails two).
  if (!result.success) throw invalid([...new Set(result.issues.map((issue) => `${where(issue)}: ${issue.message}`))]);
  const entries = Object.entries(result.output).map(([version, entry]) => ({ version, ...entry }));
  if (!entries.length) throw invalid(["no versions"]);
  return entries;
}

/** Every version in rubies/versions.json, validated. */
export function loadVersions(file = versionsFile): RubyVersion[] {
  return parseVersions(JSON.parse(readFileSync(file, "utf8")));
}

/**
 * The entries a script should handle: all of them with no argument, or just
 * the named one, which must exist.
 */
export function selectVersions(entries: RubyVersion[], version?: string): RubyVersion[] {
  if (version === undefined) return entries;
  const entry = entries.find((e) => e.version === version);
  if (!entry) {
    throw new Error(
      `Unknown Ruby version ${JSON.stringify(version)}; known: ${entries.map((e) => e.version).join(", ")}`,
    );
  }
  return [entry];
}
