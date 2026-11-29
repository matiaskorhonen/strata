#!/usr/bin/env node
// Build a historic Ruby image (see build-ruby.mjs) and smoke test it in the
// container: its one-liner, its curses and readline extensions and its REPL
// where it has them, the bundled sample scripts listed under checks.samples,
// and the bundled sample/test.rb suite, which may only fail the cases listed
// under knownTestFailures (bugs in the release itself). All of these come
// from rubies/versions.toml. The suite is skipped for a version with
// testSuite: false.
//
// With no argument, tests every version in rubies/versions.toml.
import { spawnSync } from "node:child_process";
import { buildRuby } from "./build-ruby.mjs";
import { irbNotice, loadVersions, rubyCommand, selectVersions, shellQuote } from "./rubies.ts";

if (process.argv.length > 3) {
  console.error("usage: test-ruby.mjs [version]   (a version in rubies/versions.toml; default: all)");
  process.exit(2);
}

const expect = (want) => (out) =>
  out === want ? null : `expected ${JSON.stringify(want)}, got ${JSON.stringify(out)}`;

/** Runs every check for one version and returns how many failed. */
function testRuby(entry) {
  const { version, knownTestFailures, checks, repl } = entry;
  const tag = buildRuby(entry);
  const ruby = rubyCommand(version);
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
      console.log(`FAIL ${ruby} ${name}: ${problem}\n${out.replace(/^/gm, "    ")}`);
    } else {
      console.log(`ok   ${ruby} ${name}`);
    }
  }

  check("one-liner from -e", [ruby, "-e", checks.oneLiner.code], expect(checks.oneLiner.output));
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
  for (const { script, args = [], output } of checks.samples) {
    check(`sample/${script}`, [ruby, script, ...args], expect(output));
  }
  // Evaluating a local's value can move the array it's stored in, which 0.95
  // and 1.0 need a patch to survive. In every version's dialect.
  check(
    "assigns to a local what adds locals",
    [ruby, "-e", 'a = 0; b = 0; l = eval("q = 5; r = 6; s = 7; q + 1"); print(l, "\\n")'],
    expect("6\n"),
  );
  if (checks.curses) {
    check("sample/curses/", ["test", "-s", "curses/hello.rb"], expect(""));
    check("curses", [ruby, "-e", 'require "curses"; if defined? Curses.init_screen then print "loaded\\n" else print "missing\\n" end'], expect("loaded\n"));
  }
  if (repl) {
    // With an exit, as 1.4.6's readline spins at the end of a pipe (not of a terminal).
    const input = shellQuote(["def sq(n)", "  n * n", "end", "sq(9)", "exit", ""].join("\n"));
    const notice = irbNotice(version, repl);
    // <command>-<version> is the REPL itself; irb-<version> says when it isn't irb.
    const commands = new Map([[`irb-${version}`, notice], [`${repl.command}-${version}`, ""]]);
    for (const [command, want] of commands) {
      check(command, ["sh", "-c", `printf %s ${input} | timeout 120 ${command} 2>/tmp/err; status=$?; cat /tmp/err; exit $status`], (out) => {
        if (!/\b81$/m.test(out)) return "expected sq(9) to be 81";
        return out.includes("has no irb") === (want !== "") && out.includes(want) ? null : `expected the notice ${JSON.stringify(want)}`;
      });
    }
    if (repl.readline) {
      check("readline", [ruby, "-e", 'require "readline"; print defined?(Readline.readline) ? "loaded\\n" : "missing\\n"'], expect("loaded\n"));
    }
  }
  // test.rb runs "./ruby" (or, from 1.2, "./miniruby") and writes scratch files
  // in the current directory, as it expects to be run from the source tree by
  // "make test".
  const bin = `"$(command -v ${ruby})"`;
  const suite = `cd "$(mktemp -d)" && ln -s ${bin} ruby && ln -s ${bin} miniruby && ./ruby ${samples}/test.rb`;
  // Releases word the results differently: 0.95 prints "not ok <case>" and
  // "end of test"; 1.0 adds " -- <caller>" and "(test: <count>)" to those.
  // 0.49 ships a sample/test.rb, but it only prints its arguments.
  if (entry.testSuite !== false) {
    check("sample/test.rb", ["sh", "-c", suite], (out) => {
      const failures = [...out.matchAll(/^not ok (.+?)(?: -- .*)?$/gm)].map((m) => m[1]);
      const unexpected = failures.filter((f) => !knownTestFailures.includes(f));
      const fixed = knownTestFailures.filter((f) => !failures.includes(f));
      if (unexpected.length) return `unexpected failures: ${unexpected.join(", ")}`;
      if (fixed.length) return `expected failures passed (update knownTestFailures): ${fixed.join(", ")}`;
      // test.rb only prints this when nothing failed, so it's absent with known failures.
      if (!knownTestFailures.length && !/^end of test\b/m.test(out)) return "no 'end of test' line";
      // An uncaught exception stops the suite with "<path>/test.rb:<line>: <message>".
      const error = out.match(/^\S*test\.rb:\d+:.*$/m);
      if (error) return `suite aborted: ${error[0]}`;
      return null;
    });
  }

  console.log(failed ? `Ruby ${version}: ${failed} check(s) failed\n` : `Ruby ${version}: all checks passed\n`);
  return failed;
}

const failing = selectVersions(loadVersions(), process.argv[2]).filter((entry) => testRuby(entry) > 0);
if (failing.length) {
  console.log(`Failed: ${failing.map((e) => e.version).join(", ")}`);
  process.exit(1);
}
