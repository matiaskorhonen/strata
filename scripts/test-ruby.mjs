#!/usr/bin/env node
// Build a historic Ruby image (see build-ruby.mjs) and smoke test it in the
// container: a one-liner, two of the bundled sample scripts, and the bundled
// sample/test.rb suite, which may only fail the cases listed under
// knownTestFailures in rubies/versions.json (bugs in the release itself).
import { spawnSync } from "node:child_process";
import { buildRuby, loadVersion } from "./build-ruby.mjs";

const version = process.argv[2];
if (!version) {
  console.error("usage: test-ruby.mjs <version>   (a key in rubies/versions.json)");
  process.exit(2);
}

const { knownTestFailures = [] } = loadVersion(version);
const tag = buildRuby(version);
const ruby = `ruby-${version}`;
const samples = `/opt/ruby/${version}/sample`;

function run(...args) {
  const res = spawnSync(
    "docker",
    ["run", "--rm", "--platform", "linux/386", "--workdir", samples, tag, ...args],
    { encoding: "latin1" },
  );
  if (res.error) throw res.error;
  return { status: res.status, out: res.stdout + res.stderr };
}

let failed = 0;
function check(name, args, test) {
  const { status, out } = run(...args);
  const problem = status !== 0 ? `exited with status ${status}` : test(out);
  if (problem) {
    failed++;
    console.log(`FAIL ${name}: ${problem}\n${out.replace(/^/gm, "    ")}`);
  } else {
    console.log(`ok   ${name}`);
  }
}
const expect = (want) => (out) =>
  out === want ? null : `expected ${JSON.stringify(want)}, got ${JSON.stringify(out)}`;

check("print from -e", [ruby, "-e", 'print "hello\\n"'], expect("hello\n"));
// Not `uname -m`: on an x86_64 host the container runs natively and reports
// x86_64. Check the ELF header instead: 32-bit class (01) and machine EM_386 (3).
check(
  "i386 binary",
  ["sh", "-c", `f="$(readlink -f "$(command -v ${ruby})")"; od -An -tx1 -j4 -N1 "$f"; od -An -tu2 -j18 -N2 "$f"`],
  (out) => {
    const got = out.trim().split(/\s+/).join(" ");
    return got === "01 3" ? null : `expected ELF class 01 and machine 3, got ${JSON.stringify(got)}`;
  },
);
check("sample/fib.rb", [ruby, "fib.rb"], expect("6765\n"));
check("sample/sieve.rb", [ruby, "sieve.rb", "30"], expect("1, 2, 3, 5, 7, 11, 13, 17, 19, 23, 29\n"));
// test.rb runs "./ruby" and writes scratch files in the current directory, as
// it expects to be run from the source tree by "make test".
const suite = `cd "$(mktemp -d)" && ln -s "$(command -v ${ruby})" ruby && ./ruby ${samples}/test.rb`;
check("sample/test.rb", ["sh", "-c", suite], (out) => {
  const failures = [...out.matchAll(/^not ok (.+)$/gm)].map((m) => m[1]);
  const unexpected = failures.filter((f) => !knownTestFailures.includes(f));
  const fixed = knownTestFailures.filter((f) => !failures.includes(f));
  if (unexpected.length) return `unexpected failures: ${unexpected.join(", ")}`;
  if (fixed.length) return `expected failures passed (update knownTestFailures): ${fixed.join(", ")}`;
  // test.rb only prints this when nothing failed, so it's absent with known failures.
  if (!knownTestFailures.length && !/^end of test$/m.test(out)) return "no 'end of test' line";
  // An uncaught exception stops the suite with "test.rb:<line>: <message>".
  const error = out.match(/^test\.rb:\d+:.*$/m);
  if (error) return `suite aborted: ${error[0]}`;
  return null;
});

if (failed) {
  console.log(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log(`\nRuby ${version}: all checks passed`);
