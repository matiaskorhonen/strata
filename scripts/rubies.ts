// Reads and validates rubies/versions.toml, the one place a historic Ruby is
// described: where its tarball comes from, which sample/test.rb cases are
// known to fail, the version-specific data the smoke tests
// (scripts/test-ruby.mjs) and the browser tests (tests/e2e/ruby.spec.ts) run,
// notes on the version, and what each patch in rubies/patches/<version>/ is
// for. The types come from the schema below.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, TomlDate } from "smol-toml";
import * as v from "valibot";
import { rubyCommand, shellQuote } from "../src/rubies.ts";

// Shared with the page, which shows the list of versions.
export { rubyCommand, shellQuote };

export const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const versionsFile = join(root, "rubies", "versions.toml");
export const patchesDir = join(root, "rubies", "patches");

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

/**
 * GitHub-flavoured Markdown, for `notes` and a patch's `why`. Whatever renders
 * it adds the heading (`## Ruby <version>`), so it has no level 1 or 2
 * headings of its own (outside code blocks).
 */
const MARKDOWN_HEADING = "expected no # or ## headings (the renderer adds the heading; start subsections at ###)";
const markdown = v.pipe(
  text,
  v.check((s) => !/^ {0,3}#{1,2}(\s|$)/m.test(s.replace(/^ {0,3}(```|~~~)[\s\S]*?^ {0,3}\1/gm, "")), MARKDOWN_HEADING),
);

const DATE = "expected a release date, a TOML date such as 1995-12-21";
// A TOML local date, passed on as the YYYY-MM-DD string the page and the
// welcome show, and checked as one, so 1995-02-30 is rejected as well as
// 1995-13-01.
const date = v.pipe(
  v.custom<TomlDate>((x) => x instanceof TomlDate && x.isDate(), DATE),
  v.transform((d) => d.toISOString()),
  v.check((s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().slice(0, 10) === s, DATE),
);

const STATUS = "expected an exit status, 0 to 255";

const SCRIPT = "expected a script of non-empty lines";
/**
 * A multi-line string, split into lines (without the final newline) so the
 * e2e tests can type it line by line.
 */
const script = v.pipe(
  v.string(SCRIPT),
  v.transform((s) => s.replace(/\n$/, "").split("\n")),
  v.check((lines) => lines.every((line) => line.length > 0), SCRIPT),
);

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
  stdin: object({ script, output: text }),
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
  /** Whether it has the curses extension, with its demos in sample/curses/. */
  curses: v.optional(v.boolean("expected a boolean")),
  /** Bundled sample scripts for test:ruby. */
  samples: v.array(SampleCheck, "expected an array"),
});

const COMMAND = "expected a command name in lowercase letters";
const REPL_SCRIPT = "expected a path in the install directory, like sample/eval.rb";

const Repl = object({
  /** The command, without the version: `rbc` for `rbc-1.2.6`. */
  command: v.pipe(
    v.string(COMMAND),
    v.regex(/^[a-z]+$/, COMMAND),
    v.check((s) => s !== "ruby", "expected a command other than ruby"),
  ),
  /** What it runs, relative to /opt/ruby/<version>/. */
  script: v.pipe(v.string(REPL_SCRIPT), v.regex(/^[\w-]+(\/[\w-][\w.-]*)+$/, REPL_SCRIPT)),
  /** Whether it edits lines with the release's readline extension. */
  readline: v.optional(v.boolean("expected a boolean"), false),
});

const PATCH_FILE = "expected a file name like 0001-name.patch";
const UPSTREAM = "expected an all-ruby patch name, or an array of them";

const Patch = object({
  /** The file name in rubies/patches/<version>/. */
  file: v.pipe(v.string(PATCH_FILE), v.regex(/^\d+-[^/]+\.patch$/, PATCH_FILE)),
  /**
   * Markdown explaining the patch. Required unless `sameAs` is set, in which
   * case it holds only what differs.
   */
  why: v.optional(markdown),
  /** The version whose patch of the same name (after the number) this one repeats. */
  sameAs: v.optional(text),
  /** The all-ruby patch (or patches) this one corresponds to. */
  upstream: v.optional(
    v.custom<string | string[]>(
      (x) => (typeof x === "string" && x.length > 0) || (isStrings(x) && x.length > 0 && x.every((s) => s.length > 0)),
      UPSTREAM,
    ),
  ),
  /**
   * Markdown: how all-ruby handles this, with or without a patch of its own
   * ("FreeBSD only.", "all-ruby renames them in its Rakefile."). With neither
   * this nor `upstream`, the patch isn't in all-ruby.
   */
  upstreamNote: v.optional(markdown),
});

const RubyEntry = object({
  /** Names the Docker tag and the ruby-<version> command. */
  version: v.pipe(
    v.string(`expected a version matching ${VERSION} (it names Docker tags and commands)`),
    v.regex(VERSION, `expected a version matching ${VERSION} (it names Docker tags and commands)`),
  ),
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
  /**
   * The interactive Ruby the release ships, if any. It's installed as
   * <command>-<version>, and as irb-<version> for a release from before irb.
   */
  repl: v.optional(Repl),
  /** Markdown: what's odd about the version, and what isn't patched and why. */
  notes: markdown,
  checks: RubyChecks,
  /** The series in rubies/patches/<version>/, one entry per file, in order. */
  patches: v.optional(v.array(Patch, "expected an array"), []),
});

const Versions = object({ ruby: v.array(RubyEntry, "expected an array of [[ruby]] tables") });

export type SampleCheck = v.InferOutput<typeof SampleCheck>;
export type RubyChecks = v.InferOutput<typeof RubyChecks>;
export type RubyRepl = v.InferOutput<typeof Repl>;
export type RubyPatch = v.InferOutput<typeof Patch>;
export type RubyVersion = v.InferOutput<typeof RubyEntry>;

/** What irb-<version> prints to stderr when the release's REPL isn't irb (see rubies/repl.sh). */
export function irbNotice(version: string, { command, script }: RubyRepl): string {
  return command === "irb" ? "" : `Ruby ${version} has no irb: this is ${command}-${version}, its ${script}.\n`;
}

/** The *.patch files in rubies/patches/<version>/, in the order the Dockerfile applies them. */
export function patchFiles(version: string, dir = patchesDir): string[] {
  try {
    return readdirSync(join(dir, version))
      .filter((f) => f.endsWith(".patch"))
      .sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

/** A patch's name without its number, which `sameAs` matches on. */
const patchName = (file: string) => file.replace(/^\d+-/, "");

/** Where something is, as `"1.8.7".checks.samples[0].output`, naming the entry by its version. */
function where(data: unknown, path: Path): string {
  const format = (keys: Path) => keys.map((k) => (typeof k === "number" ? `[${k}]` : `.${k}`)).join("");
  const [first, index, ...rest] = path;
  if (first === undefined) return "(top level)";
  if (first !== "ruby" || typeof index !== "number") return format(path).slice(1);
  const ruby = isPlainObject(data) && Array.isArray(data.ruby) ? data.ruby[index] : undefined;
  const version = isPlainObject(ruby) && typeof ruby.version === "string" ? ruby.version : undefined;
  return (version === undefined ? `ruby[${index}]` : JSON.stringify(version)) + format(rest);
}

type Path = (string | number)[];

/** What the checks across entries find: duplicates, and patches against their directory and each other. */
function crossCheck(entries: RubyVersion[], listPatches: (version: string) => string[]): [Path, string][] {
  const problems: [Path, string][] = [];
  const seen = new Set<string>();
  /** The patch `sameAs` points to, or why it points nowhere. */
  const sameAsTarget = (version: string, patch: RubyPatch): { version: string; patch: RubyPatch } | string => {
    const target = entries.find((e) => e.version === patch.sameAs);
    if (patch.sameAs === version) return "names its own version";
    if (!target) return `no version ${JSON.stringify(patch.sameAs)}`;
    const name = patchName(patch.file);
    const found = target.patches.find((p) => patchName(p.file) === name);
    return found ? { version: target.version, patch: found } : `${JSON.stringify(target.version)} has no patch named <n>-${name}`;
  };
  entries.forEach(({ version, patches }, i) => {
    if (seen.has(version)) problems.push([["ruby", i, "version"], `duplicate version ${JSON.stringify(version)}`]);
    seen.add(version);

    const files = patches.map((p) => p.file);
    const expected = listPatches(version);
    if (files.join("\n") !== expected.join("\n")) {
      problems.push([
        ["ruby", i, "patches"],
        `expected one entry per file in rubies/patches/${version}/, in order: ${expected.join(", ") || "(none)"}`,
      ]);
    }

    patches.forEach((patch, j) => {
      if (patch.why === undefined && patch.sameAs === undefined) {
        problems.push([["ruby", i, "patches", j, "why"], "expected a non-empty string (required unless sameAs is set)"]);
      }
      if (patch.sameAs === undefined) return;
      const target = sameAsTarget(version, patch);
      if (typeof target === "string") {
        problems.push([["ruby", i, "patches", j, "sameAs"], target]);
        return;
      }
      // Follow the chain (1.2.6's is the same as 1.0's, which is the same as
      // 0.95's) to check it ends. A broken link further on is reported on
      // the patch that has it.
      const chain = [`${version}/${patchName(patch.file)}`];
      for (let next: typeof target | string = target; typeof next !== "string"; ) {
        const key = `${next.version}/${patchName(next.patch.file)}`;
        if (chain.includes(key)) {
          problems.push([["ruby", i, "patches", j, "sameAs"], `goes round in a circle: ${[...chain, key].join(" -> ")}`]);
          return;
        }
        chain.push(key);
        if (next.patch.sameAs === undefined) return;
        next = sameAsTarget(next.version, next.patch);
      }
    });
  });
  return problems;
}

export interface ParseOptions {
  /** The patch files a version has; rubies/patches/<version>/ by default. */
  listPatches?: (version: string) => string[];
}

/**
 * Checks parsed versions.toml data and returns its entries, in file order,
 * with `released` as YYYY-MM-DD and `checks.stdin.script` as lines. Throws
 * one error listing every problem found.
 */
export function parseVersions(data: unknown, { listPatches = (version) => patchFiles(version) }: ParseOptions = {}): RubyVersion[] {
  const invalid = (problems: string[]) => new Error(`Invalid rubies/versions.toml:\n  ${problems.join("\n  ")}`);
  const result = v.safeParse(Versions, data);
  if (!result.success) {
    // One value can fail several checks with the same message (an exit status of 1.5 fails two).
    const problems = result.issues.map((issue) => `${where(data, (issue.path ?? []).map((p) => p.key as string | number))}: ${issue.message}`);
    throw invalid([...new Set(problems)]);
  }
  const entries = result.output.ruby;
  if (!entries.length) throw invalid(["no versions"]);
  const problems = crossCheck(entries, listPatches);
  if (problems.length) throw invalid(problems.map(([path, message]) => `${where(data, path)}: ${message}`));
  return entries;
}

/** Every version in rubies/versions.toml, validated. */
export function loadVersions(file = versionsFile, options?: ParseOptions): RubyVersion[] {
  let data: unknown;
  try {
    data = parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`${file}: ${(err as Error).message}`, { cause: err });
  }
  return parseVersions(data, options);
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
