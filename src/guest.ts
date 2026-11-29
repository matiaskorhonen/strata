// What the page and the state builder (scripts/build-state.mjs) both need to
// know about a guest: its definition, the v86 options for its machine, and
// talking to it over its control port and shell prompt.
//
// The Node build script loads this module directly, so it imports nothing (no
// path aliases or Vite-only modules).

/** Everything the page needs to boot one guest image built by `pnpm build:image`. */
export interface GuestConfig {
  /** Directory name under `public/images/`, matching `images/<name>/`. */
  name: string;
  memoryMiB: number;
  /**
   * Size of the persistent disk (`hda`, see src/disk.ts). Part of the
   * machine, so the saved state has a disk of this size attached too.
   */
  diskMiB: number;
  cmdline: string;
  /** The shell prompt on the serial console, with colors stripped. */
  prompt: string;
}

export const debian: GuestConfig = {
  name: "debian",
  memoryMiB: 128,
  diskMiB: 256,
  cmdline: [
    "rw",
    "root=host9p",
    "rootfstype=9p",
    "rootflags=trans=virtio,version=9p2000.L,cache=loose",
    "console=ttyS0",
    "systemd.hostname=strata",
    // Speculative-execution mitigations only slow the emulator down.
    "mitigations=off",
    // Zero freed pages so the saved state compresses well (v86 does the same
    // for its own states; it roughly halves the size).
    "init_on_free=on",
  ].join(" "),
  prompt: "root@strata:~# ",
};

export const guests: Record<string, GuestConfig> = { debian };

/** Video memory; part of the saved state, so it must match between build and page. */
export const VGA_MEMORY_BYTES = 2 * 1024 * 1024;

/** The persistent disk's size in bytes. */
export function diskBytes(guest: GuestConfig): number {
  return guest.diskMiB * 1024 * 1024;
}

/**
 * v86 options shared by the page and the state builder (`scripts/build-state.mjs`).
 * Anything that affects the machine's hardware has to be identical in both, or
 * the saved state won't restore.
 *
 * `hda` is the persistent disk (a GuestDisk from src/disk.ts): stored in
 * IndexedDB on the page, all zeros and memory-only in the builder. It must be
 * diskBytes(guest) long either way, since the guest kernel only sees disks
 * that were there when it booted, and the disk's size is in the state.
 */
export function v86MachineOptions<Disk extends { size: number }>(guest: GuestConfig, hda: Disk) {
  if (hda.size !== diskBytes(guest)) {
    throw new RangeError(`hda is ${hda.size} bytes; ${guest.name} needs ${diskBytes(guest)}`);
  }
  return {
    // The primary IDE master: v86 only sets up a primary channel when there's
    // an hda. With one, v86 boots from it first, but the kernel comes from
    // the 9p filesystem (bzimage_initrd_from_filesystem) and never the BIOS.
    // v86's types only list the images it loads itself, but it takes any
    // object with get, set and load as a ready buffer.
    hda: hda as unknown as { buffer: ArrayBuffer },
    memory_size: guest.memoryMiB * 1024 * 1024,
    vga_memory_size: VGA_MEMORY_BYTES,
    bzimage_initrd_from_filesystem: true,
    cmdline: guest.cmdline,
    // The second serial port (ttyS1) carries the host's time to the guest's
    // strata-control service; see clockLine().
    uart1: true,
    // A virtio NIC, behind v86's fetch backend on the page (see
    // networkOptions()); the state builder has the NIC but no backend. Keep
    // the MAC the state was saved with: the guest doesn't notice a new one
    // after a restore, and fetch-backend guests can't see each other anyway.
    // (The other backends were wsproxy, which needs raw Ethernet and a TAP
    // device on a server, and wisp, which on Workers runs into the cap on
    // outbound connections per invocation, connect() being unable to reach
    // Cloudflare IPs, and deploys dropping long-lived WebSockets. The guest
    // only needs HTTP, which is all fetch gives it.)
    net_device: { type: "virtio" as const },
    preserve_mac_from_state_image: true,
    // A virtio console, for file transfers on its port 1 (see src/files.ts).
    // Whoever creates the emulator also has to call plainConsolePorts().
    virtio_console: true as unknown as { type: "none" },
    disable_keyboard: true,
    disable_mouse: true,
    disable_speaker: true,
  };
}

/** v86's number for the serial port that carries strata-control (COM2, ttyS1 in the guest). */
export const CONTROL_SERIAL = 1;

/**
 * The line to write to the control port to set the guest's clock to `ms` (Unix
 * milliseconds). The guest's strata-control service reads Unix seconds, one per
 * line, runs `date -s` with each and answers `ok <seconds>`; see syncClock().
 */
export function clockLine(ms: number): string {
  return `${(ms / 1000).toFixed(3)}\n`;
}

/**
 * The line to write to the control port to tell the guest its terminal is `cols`
 * by `rows`. strata-control sets the serial console's window size from it (a
 * serial line has no other way to learn it), which sends SIGWINCH to the
 * program in the foreground. It doesn't answer. Undefined for a size the
 * service would ignore.
 */
export function sizeLine(cols: number, rows: number): string | undefined {
  const ok = (n: number) => Number.isInteger(n) && n >= 1 && n <= 999;
  return ok(cols) && ok(rows) ? `size ${cols} ${rows}\n` : undefined;
}

/**
 * The page-only part of the v86 network options: the fetch backend, which
 * turns the guest's HTTP requests into `fetch()`es through the site's proxy
 * at `<root>proxy?url=<target>` (see src/server/). v86 reads `cors_proxy` on
 * every request, and the session is a cookie, so a renewed session takes
 * effect without touching the emulator.
 */
export function networkOptions(root: string) {
  return {
    type: "virtio" as const,
    relay_url: "fetch",
    cors_proxy: new URL("proxy?url=", root).href,
  };
}

/** The line that asks strata-control to mount the persistent disk; see parseDiskReply(). */
export const DISK_UP_LINE = "disk up\n";

/**
 * strata-control's answer to `disk up` (`disk ok` or `disk failed`): whether
 * the disk is mounted, or undefined if `line` isn't one.
 */
export function parseDiskReply(line: string): boolean | undefined {
  const text = line.replace(/\r$/, "");
  if (text === "disk ok") return true;
  if (text === "disk failed") return false;
  return undefined;
}

/** The line that asks strata-control to bring the network up; see parseNetReply(). */
export const NET_UP_LINE = "net up\n";

export type NetReply = { ok: true; address: string } | { ok: false };

/**
 * strata-control's answer to `net up` (`net ok <address>` or `net failed`), or
 * undefined if `line` isn't one.
 */
export function parseNetReply(line: string): NetReply | undefined {
  const text = line.replace(/\r$/, "");
  const ok = /^net ok (\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (ok) return { ok: true, address: ok[1] };
  if (text === "net failed") return { ok: false };
  return undefined;
}

export interface ControlRequestOptions {
  /** Writes a line to the guest's control port. */
  send(line: string): void;
  /** How long to wait for strata-control's answer. */
  timeoutMs?: number;
  setTimeout?: (cb: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
}

/**
 * Sends `request` to strata-control and resolves to the first line `parse`
 * recognizes as its answer, or undefined if none came within `timeoutMs`.
 * Feed it every byte from the control port through `push`.
 */
function controlRequest<T>(
  request: string,
  parse: (line: string) => T | undefined,
  {
    send,
    timeoutMs,
    setTimeout: set = (cb, ms) => globalThis.setTimeout(cb, ms),
    clearTimeout: clear = (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
  }: ControlRequestOptions & { timeoutMs: number },
): { push(byte: number): void; done: Promise<T | undefined> } {
  let resolve!: (reply: T | undefined) => void;
  const done = new Promise<T | undefined>((r) => (resolve = r));
  let settled = false;
  let line = "";
  const finish = (reply: T | undefined) => {
    if (settled) return;
    settled = true;
    clear(timer);
    resolve(reply);
  };
  const timer = set(() => finish(undefined), timeoutMs);
  send(request);
  return {
    push(byte) {
      if (settled) return;
      if (byte !== 0x0a) {
        line = (line + String.fromCharCode(byte)).slice(-64);
        return;
      }
      const reply = parse(line);
      line = "";
      if (reply !== undefined) finish(reply);
    },
    done,
  };
}

/**
 * Asks strata-control to bring the network up (`net up`), once the clock is
 * set, and resolves to its answer, or undefined if none came in time (it
 * gives DHCP 30 s).
 */
export function netUp({ timeoutMs = 45_000, ...options }: ControlRequestOptions) {
  return controlRequest(NET_UP_LINE, parseNetReply, { ...options, timeoutMs });
}

/**
 * Asks strata-control to mount the persistent disk (`disk up`), formatting it
 * first if it's blank, and resolves to whether it did, or undefined if it
 * didn't answer in time. Formatting a new disk takes a while in the emulator.
 */
export function diskUp({ timeoutMs = 120_000, ...options }: ControlRequestOptions) {
  return controlRequest(DISK_UP_LINE, parseDiskReply, { ...options, timeoutMs });
}

/**
 * What an IANA zone name may look like on the control port: letters, digits and
 * `_+-` in `/`-separated parts. No dots, so no `..`, and no leading `/`, so
 * the guest can only ever look below its zoneinfo directory. strata-control
 * checks the same, and that the zone file exists.
 */
const ZONE_NAME = /^[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)*$/;

/** The zone sent when the browser reports none, or one that can't be a zone name. */
export const FALLBACK_TIMEZONE = "UTC";

/** The browser's IANA time zone (e.g. `Europe/Helsinki`), or undefined if it reports none. */
export function browserTimezone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

/** The browser's current offset from UTC, in minutes east (+330 in Kolkata). */
export function browserUtcOffsetMinutes(date = new Date()): number {
  return -date.getTimezoneOffset();
}

/** `minutes` east of UTC as `date +%z` prints it: +0530, -0300, +0000. */
export function formatUtcOffset(minutes: number): string {
  const abs = Math.abs(Math.trunc(minutes));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${minutes < 0 ? "-" : "+"}${pad(Math.floor(abs / 60))}${pad(abs % 60)}`;
}

/**
 * The line to write to the control port to put the guest in time zone `zone`,
 * e.g. `tz Europe/Helsinki`, or with the browser's current UTC offset,
 * `tz Europe/Helsinki +0200`.
 *
 * strata-control uses the zone if it has its zone file. If not, and the offset
 * is a whole number of hours, it uses the matching fixed-offset `Etc/GMT±N`
 * zone (no DST); failing that, UTC. It answers `tz ok <zone it used>`, or
 * `tz unknown` for UTC as a fallback.
 *
 * Anything that isn't a plausible zone name is sent as `-`, so only the
 * offset counts, or as UTC when there is no offset either.
 */
export function timezoneLine(zone: string | undefined, utcOffsetMinutes?: number): string {
  const valid = zone && zone.length <= 64 && ZONE_NAME.test(zone);
  if (utcOffsetMinutes === undefined || !Number.isFinite(utcOffsetMinutes)) {
    return `tz ${valid ? zone : FALLBACK_TIMEZONE}\n`;
  }
  return `tz ${valid ? zone : "-"} ${formatUtcOffset(utcOffsetMinutes)}\n`;
}

export interface ClockSyncOptions {
  /** Writes a line to the guest's control port. */
  send(line: string): void;
  /** The time to send, in Unix milliseconds; read again for every attempt. */
  now(): number;
  /**
   * The IANA zone to put the guest in, sent before the time on every attempt
   * (see timezoneLine()). The guest handles lines in order, so the time's
   * acknowledgement means the zone has been applied too. Omit to leave the
   * guest's zone alone.
   */
  timezone?: string;
  /**
   * The browser's offset from UTC in minutes east, sent with the zone for the
   * guest to fall back on when it doesn't know the zone (see timezoneLine()).
   */
  utcOffsetMinutes?: number;
  /**
   * Until the guest first answers, how long to wait before sending again, in
   * case it isn't listening yet. After that, nothing is resent on a timer
   * (see syncClock()), and if no more answers come for `retryMs * attempts`,
   * the last one counts even if it was for an earlier line.
   */
  retryMs?: number;
  /**
   * The most the answer to a time line may lag the time on it, by now(), for
   * it to count. The guest sets its clock to the time on the line when it gets
   * round to it, which after a restore can be seconds later (it may first have
   * to load `ln` and `date` over 9p), leaving it that far slow. A late answer
   * still means the guest is listening and has the zone, so the time alone is
   * sent again at once, and with those programs loaded, that one is quick. If
   * no answer is quick enough, a late one counts once the attempts run out.
   * Omit to take the first answer to the last line, however late.
   */
  maxLagMs?: number;
  /** How many lines to send before giving up. */
  attempts?: number;
  setTimeout?: (cb: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
}

export interface ClockSync {
  /** Feed every byte the guest writes to the control port. */
  push(byte: number): void;
  /** True once the guest has acknowledged a time, false if it never did. */
  done: Promise<boolean>;
}

/**
 * Sets the guest's clock (and, with `timezone`, its zone) over its control port
 * and waits for strata-control to say so: it answers each time it sets the clock
 * with `ok <seconds>`.
 *
 * Until the guest first answers, sends the current time again every
 * `retryMs`, since on a cold boot the service may not be listening yet. The
 * guest applies every line it gets, in order, and a slow guest may have
 * several queued, so only the answer to the last line sent counts: an earlier
 * line applied after it would set the clock back. Once the guest has
 * answered, nothing more is sent on a timer, so the queue only shrinks, and
 * with `maxLagMs` a fresh time is sent whenever the last line's answer comes
 * too late.
 *
 * Setting the clock can take a while after a restore, since the guest may have
 * to load `date` over 9p first, so callers should hold anything that reads the
 * clock (like the user's first command) until `done`.
 */
export function syncClock({
  send,
  now,
  timezone,
  utcOffsetMinutes,
  retryMs = 1000,
  attempts = 10,
  maxLagMs = Infinity,
  setTimeout: set = (cb, ms) => globalThis.setTimeout(cb, ms),
  clearTimeout: clear = (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
}: ClockSyncOptions): ClockSync {
  let resolve!: (acked: boolean) => void;
  const done = new Promise<boolean>((r) => (resolve = r));
  let settled = false;
  let timer: unknown;
  let sent = 0;
  let line = "";
  // The last time line sent, as sent and as a number, and whether the guest
  // has answered any time line yet (and so has applied the zone).
  let lastLine = "";
  let lastMs = 0;
  let acked = false;

  const setTimer = (cb: () => void, ms: number) => {
    if (timer !== undefined) clear(timer);
    timer = set(cb, ms);
  };
  const finish = (ok: boolean) => {
    if (settled) return;
    settled = true;
    if (timer !== undefined) clear(timer);
    resolve(ok);
  };
  // Once the guest answers, settle for that if nothing more comes for a while.
  const awaitLast = () => setTimer(() => finish(true), retryMs * attempts);
  const attempt = () => {
    if (sent === attempts) return finish(acked);
    sent++;
    if (!acked && (timezone !== undefined || utcOffsetMinutes !== undefined)) {
      send(timezoneLine(timezone, utcOffsetMinutes));
    }
    lastMs = now();
    lastLine = clockLine(lastMs);
    send(lastLine);
    if (acked) awaitLast();
    else setTimer(attempt, retryMs);
  };

  attempt();
  return {
    push(byte) {
      if (settled) return;
      if (byte !== 0x0a) {
        line = (line + String.fromCharCode(byte)).slice(-64);
        return;
      }
      const ok = /^ok\b ?(.*)$/.exec(line.replace(/\r$/, ""));
      line = "";
      if (!ok) return;
      acked = true;
      awaitLast();
      // An earlier line's answer: the last one is still queued.
      if (ok[1] && `${ok[1]}\n` !== lastLine) return;
      if (now() - lastMs <= maxLagMs || sent === attempts) finish(true);
      else attempt();
    },
    done,
  };
}

// OSC (window title) and CSI (color, cursor) escapes.
const ESCAPES = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[ -/]*[@-~]/g;

/** `text` without terminal escape sequences. */
export function stripEscapes(text: string): string {
  return text.replace(ESCAPES, "");
}

/** Whether serial output `text` ends with the guest's shell prompt, ignoring colors and titles. */
export function endsWithPrompt(text: string, guest: GuestConfig): boolean {
  return stripEscapes(text).endsWith(guest.prompt);
}

/** URLs of a guest's 9p index, content-addressed file store and saved state. */
export function guestUrls(guest: GuestConfig, base: string) {
  const root = `${base.replace(/\/?$/, "/")}images/${guest.name}/`;
  return {
    basefs: `${root}fs.json`,
    baseurl: `${root}flat/`,
    stateManifest: `${root}state.json`,
    state: `${root}state.bin.zst`,
  };
}
