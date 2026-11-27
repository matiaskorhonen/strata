import "@fontsource/monaspace-neon/400.css";
import "@fontsource/monaspace-neon/400-italic.css";
import "@fontsource/monaspace-neon/700.css";
import "@fontsource/monaspace-neon/700-italic.css";
import { FitAddon, init, Terminal } from "ghostty-web";
import { V86 } from "v86";
import v86WasmUrl from "v86/build/v86.wasm?url";
import { version as v86Version } from "v86/package.json";
import versions from "../rubies/versions.json";
import { planBoot } from "./boot";
import {
  browserTimezone,
  browserUtcOffsetMinutes,
  CLOCK_SERIAL,
  debian,
  endsWithPrompt,
  syncClock,
  v86MachineOptions,
} from "./guest";
import { welcomeText } from "./rubies";
import { SerialBatcher } from "./serial-batcher";
import "./style.css";

// The site root, where bios/ and images/ live. This page is served from vm/,
// and Vite's relative base ("./") would resolve against the page, so take it
// from this module instead: it's src/main.ts in dev and assets/<chunk>.js in a
// build, one level below the root either way. (Assigned first so Vite doesn't
// mistake the call for a static asset reference.)
const moduleUrl = import.meta.url;
const base = new URL("../", moduleUrl).href;
const guest = debian;

const FONT_FAMILY = '"Monaspace Neon", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
const FONT_SIZE = 14;

// ghostty-web measures the cell size once when the terminal opens, so the web
// font must be loaded by then or the grid is sized for the fallback font.
await Promise.all([
  init(),
  ...["", "bold ", "italic ", "italic bold "].map((style) =>
    document.fonts.load(`${style}${FONT_SIZE}px "Monaspace Neon"`).catch(() => []),
  ),
]);

const term = new Terminal({
  fontSize: FONT_SIZE,
  cursorBlink: true,
  scrollback: 10000,
  fontFamily: FONT_FAMILY,
  theme: { background: "#101216", foreground: "#d8dee9" },
});
const fit = new FitAddon();
term.loadAddon(fit);
term.open(document.getElementById("terminal")!);
fit.fit();
fit.observeResize();
term.focus();

const DIM = (text: string) => `\x1b[2m${text}\x1b[0m\r\n`;

const plan = await planBoot(guest, base, v86Version, {
  onStateDownload: (bytes) =>
    term.write(DIM(`Restoring saved state (${(bytes / 2 ** 20).toFixed(1)} MiB)...`)),
});
if (plan.mode === "cold" && plan.rejected) {
  console.warn(`strata: not using the saved state (${plan.reason}); cold booting`);
  term.write(DIM(`Can't use the saved state (${plan.reason}); booting from scratch.`));
} else if (plan.mode === "cold") {
  console.info(`strata: cold booting (${plan.reason})`);
}

// serial0_send() sends one UTF-16 code unit per byte, which mangles anything
// outside ASCII, so encode what goes to the guest as UTF-8 ourselves.
const utf8 = new TextEncoder();
const emulator = new V86({
  ...v86MachineOptions(guest),
  wasm_path: v86WasmUrl,
  bios: { url: `${base}bios/seabios.bin` },
  vga_bios: { url: `${base}bios/vgabios.bin` },
  filesystem: plan.filesystem,
  ...(plan.mode === "state" ? { initial_state: plan.initial_state } : {}),
  autostart: true,
});

const batcher = new SerialBatcher(
  (chunk) => term.write(chunk),
  (cb) => requestAnimationFrame(cb),
);

// The list of Rubies and a one-liner to try, printed above the first prompt.
const welcome = welcomeText(Object.entries(versions).map(([version, entry]) => ({ version, ...entry })));
// Readline's clear-screen with a numeric argument (M-1 C-l) redraws the
// prompt on the current line instead of clearing the screen, so it lands
// below the welcome. It doesn't touch the line being edited or the history.
const REDRAW_PROMPT = "\x1b1\x0c";
function showWelcome() {
  term.write(welcome);
  emulator.serial0_send(REDRAW_PROMPT);
}

// Keystrokes typed before the guest's clock and zone are set, sent once they are.
let heldInput: Uint8Array[] | undefined = [];
function sendInput(bytes: Uint8Array) {
  if (heldInput) heldInput.push(bytes);
  else emulator.serial_send_bytes(0, bytes);
}
function releaseInput() {
  const held = heldInput ?? [];
  heldInput = undefined;
  for (const bytes of held) emulator.serial_send_bytes(0, bytes);
}

/**
 * Sets the guest's clock and time zone from the browser's through its
 * strata-clock service, which acknowledges them, then shows the welcome and
 * lets typing through. Until then the first command could still see the
 * build's time, or UTC.
 */
async function setClockThenWelcome(beforeWelcome?: () => void) {
  // With the offset too, for a zone the browser names but the guest doesn't know.
  const timezone = browserTimezone();
  const clock = syncClock({
    send: (line) => emulator.serial_send_bytes(CLOCK_SERIAL, utf8.encode(line)),
    now: () => Date.now(),
    timezone,
    utcOffsetMinutes: browserUtcOffsetMinutes(),
  });
  emulator.add_listener("serial1-output-byte", clock.push);
  if (!(await clock.done)) console.warn(`strata: the guest did not acknowledge the clock (zone ${timezone ?? "none"})`);
  emulator.remove_listener("serial1-output-byte", clock.push);
  beforeWelcome?.();
  showWelcome();
  releaseInput();
}

if (plan.mode === "state") {
  emulator.add_listener("emulator-loaded", () => {
    // The kernel only reads the hardware clock at boot, so the restored guest
    // still has the time the state was saved at, and the state is saved in
    // UTC. The restored shell is sitting at a prompt that was printed during
    // the build, so the only thing on screen is the "Restoring" line; clear it
    // once the clock is set.
    void setClockThenWelcome(() => term.write("\x1b[H\x1b[2J"));
  });
}

let awaitingPrompt = plan.mode === "cold";
let tail = "";
emulator.add_listener("serial0-output-byte", (byte) => {
  batcher.push(byte);
  if (!awaitingPrompt) return;
  // On a cold boot, the clock comes from v86's RTC, but the zone is the
  // image's (UTC). Set both once the first prompt arrives, by which time
  // strata-clock is reading its port (syncClock resends until it answers).
  // Then show the welcome: erase the prompt and have readline draw it again
  // below.
  tail = (tail + String.fromCharCode(byte)).slice(-256);
  if (endsWithPrompt(tail, guest)) {
    awaitingPrompt = false;
    batcher.flush();
    term.write("\r\x1b[2K");
    void setClockThenWelcome();
  }
});

term.onData((data) => sendInput(utf8.encode(data)));

// Handles for debugging from the console and for the end-to-end tests.
Object.assign(window, { strata: { emulator, term, bootMode: plan.mode } });
