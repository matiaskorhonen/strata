// Runs the guest's strata-control script (images/debian/control/) on the host,
// reading lines from stdin, with a temporary directory standing in for / and
// a stub `date` that logs what it was asked to set instead of setting it.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = join(import.meta.dirname, "../../images/debian/control/strata-control");
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "strata-control-"));
  const etc = ["Etc/GMT-14", "Etc/GMT-5", "Etc/GMT+3", "Etc/GMT+12", "Etc/GMT-10"];
  for (const zone of ["Etc/UTC", "UTC", "Asia/Kolkata", "America/New_York", ...etc]) {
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
      STRATA_CONTROL_ROOT: root,
      STRATA_CONTROL_STDIO: "1",
      STRATA_NET_TIMEOUT: "1",
      STRATA_CONSOLE: "/dev/console-stub",
      STRATA_DISK_WAIT: "0",
    },
    encoding: "utf8",
  });
  expect(res.stderr).toBe("");
  return res.stdout.split("\n").filter(Boolean);
}

const localtime = () => readlinkSync(join(root, "etc/localtime"));
const timezone = () => readFileSync(join(root, "etc/timezone"), "utf8");
const dateCalls = () => readFileSync(join(root, "date.log"), "utf8").split("\n").filter(Boolean);

describe("strata-control", () => {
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

  describe("with the browser's UTC offset", () => {
    it("prefers the named zone", () => {
      expect(clock("tz Asia/Kolkata +0530")).toEqual(["tz ok Asia/Kolkata"]);
      expect(localtime()).toBe("/usr/share/zoneinfo/Asia/Kolkata");
    });

    it("falls back to the Etc zone for a whole-hour offset, with the sign flipped", () => {
      for (const [line, zone] of [
        ["tz Mars/Olympus_Mons +0500", "Etc/GMT-5"],
        ["tz - -0300", "Etc/GMT+3"],
        ["tz - +1000", "Etc/GMT-10"],
        ["tz - +1400", "Etc/GMT-14"],
        ["tz - -1200", "Etc/GMT+12"],
        ["tz - +0000", "Etc/UTC"],
        ["tz - -0000", "Etc/UTC"],
      ]) {
        expect(clock(line), line).toEqual([`tz ok ${zone}`]);
        expect(localtime(), line).toBe(`/usr/share/zoneinfo/${zone}`);
        expect(timezone(), line).toBe(`${zone}\n`);
      }
    });

    it("falls back to UTC when there's no Etc zone for the offset", () => {
      for (const line of [
        "tz - +0530", // no fractional-hour Etc zones
        "tz - +0545",
        "tz - +1500", // out of range
        "tz - +0100", // in range, but not in this fixture
        "tz - 0500",
        "tz - +5",
        "tz - +05:00",
        "tz - +0500 extra",
        "tz - ../../etc/passwd",
        "tz ../../etc/passwd +0500x",
      ]) {
        expect(clock("tz Asia/Kolkata", line), line).toEqual(["tz ok Asia/Kolkata", "tz unknown"]);
        expect(localtime(), line).toBe("/usr/share/zoneinfo/UTC");
      }
    });

    it("never lets a bad name reach the zoneinfo directory, even with a good offset", () => {
      expect(clock("tz ../../etc/passwd +0500")).toEqual(["tz ok Etc/GMT-5"]);
      expect(localtime()).toBe("/usr/share/zoneinfo/Etc/GMT-5");
    });
  });
});

/**
 * A guest with NIC `iface` and stand-ins for systemctl and
 * systemd-networkd-wait-online. Starting or restarting networkd "leases"
 * `address` with DNS server `dns` (no lease if address is undefined), and
 * every call is logged to net.log.
 */
function fakeNetwork({ iface = "enp0s5", address, dns = "192.168.86.1" }: { iface?: string | null; address?: string; dns?: string }) {
  mkdirSync(join(root, "sys/class/net/lo"), { recursive: true });
  writeFileSync(join(root, "sys/class/net/lo/ifindex"), "1\n");
  if (iface) {
    mkdirSync(join(root, "sys/class/net", iface));
    writeFileSync(join(root, "sys/class/net", iface, "ifindex"), "2\n");
  }
  mkdirSync(join(root, "run/systemd/netif/leases"), { recursive: true });
  mkdirSync(join(root, "lib/systemd"), { recursive: true });
  const log = `echo "$(basename "$0") $*" >>"${root}/net.log"`;
  const lease = address
    ? `printf 'ADDRESS=%s\\nNETMASK=255.255.255.0\\nDNS=%s\\n' '${address}' '${dns}' >"${root}/run/systemd/netif/leases/2"`
    : ":";
  const stub = (path: string, body: string) => {
    writeFileSync(join(root, path), `#!/bin/sh\n${log}\n${body}\n`);
    chmodSync(join(root, path), 0o755);
  };
  stub(
    "bin/systemctl",
    `case "$*" in
       "is-active --quiet systemd-networkd.service") [ -e "${root}/networkd.running" ] ;;
       "start systemd-networkd.service" | "restart systemd-networkd.service") touch "${root}/networkd.running"; ${lease} ;;
       *) exit 1 ;;
     esac`,
  );
  stub("lib/systemd/systemd-networkd-wait-online", `[ -f "${root}/run/systemd/netif/leases/2" ]`);
}

const netCalls = () => readFileSync(join(root, "net.log"), "utf8").split("\n").filter(Boolean);

describe("strata-control net up", () => {
  it("starts networkd, waits for a lease and points resolv.conf at its DNS server", () => {
    fakeNetwork({ address: "192.168.86.100" });
    expect(clock("net up")).toEqual(["net ok 192.168.86.100"]);
    expect(readFileSync(join(root, "etc/resolv.conf"), "utf8")).toBe("nameserver 192.168.86.1\n");
    expect(netCalls()).toEqual([
      "systemctl is-active --quiet systemd-networkd.service",
      "systemctl start systemd-networkd.service",
      "systemd-networkd-wait-online --interface=enp0s5 --ipv4 --timeout=1",
    ]);
  });

  it("restarts a running networkd for a new lease on a repeated net up", () => {
    fakeNetwork({ address: "192.168.86.100" });
    expect(clock("net up", "net up")).toEqual(["net ok 192.168.86.100", "net ok 192.168.86.100"]);
    expect(netCalls().filter((c) => /^systemctl (re)?start/.test(c))).toEqual([
      "systemctl start systemd-networkd.service",
      "systemctl restart systemd-networkd.service",
    ]);
  });

  it("answers net failed without a lease or a NIC", () => {
    fakeNetwork({});
    expect(clock("net up")).toEqual(["net failed"]);
    rmSync(join(root, "sys"), { recursive: true });
    fakeNetwork({ iface: null, address: "192.168.86.100" });
    expect(clock("net up")).toEqual(["net failed"]);
  });

  it("doesn't let a bad lease reach resolv.conf", () => {
    fakeNetwork({ address: "192.168.86.100", dns: "1.2.3.4;evil" });
    expect(clock("net up")).toEqual(["net ok 192.168.86.100"]);
    expect(() => readFileSync(join(root, "etc/resolv.conf"))).toThrow();
  });

  it("keeps applying the time lines after net up and garbage", () => {
    fakeNetwork({ address: "192.168.86.100" });
    expect(clock("net up", "net", "net down", "net up now", "1700000000", "tz Asia/Kolkata", "net up", "1700000001")).toEqual([
      "net ok 192.168.86.100",
      "ok 1700000000",
      "tz ok Asia/Kolkata",
      "net ok 192.168.86.100",
      "ok 1700000001",
    ]);
  });

  describe("size", () => {
    // A stub stty that logs what it was asked to set.
    const sttyCalls = () => {
      try {
        return readFileSync(join(root, "stty.log"), "utf8").split("\n").filter(Boolean);
      } catch {
        return [];
      }
    };
    beforeEach(() => {
      writeFileSync(join(root, "bin/stty"), `#!/bin/sh\necho "$*" >>"${root}/stty.log"\n`);
      chmodSync(join(root, "bin/stty"), 0o755);
    });

    it("sets the console's window size, without answering", () => {
      expect(clock("size 112 40", "size 63 30")).toEqual([]);
      expect(sttyCalls()).toEqual(["-F /dev/console-stub cols 112 rows 40", "-F /dev/console-stub cols 63 rows 30"]);
    });

    it("ignores sizes that aren't two whole numbers from 1 to 999", () => {
      const bad = ["size", "size 80", "size 80 24 1", "size 0 24", "size 80 0", "size 080 24", "size 1000 24",
        "size -1 24", "size 80 24;reboot", "size 8.5 24", "size * *", "size 80  24x"];
      expect(clock(...bad, "1700000000")).toEqual(["ok 1700000000"]);
      expect(sttyCalls()).toEqual([]);
    });

    it("keeps applying the time lines after a size", () => {
      expect(clock("size 80 24", "1700000000")).toEqual(["ok 1700000000"]);
      expect(sttyCalls()).toEqual(["-F /dev/console-stub cols 80 rows 24"]);
    });
  });

  describe("disk up", () => {
    const disk = () => join(root, "dev/sda");
    const diskCalls = () => {
      try {
        return readFileSync(join(root, "disk.log"), "utf8").split("\n").filter(Boolean);
      } catch {
        return [];
      }
    };
    const vm = (name: string) => readFileSync(join(root, "proc/sys/vm", name), "utf8");

    /**
     * Stand-ins for the tools disk up runs, logging to disk.log. The disk is
     * a 2 MiB file of zeros at /dev/sda (cmp, the real one, reads its first
     * MiB). blkid reports the type in fstype, mkfs.ext4 writes ext4 there,
     * e2fsck exits with fsck.rc, and mount makes mountpoint succeed, unless
     * mount.fails exists.
     */
    beforeEach(() => {
      mkdirSync(join(root, "dev"));
      writeFileSync(disk(), new Uint8Array(2 * 1024 * 1024));
      mkdirSync(join(root, "proc/sys/vm"), { recursive: true });
      const log = `echo "$(basename "$0") $*" >>"${root}/disk.log"`;
      const stub = (name: string, body: string) => {
        writeFileSync(join(root, "bin", name), `#!/bin/sh\n${log}\n${body}\n`);
        chmodSync(join(root, "bin", name), 0o755);
      };
      stub("mountpoint", `[ -e "${root}/mounted" ]`);
      stub("blockdev", ":");
      stub("modprobe", ":");
      stub("blkid", `[ -f "${root}/fstype" ] || exit 2; cat "${root}/fstype"`);
      stub("mkfs.ext4", `echo ext4 >"${root}/fstype"`);
      stub("e2fsck", `exit $(cat "${root}/fsck.rc" 2>/dev/null || echo 0)`);
      stub("mount", `[ ! -e "${root}/mount.fails" ] && touch "${root}/mounted"`);
    });

    it("formats a blank disk and mounts it at /root/work", () => {
      expect(clock("disk up")).toEqual(["disk ok"]);
      expect(diskCalls()).toEqual([
        `mountpoint -q ${root}/root/work`,
        `blockdev --flushbufs ${disk()}`,
        "modprobe -q ext4",
        `blkid -p -o value -s TYPE ${disk()}`,
        `mkfs.ext4 -q -F -T default -m 0 -L strata ${disk()}`,
        `mount -t ext4 -o noatime,commit=1 ${disk()} ${root}/root/work`,
      ]);
      expect(vm("dirty_expire_centisecs")).toBe("100\n");
      expect(vm("dirty_writeback_centisecs")).toBe("100\n");
    });

    it("checks and mounts a disk that already has a filesystem, without formatting it", () => {
      writeFileSync(join(root, "fstype"), "ext4\n");
      writeFileSync(join(root, "fsck.rc"), "1");
      expect(clock("disk up")).toEqual(["disk ok"]);
      const calls = diskCalls().map((c) => c.split(" ")[0]);
      expect(calls).toEqual(["mountpoint", "blockdev", "modprobe", "blkid", "e2fsck", "mount"]);
      expect(diskCalls()).toContain(`e2fsck -p ${disk()}`);
    });

    it("just answers on a repeated disk up", () => {
      expect(clock("disk up", "disk up")).toEqual(["disk ok", "disk ok"]);
      expect(diskCalls().filter((c) => /^(mkfs|mount )/.test(c))).toHaveLength(2);
      expect(diskCalls().at(-1)).toBe(`mountpoint -q ${root}/root/work`);
    });

    it("fails without a disk", () => {
      rmSync(disk());
      expect(clock("disk up")).toEqual(["disk failed"]);
      expect(diskCalls()).toEqual([`mountpoint -q ${root}/root/work`]);
    });

    it("won't format a disk with something on it that isn't a filesystem", () => {
      const data = new Uint8Array(2 * 1024 * 1024);
      data[4096] = 1;
      writeFileSync(disk(), data);
      expect(clock("disk up")).toEqual(["disk failed"]);
      expect(diskCalls().some((c) => c.startsWith("mkfs"))).toBe(false);
    });

    it("won't touch a disk with another filesystem on it", () => {
      writeFileSync(join(root, "fstype"), "vfat\n");
      expect(clock("disk up")).toEqual(["disk failed"]);
      expect(diskCalls().some((c) => /^(mkfs|e2fsck|mount )/.test(c))).toBe(false);
    });

    it("fails if e2fsck can't fix the filesystem, or it won't mount", () => {
      writeFileSync(join(root, "fstype"), "ext4\n");
      writeFileSync(join(root, "fsck.rc"), "4");
      expect(clock("disk up")).toEqual(["disk failed"]);
      expect(diskCalls().some((c) => c.startsWith("mount "))).toBe(false);
      writeFileSync(join(root, "fsck.rc"), "0");
      writeFileSync(join(root, "mount.fails"), "");
      expect(clock("disk up")).toEqual(["disk failed"]);
    });

    it("keeps applying the time lines after disk up and garbage", () => {
      expect(
        clock("disk", "disk down", "disk up now", "disk upp", "1700000000", "disk up", "tz Asia/Kolkata", "disk up", "1700000001"),
      ).toEqual(["ok 1700000000", "disk ok", "tz ok Asia/Kolkata", "disk ok", "ok 1700000001"]);
      expect(diskCalls().filter((c) => c.startsWith("mkfs"))).toHaveLength(1);
    });
  });
});
