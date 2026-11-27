// Runs the guest's strata-clock script (images/debian/clock/) on the host,
// reading lines from stdin, with a temporary directory standing in for / and
// a stub `date` that logs what it was asked to set instead of setting it.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = join(import.meta.dirname, "../../images/debian/clock/strata-clock");
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "strata-clock-"));
  for (const zone of ["Etc/UTC", "UTC", "Asia/Kolkata", "America/New_York"]) {
    const file = join(root, "usr/share/zoneinfo", zone);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "TZif");
  }
  mkdirSync(join(root, "usr/share/zoneinfo/America/Indiana"));
  mkdirSync(join(root, "etc"));
  writeFileSync(join(root, "etc/passwd"), "root::0:0::/root:/bin/sh\n");
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin/date"), `#!/bin/sh\necho "$*" >>"${root}/date.log"\n`);
  chmodSync(join(root, "bin/date"), 0o755);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function clock(...lines: string[]) {
  const res = spawnSync("sh", [script], {
    input: lines.map((l) => `${l}\n`).join(""),
    env: {
      PATH: `${join(root, "bin")}:/usr/bin:/bin`,
      STRATA_CLOCK_ROOT: root,
      STRATA_CLOCK_STDIO: "1",
    },
    encoding: "utf8",
  });
  expect(res.stderr).toBe("");
  return res.stdout.split("\n").filter(Boolean);
}

const localtime = () => readlinkSync(join(root, "etc/localtime"));
const timezone = () => readFileSync(join(root, "etc/timezone"), "utf8");
const dateCalls = () => readFileSync(join(root, "date.log"), "utf8").split("\n").filter(Boolean);

describe("strata-clock", () => {
  it("sets the clock from Unix seconds and acknowledges it", () => {
    expect(clock("1700000000.123")).toEqual(["ok 1700000000.123"]);
    expect(dateCalls()).toEqual(["-u -s @1700000000.123"]);
  });

  it("points /etc/localtime at a known zone and writes /etc/timezone", () => {
    expect(clock("tz Asia/Kolkata")).toEqual(["tz ok Asia/Kolkata"]);
    expect(localtime()).toBe("/usr/share/zoneinfo/Asia/Kolkata");
    expect(timezone()).toBe("Asia/Kolkata\n");
  });

  it("replaces the zone it set before", () => {
    expect(clock("tz Asia/Kolkata", "tz America/New_York", "tz UTC")).toEqual([
      "tz ok Asia/Kolkata",
      "tz ok America/New_York",
      "tz ok UTC",
    ]);
    expect(localtime()).toBe("/usr/share/zoneinfo/UTC");
  });

  it("falls back to UTC for an unknown zone", () => {
    expect(clock("tz Asia/Kolkata", "tz Mars/Olympus_Mons")).toEqual(["tz ok Asia/Kolkata", "tz unknown"]);
    expect(localtime()).toBe("/usr/share/zoneinfo/UTC");
    expect(timezone()).toBe("UTC\n");
  });

  it("refuses names outside the zoneinfo directory, and directories", () => {
    for (const name of [
      "../../etc/passwd",
      "../../../../etc/passwd",
      "/etc/passwd",
      "Asia/../Asia/Kolkata",
      "America/Indiana",
      "Asia/Kolkata/",
      "Asia//Kolkata",
      "Asia/Kolkata;touch x",
      "",
    ]) {
      expect(clock(`tz Asia/Kolkata`, `tz ${name}`), JSON.stringify(name)).toEqual(["tz ok Asia/Kolkata", "tz unknown"]);
      expect(localtime(), JSON.stringify(name)).toBe("/usr/share/zoneinfo/UTC");
    }
  });

  it("ignores empty lines and garbage, and keeps applying the lines after them", () => {
    expect(
      clock("", "garbage", "tz", "tzAsia/Kolkata", "1700000000; rm -rf /", "-1", "tz ../x", "1700000001", "tz Asia/Kolkata", "1700000002"),
    ).toEqual(["tz unknown", "ok 1700000001", "tz ok Asia/Kolkata", "ok 1700000002"]);
    expect(dateCalls()).toEqual(["-u -s @1700000001", "-u -s @1700000002"]);
    expect(localtime()).toBe("/usr/share/zoneinfo/Asia/Kolkata");
  });
});
