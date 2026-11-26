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
 * line, and runs `date -s` with each.
 */
export function clockLine(ms: number): string {
  return `${(ms / 1000).toFixed(3)}\n`;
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
