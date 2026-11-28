#!/usr/bin/env node
// Boot a built guest image in v86 under Node, wait for its root shell on the
// serial console, and save the emulator state so the page can skip booting:
//
//   public/images/<name>/state.bin.zst   zstd-compressed v86 state
//   public/images/<name>/state.json      manifest (see src/state.ts)
//
// Run by `pnpm build:image` after every image build, so the state always
// matches the image. Adapted from v86's tools/docker/debian/build-state-9p.js.
import { createRequire } from "node:module";
import { readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { constants, zstdCompress } from "node:zlib";
import { promisify } from "node:util";
import { V86 } from "v86";
import { DISK_MOUNT, GuestDisk } from "../src/disk.ts";
import { attachFileChannel, plainConsolePorts } from "../src/files.ts";
import {
  CONTROL_SERIAL,
  diskBytes,
  endsWithPrompt,
  guests,
  stripEscapes,
  syncClock,
  v86MachineOptions,
} from "../src/guest.ts";
import { STATE_MANIFEST_VERSION, sha256Hex, stateSizeProblem } from "../src/state.ts";

const BOOT_TIMEOUT_MS = 15 * 60_000;
// Let the guest go idle after the last command before snapshotting it.
const SETTLE_MS = 3_000;
const ZSTD_LEVEL = 19;

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);

const guest = guests[process.argv[2]];
if (!guest) {
  console.error(`usage: build-state.mjs <name>   (one of: ${Object.keys(guests).join(", ")})`);
  process.exit(2);
}

const out = join(root, "public", "images", guest.name);
const fsJson = join(out, "fs.json");
const statePath = join(out, "state.bin.zst");
const manifestPath = join(out, "state.json");
for (const file of [fsJson, join(root, "public", "bios", "seabios.bin")]) {
  if (!existsSync(file)) {
    throw new Error(`Missing ${relative(root, file)}; run \`pnpm fetch:v86\` and \`pnpm build:image\``);
  }
}

// Never leave a state from a previous image behind if this run fails.
await rm(statePath, { force: true });
await rm(manifestPath, { force: true });

const fsJsonSha256 = await sha256Hex(await readFile(fsJson));
const v86Version = JSON.parse(await readFile(require.resolve("v86/package.json"), "utf8")).version;

// The persistent disk, as on the page but all zeros and memory-only: the
// guest has to have found it at boot, and the state saves none of its
// contents (GuestDisk.get_state()), so the page's stored disk is never
// replaced by this one.
const disk = new GuestDisk({ size: diskBytes(guest) });
const emulator = new V86({
  ...v86MachineOptions(guest, disk),
  wasm_path: require.resolve("v86/build/v86.wasm"),
  bios: { url: join(root, "public", "bios", "seabios.bin") },
  vga_bios: { url: join(root, "public", "bios", "vgabios.bin") },
  filesystem: { basefs: fsJson, baseurl: join(out, "flat") + "/" },
  autostart: true,
});

// Ahead of the guest's virtio_console driver, which asks about the ports.
emulator.add_listener("emulator-loaded", () => {
  if (!plainConsolePorts(emulator)) {
    console.error("v86's virtio console isn't what src/files.ts expects (was v86 updated?)");
    process.exit(1);
  }
});
const files = attachFileChannel(emulator);

const decoder = new TextDecoder();
let serial = "";
let waiter = null;

emulator.add_listener("serial0-output-byte", (byte) => {
  const text = decoder.decode(new Uint8Array([byte]), { stream: true });
  if (process.env.VERBOSE) process.stdout.write(text);
  serial += text;
  if (waiter && endsWithPrompt(serial, guest)) {
    const resolve = waiter;
    waiter = null;
    resolve();
  }
});

/** Resolves at the next shell prompt printed after this call. */
function nextPrompt() {
  serial = "";
  return new Promise((resolve) => (waiter = resolve));
}

/**
 * Sends a command the shell keeps out of its history (leading space,
 * HISTCONTROL=ignoreboth) and returns its output, without colors.
 */
async function run(command) {
  const prompt = nextPrompt();
  emulator.serial0_send(` ${command}\n`);
  await prompt;
  const lines = stripEscapes(serial).replaceAll("\r", "").split("\n");
  // Drop the echoed command line and the next prompt.
  return lines.slice(1, -1).join("\n");
}

/**
 * Sets the guest's clock (and zone, if given) through its strata-control
 * service, as the page does, and resolves to whether the service acknowledged
 * it.
 */
async function setClock(ms, timezone) {
  const clock = syncClock({
    send: (line) => emulator.serial_send_bytes(CONTROL_SERIAL, new TextEncoder().encode(line)),
    now: () => ms ?? Date.now(),
    timezone,
    retryMs: 500,
    attempts: 20,
  });
  emulator.add_listener("serial1-output-byte", clock.push);
  const acked = await clock.done;
  emulator.remove_listener("serial1-output-byte", clock.push);
  return acked;
}

const timeout = setTimeout(() => {
  console.error(`\nNo shell prompt after ${BOOT_TIMEOUT_MS / 1000} s; last serial output:\n${serial.slice(-2000)}`);
  process.exit(1);
}, BOOT_TIMEOUT_MS);

const start = Date.now();
console.log(`Booting ${guest.name} in v86 ${v86Version} (set VERBOSE=1 to see the console) ...`);
await nextPrompt();
console.log(`Shell prompt after ${((Date.now() - start) / 1000).toFixed(1)} s`);

// Let systemd finish starting units, and keep later kernel messages off the
// console.
await run("systemctl is-system-running --wait >/dev/null; dmesg -n 1");

// Drop the page cache so the state is smaller. Do it before setting the
// clock, so that `date` and what it loads stay cached: after a restore the
// page holds the prompt until strata-control has set the clock, and loading
// `date` over 9p first would make that wait longer.
await run("sync; echo 3 >/proc/sys/vm/drop_caches");

// Likewise for what "disk up" runs, so mounting the disk after a restore
// doesn't wait on 9p, and ext4 (loaded now, nothing mounted) is ready. None
// of these touch the disk.
await run(
  "modprobe ext4; for t in blkid e2fsck mke2fs mountpoint blockdev cmp mount; do $t --version >/dev/null 2>&1 || $t -V >/dev/null 2>&1; done; true",
);

// The page sets the clock after a restore by writing to the second serial
// port, so the control service must be reading it when the state is saved. Set
// a time that can't be the current one, check it took, and set it back.
const clockFailed = async (why) => {
  console.error(`strata-control ${why}; its status:`);
  console.error(await run("systemctl status --no-pager strata-control"));
  process.exit(1);
};
if (!(await setClock(Date.UTC(2000, 0, 1)))) await clockFailed("did not acknowledge the time");
const year = (await run("date -u +%Y")).trim();
if (year !== "2000") await clockFailed(`acknowledged but did not set the clock (guest year ${JSON.stringify(year)})`);

// The same for the zone: a half-hour offset, then back to UTC so the state is
// saved in UTC. Check it from a new process (`date`) and from the shell that
// is already running (bash's printf %(...)T calls localtime()), since that
// shell is the one the page gets. Doing this after dropping the page cache
// also keeps `ln` and the UTC zone file in the guest's memory.
const zoneIs = async (want) => {
  const got = (await run("date +%z; printf '%(%z)T\\n' -1")).trim().split("\n");
  if (got.length !== 2 || got.some((z) => z !== want)) {
    await clockFailed(`did not set the zone (want ${want}; date and bash say ${JSON.stringify(got)})`);
  }
};
if (!(await setClock(undefined, "Asia/Kolkata"))) await clockFailed("did not acknowledge the time");
await zoneIs("+0530");
if (!(await setClock(undefined, "UTC"))) await clockFailed("did not acknowledge the time");
await zoneIs("+0000");
// The page's networking needs the virtio NIC to have been found and its
// driver loaded. The network itself stays down: the page brings it up with
// "net up" after a restore, so the state has no lease or address in it.
const nics = (await run("ls /sys/class/net")).trim().split(/\s+/).filter((n) => n !== "lo");
if (nics.length === 0) {
  console.error("The guest has no network interface; lsmod says:");
  console.error(await run("lsmod | grep -i virtio"));
  process.exit(1);
}
const networkd = (await run("systemctl is-active systemd-networkd.service")).trim();
if (networkd !== "inactive") {
  console.error(`systemd-networkd is ${networkd}; it must stay down until the page sends "net up"`);
  process.exit(1);
}
console.log(`Network interface: ${nics.join(", ")} (down until "net up")`);

// The persistent disk must be there, the size the page will attach, and
// unmounted: the page mounts it with "disk up" after a restore. Only sysfs is
// read here, not the disk. What the kernel and udev read from it at boot (all
// zeros) went with the drop_caches above, and strata-control flushes the
// disk's buffers again before it looks for a filesystem, so the restored
// guest reads the stored disk, not this blank one.
const sectors = Number((await run("cat /sys/block/sda/size 2>/dev/null")).trim());
if (sectors * 512 !== diskBytes(guest)) {
  console.error(`The guest has no ${guest.diskMiB} MiB disk at /dev/sda (sectors: ${sectors}); lsmod says:`);
  console.error(await run("lsmod | grep -iE 'ata|sd_mod'"));
  process.exit(1);
}
const mounted = (await run(`grep -c '^/dev/sda ' /proc/mounts; mountpoint -q ${DISK_MOUNT} && echo mounted`)).trim();
if (mounted !== "0") {
  console.error(`/dev/sda or ${DISK_MOUNT} is mounted (${JSON.stringify(mounted)}); it must stay unmounted until "disk up"`);
  process.exit(1);
}
if (disk.storedBytes !== 0) {
  console.error(`The guest wrote ${disk.storedBytes} bytes to the disk while the state was being built`);
  process.exit(1);
}
console.log(`Disk: /dev/sda, ${guest.diskMiB} MiB (unmounted until "disk up")`);

// File transfers: the service must have its port open and be answering when the
// state is saved.
if (!(await files.connect())) {
  console.error("strata-files did not answer; its status:");
  console.error(await run("systemctl status --no-pager strata-files; ls -l /dev/virtio-ports/"));
  process.exit(1);
}
console.log("strata-files is running");

console.log(`strata-control is running; guest time ${(await run("date +%FT%T%z")).trim()}`);

await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
clearTimeout(timeout);

const raw = new Uint8Array(await emulator.save_state());
await emulator.destroy();
console.log(`Saved state: ${(raw.length / 2 ** 20).toFixed(1)} MiB; compressing (zstd -${ZSTD_LEVEL}) ...`);

const compressed = await promisify(zstdCompress)(raw, {
  params: {
    [constants.ZSTD_c_compressionLevel]: ZSTD_LEVEL,
    [constants.ZSTD_c_checksumFlag]: 1,
  },
});
// Cloudflare won't deploy a static asset over 25 MiB. Fail here, with no state
// written (the old one was removed above), rather than at deploy time.
const tooBig = stateSizeProblem(compressed.length);
if (tooBig) {
  console.error(`${tooBig}. Make the saved guest smaller (less in its page cache when it's saved), or split the file.`);
  process.exit(1);
}

// The state goes first: the page only looks for it when the manifest exists.
await writeFile(statePath, compressed);
await writeFile(
  manifestPath,
  JSON.stringify(
    {
      version: STATE_MANIFEST_VERSION,
      fsJsonSha256,
      v86Version,
      memoryMiB: guest.memoryMiB,
      diskBytes: diskBytes(guest),
      cmdline: guest.cmdline,
      stateBytes: compressed.length,
      stateSha256: await sha256Hex(compressed),
      builtAt: new Date().toISOString(),
    },
    null,
    2,
  ) + "\n",
);
console.log(
  `Wrote ${relative(root, statePath)} (${(compressed.length / 2 ** 20).toFixed(1)} MiB) and ${relative(root, manifestPath)}`,
);
