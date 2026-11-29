import { parse, TomlDate } from "smol-toml";
import { describe, expect, it } from "vitest";
import { irbNotice, loadVersions, parseVersions, patchFiles, selectVersions, shellQuote, versionsFile } from "../../scripts/rubies.ts";

const entry = {
  version: "9.9",
  released: new TomlDate("2001-02-03"),
  url: "https://example.org/ruby-9.9.tar.gz",
  sha256: "a".repeat(64),
  notes: "Nothing odd.\n",
  checks: {
    oneLiner: { code: 'print "hi\\n"', output: "hi\n" },
    stdin: { script: 'print 1 + 1, "\\n"\n', output: "2" },
    busyLoop: "loop do end",
    localOffset: 'print Time.now.strftime("%z"), "\\n"',
    samples: [{ script: "fib.rb", output: "6765\n" }],
  },
};

/** A copy of `entry` with `path` (dot-separated) set to `value`, or removed when undefined. */
function withField(path: string, value: unknown, base: object = entry) {
  const copy = structuredClone(base) as any;
  copy.released = (base as any).released;
  const keys = path.split(".");
  const last = keys.pop()!;
  const parent = keys.reduce((obj, key) => obj[key], copy);
  if (value === undefined) delete parent[last];
  else parent[last] = value;
  return copy;
}

const noPatches = { listPatches: () => [] };
const parseOne = (e: object) => parseVersions({ ruby: [e] }, noPatches);

describe("parseVersions", () => {
  it("returns the entries in file order, normalised, with defaults", () => {
    const parsed = parseVersions({ ruby: [entry, { ...entry, version: "1.0", knownTestFailures: ["x"] }] }, noPatches);
    expect(parsed.map((e) => e.version)).toEqual(["9.9", "1.0"]);
    expect(parsed[0]).toEqual({
      ...entry,
      released: "2001-02-03",
      knownTestFailures: [],
      patches: [],
      checks: { ...entry.checks, stdin: { script: ['print 1 + 1, "\\n"'], output: "2" } },
    });
    expect(parsed[1].knownTestFailures).toEqual(["x"]);
  });

  it("reads TOML as written in rubies/versions.toml", () => {
    const [parsed] = parseVersions(
      parse(`
[[ruby]]
version = "9.9"
released = 2001-02-03
url = "https://example.org/ruby-9.9.tar.gz"
sha256 = "${"a".repeat(64)}"
notes = '''
Nothing odd.
'''

[ruby.checks]
oneLiner = { code = 'print "hi\\n"', output = "hi\\n" }
busyLoop = 'loop do end'
localOffset = 'print Time.now.strftime("%z"), "\\n"'

[ruby.checks.stdin]
script = '''
def f(n)
  n
end
'''
output = "2"

[[ruby.checks.samples]]
script = "fib.rb"
output = "6765\\n"
`),
      noPatches,
    );
    expect(parsed.released).toBe("2001-02-03");
    expect(parsed.checks.oneLiner).toEqual({ code: 'print "hi\\n"', output: "hi\n" });
    expect(parsed.checks.stdin.script).toEqual(["def f(n)", "  n", "end"]);
    expect(parsed.notes).toBe("Nothing odd.\n");
  });

  it.each([
    ["url", undefined, '"9.9".url: expected a non-empty string'],
    ["released", undefined, '"9.9".released: expected a release date'],
    ["released", "2001-02-03", '"9.9".released: expected a release date'],
    ["released", new TomlDate("2001-02-03T04:05:06Z"), '"9.9".released: expected a release date'],
    ["sha256", "abc", '"9.9".sha256: expected 64 lowercase hex digits'],
    ["knownTestFailures", "array 2", '"9.9".knownTestFailures: expected an array of strings'],
    ["testSuite", "no", '"9.9".testSuite: expected a boolean'],
    ["notes", undefined, '"9.9".notes: expected a non-empty string'],
    ["notes", "## Ruby 9.9\n\nOdd.", '"9.9".notes: expected no # or ## headings'],
    ["checks", undefined, '"9.9".checks: expected an object'],
    ["checks.oneLiner", undefined, '"9.9".checks.oneLiner: expected an object'],
    ["checks.oneLiner.output", "", '"9.9".checks.oneLiner.output: expected a non-empty string'],
    ["checks.stdin.script", "", '"9.9".checks.stdin.script: expected a script of non-empty lines'],
    ["checks.stdin.script", "a\n\nb\n", '"9.9".checks.stdin.script: expected a script of non-empty lines'],
    ["checks.stdin.script", ["a"], '"9.9".checks.stdin.script: expected a script of non-empty lines'],
    ["checks.busyLoop", undefined, '"9.9".checks.busyLoop: expected a non-empty string'],
    ["checks.localOffset", undefined, '"9.9".checks.localOffset: expected a non-empty string'],
    ["checks.interruptStatus", "1", '"9.9".checks.interruptStatus: expected an exit status, 0 to 255'],
    ["checks.interruptStatus", 256, '"9.9".checks.interruptStatus: expected an exit status, 0 to 255'],
    ["checks.curses", "yes", '"9.9".checks.curses: expected a boolean'],
    ["checks.samples", undefined, '"9.9".checks.samples: expected an array'],
    ["checks.samples", [{ script: "fib.rb", args: [30] }], '"9.9".checks.samples[0].args: expected an array of strings'],
    ["repl", "irb", '"9.9".repl: expected an object'],
    ["repl", { command: "irb-9.9", script: "bin/irb" }, '"9.9".repl.command: expected a command name in lowercase letters'],
    ["repl", { command: "ruby", script: "bin/irb" }, '"9.9".repl.command: expected a command other than ruby'],
    ["repl", { command: "irb", script: "/bin/irb" }, '"9.9".repl.script: expected a path in the install directory'],
    ["repl", { command: "irb", script: "../bin/irb" }, '"9.9".repl.script: expected a path in the install directory'],
    ["repl", { command: "irb", script: "bin/irb", readline: "yes" }, '"9.9".repl.readline: expected a boolean'],
    ["patches", [{ file: "fix.patch", why: "x" }], '"9.9".patches[0].file: expected a file name like 0001-name.patch'],
    ["patches", [{ file: "0001-a.patch", why: "" }], '"9.9".patches[0].why: expected a non-empty string'],
    ["patches", [{ file: "0001-a.patch", why: "x", upstream: [] }], '"9.9".patches[0].upstream: expected an all-ruby patch name'],
  ])("rejects a bad %s", (path, value, message) => {
    expect(() => parseOne(withField(path, value))).toThrow(message);
  });

  it("reads a REPL, without readline by default", () => {
    const repl = { command: "rbc", script: "sample/rbc.rb" };
    expect(parseOne({ ...entry, repl })[0].repl).toEqual({ ...repl, readline: false });
  });

  it("allows # in code blocks and ### subsections in notes", () => {
    const notes = "### Building\n\n```ruby\n# a comment\n```\n";
    expect(parseOne({ ...entry, notes })[0].notes).toBe(notes);
  });

  it("lists every problem at once", () => {
    const bad = withField("url", undefined);
    delete bad.sha256;
    expect(() => parseOne(bad)).toThrow(/\.url: .*\n.*\.sha256: /);
  });

  it("names an entry without a usable version by its index", () => {
    expect(() => parseOne(withField("version", undefined))).toThrow("ruby[0].version: expected a version matching");
    expect(() => parseOne(withField("version", "Ruby 1.0"))).toThrow('"Ruby 1.0".version: expected a version matching');
  });

  it("rejects a duplicate version", () => {
    expect(() => parseVersions({ ruby: [entry, entry] }, noPatches)).toThrow('"9.9".version: duplicate version "9.9"');
  });

  it("rejects a file that isn't an array of [[ruby]] tables", () => {
    expect(() => parseVersions({ "9.9": entry })).toThrow(/ruby: expected an array of \[\[ruby\]\] tables/);
    expect(() => parseVersions({ ruby: [] })).toThrow(/no versions/);
  });
});

describe("parseVersions patches", () => {
  const files: Record<string, string[]> = {
    "1.0": ["0001-fix-io.patch", "0002-fix-glob.patch"],
    "2.0": ["0001-fix-glob.patch"],
  };
  const listPatches = (version: string) => files[version] ?? [];
  const one = { ...entry, version: "1.0", patches: [{ file: "0001-fix-io.patch", why: "io" }, { file: "0002-fix-glob.patch", why: "glob" }] };
  const two = (patch: object) => ({ ...entry, version: "2.0", patches: [{ file: "0001-fix-glob.patch", ...patch }] });

  it("accepts patches that match their directory, and sameAs a patch of the same name", () => {
    const parsed = parseVersions({ ruby: [one, two({ sameAs: "1.0", upstream: ["glob-a", "glob-b"] })] }, { listPatches });
    expect(parsed[1].patches).toEqual([{ file: "0001-fix-glob.patch", sameAs: "1.0", upstream: ["glob-a", "glob-b"] }]);
  });

  it("rejects patches that don't match the directory", () => {
    const missing = { ...one, patches: one.patches.slice(0, 1) };
    const message = '"1.0".patches: expected one entry per file in rubies/patches/1.0/, in order: 0001-fix-io.patch, 0002-fix-glob.patch';
    expect(() => parseVersions({ ruby: [missing] }, { listPatches })).toThrow(message);
    const reordered = { ...one, patches: [...one.patches].reverse() };
    expect(() => parseVersions({ ruby: [reordered] }, { listPatches })).toThrow(message);
    expect(() => parseVersions({ ruby: [{ ...entry, patches: one.patches }] }, { listPatches })).toThrow(
      '"9.9".patches: expected one entry per file in rubies/patches/9.9/, in order: (none)',
    );
  });

  it("requires why without sameAs", () => {
    expect(() => parseVersions({ ruby: [one, two({})] }, { listPatches })).toThrow(
      '"2.0".patches[0].why: expected a non-empty string (required unless sameAs is set)',
    );
  });

  it.each([
    ["an unknown version", "3.0", 'no version "3.0"'],
    ["its own version", "2.0", "names its own version"],
    ["a version without that patch", "9.9", '"9.9" has no patch named <n>-fix-glob.patch'],
  ])("rejects a sameAs that names %s", (_, sameAs, message) => {
    expect(() => parseVersions({ ruby: [one, entry, two({ sameAs })] }, { listPatches })).toThrow(
      `"2.0".patches[0].sameAs: ${message}`,
    );
  });

  it("rejects sameAs links that go round in a circle", () => {
    const circular = { ...one, patches: [one.patches[0], { file: "0002-fix-glob.patch", sameAs: "2.0" }] };
    expect(() => parseVersions({ ruby: [circular, two({ sameAs: "1.0" })] }, { listPatches })).toThrow(
      '"1.0".patches[1].sameAs: goes round in a circle: 1.0/fix-glob.patch -> 2.0/fix-glob.patch -> 1.0/fix-glob.patch',
    );
  });
});

describe("selectVersions", () => {
  const entries = parseVersions({ ruby: [entry, { ...entry, version: "1.0" }] }, noPatches);

  it("selects every version with no argument", () => {
    expect(selectVersions(entries).map((e) => e.version)).toEqual(["9.9", "1.0"]);
  });

  it("selects just the named version", () => {
    expect(selectVersions(entries, "1.0").map((e) => e.version)).toEqual(["1.0"]);
  });

  it("rejects an unknown version, listing the known ones", () => {
    expect(() => selectVersions(entries, "2.0")).toThrow('Unknown Ruby version "2.0"; known: 9.9, 1.0');
  });
});

describe("rubies/versions.toml", () => {
  it("is valid, and its patches match rubies/patches/", () => {
    expect(loadVersions().length).toBeGreaterThan(0);
  });

  it("names the file when it can't be read", () => {
    expect(() => loadVersions(`${versionsFile}.missing`)).toThrow(/versions\.toml\.missing: /);
  });

  it("lists only .patch files, in order", () => {
    expect(patchFiles("1.2.6")).toEqual([
      "0001-io-glibc-read-data-pending.patch",
      "0002-error-glibc-sys-nerr.patch",
      "0003-st-unsigned-numhash.patch",
    ]);
    expect(patchFiles("no-such-version")).toEqual([]);
  });
});

describe("irbNotice", () => {
  it("names what irb-<version> runs when it isn't irb", () => {
    expect(irbNotice("1.2.6", { command: "rbc", script: "sample/rbc.rb", readline: false })).toBe(
      "Ruby 1.2.6 has no irb: this is rbc-1.2.6, its sample/rbc.rb.\n",
    );
    expect(irbNotice("1.4.6", { command: "irb", script: "sample/irb.rb", readline: true })).toBe("");
  });
});

describe("shellQuote", () => {
  it("quotes single quotes", () => {
    expect(shellQuote(`print 'a', "\\n"`)).toBe(`'print '\\''a'\\'', "\\n"'`);
  });
});
