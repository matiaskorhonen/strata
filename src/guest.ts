/** Everything the page needs to boot one guest image built by `pnpm build:image`. */
export interface GuestConfig {
  /** Directory name under `public/images/`, matching `images/<name>/`. */
  name: string;
  memoryMiB: number;
  cmdline: string;
  /** The shell prompt on the serial console, with colors stripped. */
  prompt: string;
}

export const debian: GuestConfig = {
  name: "debian",
  memoryMiB: 128,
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

/**
 * v86 options shared by the page and the state builder (`scripts/build-state.mjs`).
 * Anything that affects the machine's hardware has to be identical in both, or
 * the saved state won't restore.
 */
export function v86MachineOptions(guest: GuestConfig) {
  return {
    memory_size: guest.memoryMiB * 1024 * 1024,
    vga_memory_size: VGA_MEMORY_BYTES,
    bzimage_initrd_from_filesystem: true,
    cmdline: guest.cmdline,
    // The second serial port (ttyS1) carries the host's time to the guest's
    // strata-clock service; see clockLine().
    uart1: true,
    disable_keyboard: true,
    disable_mouse: true,
    disable_speaker: true,
  };
}

/** v86's number for the serial port that carries the clock (COM2, ttyS1 in the guest). */
export const CLOCK_SERIAL = 1;

/**
 * The line to write to the clock port to set the guest's clock to `ms` (Unix
 * milliseconds). The guest's strata-clock service reads Unix seconds, one per
 * line, runs `date -s` with each and answers `ok <seconds>`; see syncClock().
 */
export function clockLine(ms: number): string {
  return `${(ms / 1000).toFixed(3)}\n`;
}

/**
 * What an IANA zone name may look like on the clock port: letters, digits and
 * `_+-` in `/`-separated parts. No dots, so no `..`, and no leading `/`, so
 * the guest can only ever look below its zoneinfo directory. strata-clock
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

/**
 * The line to write to the clock port to put the guest in time zone `zone`,
 * e.g. `tz Europe/Helsinki`. Anything that isn't a plausible zone name becomes
 * UTC. strata-clock answers `tz ok <zone>`, or `tz unknown` and falls back to
 * UTC when it has no such zone file.
 */
export function timezoneLine(zone: string | undefined): string {
  const name = zone && zone.length <= 64 && ZONE_NAME.test(zone) ? zone : FALLBACK_TIMEZONE;
  return `tz ${name}\n`;
}

export interface ClockSyncOptions {
  /** Writes a line to the guest's clock port. */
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
  /** How long to wait for an acknowledgement before sending again. */
  retryMs?: number;
  /** How many lines to send before giving up. */
  attempts?: number;
  setTimeout?: (cb: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
}

export interface ClockSync {
  /** Feed every byte the guest writes to the clock port. */
  push(byte: number): void;
  /** True once the guest has acknowledged a time, false if it never did. */
  done: Promise<boolean>;
}

/**
 * Sets the guest's clock (and, with `timezone`, its zone) over its clock port
 * and waits for strata-clock to say so: it answers each time it sets the clock
 * with `ok <seconds>`. Until then, sends
 * the current time again every `retryMs`, in case a line was lost. Setting the
 * clock can take a while after a restore, since the guest may have to load
 * `date` over 9p first, so callers should hold anything that reads the clock
 * (like the user's first command) until `done`.
 */
export function syncClock({
  send,
  now,
  timezone,
  retryMs = 1000,
  attempts = 10,
  setTimeout: set = (cb, ms) => globalThis.setTimeout(cb, ms),
  clearTimeout: clear = (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
}: ClockSyncOptions): ClockSync {
  let resolve!: (acked: boolean) => void;
  const done = new Promise<boolean>((r) => (resolve = r));
  let settled = false;
  let timer: unknown;
  let sent = 0;
  let line = "";

  const finish = (acked: boolean) => {
    if (settled) return;
    settled = true;
    clear(timer);
    resolve(acked);
  };
  const attempt = () => {
    if (sent === attempts) return finish(false);
    sent++;
    if (timezone !== undefined) send(timezoneLine(timezone));
    send(clockLine(now()));
    timer = set(attempt, retryMs);
  };

  attempt();
  return {
    push(byte) {
      if (settled) return;
      if (byte !== 0x0a) {
        line = (line + String.fromCharCode(byte)).slice(-64);
        return;
      }
      if (/^ok\b/.test(line.replace(/\r$/, ""))) finish(true);
      line = "";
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
