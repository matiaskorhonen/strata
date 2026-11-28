import { describe, expect, it } from "vitest";
import { loadVersions, parseVersions, selectVersions, shellQuote } from "../../scripts/rubies.mjs";

const entry = {
  released: "2001-02-03",
  url: "https://example.org/ruby-9.9.tar.gz",
  sha256: "a".repeat(64),
  checks: {
    oneLiner: { code: 'print "hi\\n"', output: "hi\n" },
    stdin: { script: ['print 1 + 1, "\\n"'], output: "2" },
    busyLoop: "loop do end",
    localOffset: 'print Time.now.strftime("%z"), "\\n"',
    samples: [{ script: "fib.rb", output: "6765\n" }],
  },
};

/** A copy of `entry` with `path` (dot-separated) set to `value`, or removed when undefined. */
function withField(path: string, value: unknown) {
  const copy = structuredClone(entry) as any;
  const keys = path.split(".");
  const last = keys.pop()!;
  const parent = keys.reduce((obj, key) => obj[key], copy);
  if (value === undefined) delete parent[last];
  else parent[last] = value;
  return copy;
}

describe("parseVersions", () => {
  it("returns the entries in file order, with knownTestFailures defaulted", () => {
    const parsed = parseVersions({ "9.9": entry, "1.0": { ...entry, knownTestFailures: ["x"] } });
    expect(parsed.map((e) => e.version)).toEqual(["9.9", "1.0"]);
    expect(parsed[0]).toEqual({ version: "9.9", knownTestFailures: [], ...entry });
    expect(parsed[1].knownTestFailures).toEqual(["x"]);
  });

  it.each([
    ["url", undefined, '"9.9".url: expected a non-empty string'],
    ["released", undefined, '"9.9".released: expected a release date, YYYY-MM-DD'],
    ["released", "Dec 1995", '"9.9".released: expected a release date, YYYY-MM-DD'],
    ["released", "1995-02-30", '"9.9".released: expected a release date, YYYY-MM-DD'],
    ["sha256", "abc", '"9.9".sha256: expected 64 lowercase hex digits'],
    ["knownTestFailures", "array 2", '"9.9".knownTestFailures: expected an array of strings'],
    ["testSuite", "no", '"9.9".testSuite: expected a boolean'],
    ["checks", undefined, '"9.9".checks: expected an object'],
    ["checks.oneLiner", undefined, '"9.9".checks.oneLiner: expected an object'],
    ["checks.oneLiner.output", "", '"9.9".checks.oneLiner.output: expected a non-empty string'],
    ["checks.stdin.script", [], '"9.9".checks.stdin.script: expected a non-empty array'],
    ["checks.busyLoop", undefined, '"9.9".checks.busyLoop: expected a non-empty string'],
    ["checks.localOffset", undefined, '"9.9".checks.localOffset: expected a non-empty string'],
    ["checks.interruptStatus", "1", '"9.9".checks.interruptStatus: expected an exit status, 0 to 255'],
    ["checks.interruptStatus", 256, '"9.9".checks.interruptStatus: expected an exit status, 0 to 255'],
    ["checks.samples", undefined, '"9.9".checks.samples: expected an array'],
    ["checks.samples", [{ script: "fib.rb", args: [30] }], '"9.9".checks.samples[0].args: expected an array of strings'],
  ])("rejects a bad %s", (path, value, message) => {
    expect(() => parseVersions({ "9.9": withField(path, value) })).toThrow(message);
  });

  it("lists every problem at once", () => {
    const bad = withField("url", undefined);
    delete bad.sha256;
    expect(() => parseVersions({ "9.9": bad })).toThrow(/\.url: .*\n.*\.sha256: /);
  });

  it("rejects versions that can't name a Docker tag", () => {
    expect(() => parseVersions({ "Ruby 1.0": entry })).toThrow(/"Ruby 1\.0": version must match/);
  });

  it("rejects a file that isn't an object of versions", () => {
    expect(() => parseVersions([entry])).toThrow(/expected an object keyed by version/);
    expect(() => parseVersions({})).toThrow(/no versions/);
  });
});

describe("selectVersions", () => {
  const entries = parseVersions({ "9.9": entry, "1.0": entry });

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

describe("rubies/versions.json", () => {
  it("is valid", () => {
    expect(loadVersions().length).toBeGreaterThan(0);
  });
});

describe("shellQuote", () => {
  it("quotes single quotes", () => {
    expect(shellQuote(`print 'a', "\\n"`)).toBe(`'print '\\''a'\\'', "\\n"'`);
  });
});
