// Reads and validates rubies/versions.json, the one place a historic Ruby is
// described: where its tarball comes from, which sample/test.rb cases are
// known to fail, and the version-specific data the smoke tests
// (scripts/test-ruby.mjs) and the browser tests (tests/e2e/ruby.spec.ts) run.
// Types are in rubies.d.mts.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { rubyCommand, shellQuote } from "../src/rubies.ts";

// Shared with the page, which shows the list of versions.
export { rubyCommand, shellQuote };

export const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const versionsFile = join(root, "rubies", "versions.json");

// Versions name Docker tags (strata/ruby-<v>), paths and commands (ruby-<v>).
const VERSION = /^[0-9a-z][0-9a-z._-]*$/;

/**
 * Checks parsed versions.json data and returns it as an array of entries, in
 * file order. Throws one error listing every problem found.
 */
export function parseVersions(data) {
  const problems = [];
  const at = (path, message) => problems.push(`${path}: ${message}`);
  const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
  const isString = (v) => typeof v === "string" && v.length > 0;
  // A real calendar date, so 1995-02-30 is rejected as well as 1995-13-01.
  const isDate = (v) =>
    typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) &&
    !Number.isNaN(Date.parse(v)) &&
    new Date(v).toISOString().slice(0, 10) === v;
  const isStrings = (v) => Array.isArray(v) && v.every((s) => typeof s === "string");

  function string(obj, key, path) {
    if (!isString(obj[key])) at(`${path}.${key}`, "expected a non-empty string");
  }
  function object(obj, key, path) {
    if (isObject(obj[key])) return obj[key];
    at(`${path}.${key}`, "expected an object");
    return null;
  }

  if (!isObject(data)) throw new Error("rubies/versions.json: expected an object keyed by version");
  const entries = [];
  for (const [version, entry] of Object.entries(data)) {
    const path = JSON.stringify(version);
    if (!VERSION.test(version)) {
      at(path, `version must match ${VERSION} (it names Docker tags and commands)`);
    }
    if (!isObject(entry)) {
      at(path, "expected an object");
      continue;
    }

    string(entry, "url", path);
    if (!isDate(entry.released)) {
      at(`${path}.released`, "expected a release date, YYYY-MM-DD");
    }
    if (!/^[0-9a-f]{64}$/.test(entry.sha256 ?? "")) {
      at(`${path}.sha256`, "expected 64 lowercase hex digits");
    }
    if (entry.knownTestFailures !== undefined && !isStrings(entry.knownTestFailures)) {
      at(`${path}.knownTestFailures`, "expected an array of strings");
    }
    if (entry.testSuite !== undefined && typeof entry.testSuite !== "boolean") {
      at(`${path}.testSuite`, "expected a boolean");
    }

    const checks = object(entry, "checks", path);
    if (checks) {
      const oneLiner = object(checks, "oneLiner", `${path}.checks`);
      if (oneLiner) {
        string(oneLiner, "code", `${path}.checks.oneLiner`);
        string(oneLiner, "output", `${path}.checks.oneLiner`);
      }
      const stdin = object(checks, "stdin", `${path}.checks`);
      if (stdin) {
        const lines = stdin.script;
        if (!Array.isArray(lines) || !lines.length || !lines.every(isString)) {
          at(`${path}.checks.stdin.script`, "expected a non-empty array of non-empty lines");
        }
        string(stdin, "output", `${path}.checks.stdin`);
      }
      string(checks, "busyLoop", `${path}.checks`);
      string(checks, "localOffset", `${path}.checks`);
      const status = checks.interruptStatus;
      if (status !== undefined && !(Number.isInteger(status) && status >= 0 && status <= 255)) {
        at(`${path}.checks.interruptStatus`, "expected an exit status, 0 to 255");
      }
      if (checks.http !== undefined && !isString(checks.http)) {
        at(`${path}.checks.http`, "expected a non-empty string");
      }
      const samples = checks.samples;
      if (!Array.isArray(samples)) {
        at(`${path}.checks.samples`, "expected an array");
      } else {
        samples.forEach((sample, i) => {
          const p = `${path}.checks.samples[${i}]`;
          if (!isObject(sample)) return at(p, "expected an object");
          string(sample, "script", p);
          if (sample.args !== undefined && !isStrings(sample.args)) at(`${p}.args`, "expected an array of strings");
          string(sample, "output", p);
        });
      }
    }

    entries.push({ version, knownTestFailures: [], ...entry });
  }
  if (!entries.length && !problems.length) problems.push("no versions");
  if (problems.length) {
    throw new Error(`Invalid rubies/versions.json:\n  ${problems.join("\n  ")}`);
  }
  return entries;
}

/** Every version in rubies/versions.json, validated. */
export function loadVersions(file = versionsFile) {
  return parseVersions(JSON.parse(readFileSync(file, "utf8")));
}

/**
 * The entries a script should handle: all of them with no argument, or just
 * the named one, which must exist.
 */
export function selectVersions(entries, version) {
  if (version === undefined) return entries;
  const entry = entries.find((e) => e.version === version);
  if (!entry) {
    throw new Error(
      `Unknown Ruby version ${JSON.stringify(version)}; known: ${entries.map((e) => e.version).join(", ")}`,
    );
  }
  return [entry];
}

