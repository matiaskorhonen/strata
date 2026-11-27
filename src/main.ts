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
import { CLOCK_SERIAL, debian, endsWithPrompt, syncClock, v86MachineOptions } from "./guest";
import { welcomeText } from "./rubies";
import { SerialBatcher } from "./serial-batcher";
import "./style.css";

const base = import.meta.env.BASE_URL;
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

// After a restore, keystrokes typed before the clock is set, sent once it is.
let heldInput: Uint8Array[] | undefined = plan.mode === "state" ? [] : undefined;
function sendInput(bytes: Uint8Array) {
  if (heldInput) heldInput.push(bytes);
  else emulator.serial_send_bytes(0, bytes);
}
function releaseInput() {
  const held = heldInput ?? [];
  heldInput = undefined;
  for (const bytes of held) emulator.serial_send_bytes(0, bytes);
}

if (plan.mode === "state") {
  emulator.add_listener("emulator-loaded", async () => {
    // The kernel only reads the hardware clock at boot, so the restored guest
    // still has the time the state was saved at. Its strata-clock service sets
    // the clock from what arrives on the second serial port and acknowledges
    // it. Hold the prompt and any typing until it has, or the first command
    // can still see the build's time. (A cold boot gets the time from v86's
    // RTC, which starts at the host's time.)
    const clock = syncClock({
      send: (line) => emulator.serial_send_bytes(CLOCK_SERIAL, utf8.encode(line)),
      now: () => Date.now(),
    });
    emulator.add_listener("serial1-output-byte", clock.push);
    if (!(await clock.done)) console.warn("strata: the guest did not acknowledge the clock");
    emulator.remove_listener("serial1-output-byte", clock.push);
    // The restored shell is sitting at a prompt that was printed during the
    // build, so the only thing on screen is the "Restoring" line. Clear it.
    term.write("\x1b[H\x1b[2J");
    showWelcome();
    releaseInput();
  });
}

let awaitingPrompt = plan.mode === "cold";
let tail = "";
emulator.add_listener("serial0-output-byte", (byte) => {
  batcher.push(byte);
  if (!awaitingPrompt) return;
  // On a cold boot, show the welcome when the first prompt arrives: put the
  // prompt on screen, erase it, and have readline draw it again below.
  tail = (tail + String.fromCharCode(byte)).slice(-256);
  if (endsWithPrompt(tail, guest)) {
    awaitingPrompt = false;
    batcher.flush();
    term.write("\r\x1b[2K");
    showWelcome();
  }
});

term.onData((data) => sendInput(utf8.encode(data)));

// Handles for debugging from the console and for the end-to-end tests.
Object.assign(window, { strata: { emulator, term, bootMode: plan.mode } });
