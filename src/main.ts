// The VM page's entry point: boots the guest in v86, connects its first serial
// port to a ghostty-web terminal, and sets up the rest of the page (disk, file
// transfers, networking, keys). Sends the guest the clock and prints the
// welcome once it's up.
import { FitAddon, init, Terminal } from "ghostty-web";
import { V86 } from "v86";
import v86WasmUrl from "v86/build/v86.wasm?url";
import { version as v86Version } from "v86/package.json";
import rubies from "virtual:strata/rubies";
import { planBoot } from "./boot";
import { attachDisk, DISK_MOUNT } from "./disk";
import { showDisk } from "./disk-status";
import { attachFileChannel, plainConsolePorts } from "./files";
import { showFiles } from "./files-ui";
import {
  browserTimezone,
  browserUtcOffsetMinutes,
  CONTROL_SERIAL,
  debian,
  diskBytes,
  diskUp,
  endsWithPrompt,
  type NetReply,
  netUp,
  networkOptions,
  sizeLine,
  syncClock,
  v86MachineOptions,
} from "./guest";
import { followKeyboard, showKeys } from "./keys";
import { type FetchLike, type NetworkSession, networkSiteKey, type SessionState, startSession, watchForExpiry } from "./network";
import { welcomeText } from "./rubies";
import { SerialBatcher } from "./serial-batcher";

// The site root, where bios/ and images/ live (Astro's base, "/"). The page's
// stylesheets and fonts are imported by src/pages/vm/index.astro.
const base = new URL(import.meta.env.BASE_URL, location.href).href;
const guest = debian;

const FONT_FAMILY = '"Monaspace Neon", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
const FONT_SIZE = 14;

// How much history the terminal keeps, as the byte budget ghostty-web wants.
// Its `scrollback` option is documented as a number of lines, but the value is
// passed as is to libghostty's `max_scrollback`, which is in bytes
// (https://github.com/coder/ghostty-web/issues/140). The 10000 that reads as
// 10,000 lines kept about 1,060 at 80 columns, and 237 at 200. If an upgrade
// of ghostty-web fixes that, pass SCROLLBACK_LINES itself instead: this many
// lines would be far too much.
//
// The budget is fixed when the terminal opens, before it's fitted to the
// window, so it's for a wide one. A plain row takes about 13 bytes per column
// (measured with 0.4.0, page overhead included) and heavily styled ones more,
// so allow 16: 32 MB in all, which keeps 10,000 plain lines at up to 250
// columns and 31,600 at 80. Memory is only taken up as the history fills.
const SCROLLBACK_LINES = 10_000;
const SCROLLBACK_COLS = 200;
const SCROLLBACK_BYTES_PER_CELL = 16;
const SCROLLBACK_BYTES = SCROLLBACK_LINES * SCROLLBACK_COLS * SCROLLBACK_BYTES_PER_CELL;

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
  scrollback: SCROLLBACK_BYTES, // bytes, not lines: see above
  fontFamily: FONT_FAMILY,
  theme: { background: "#101216", foreground: "#d8dee9" },
});
const fit = new FitAddon();
term.loadAddon(fit);
term.open(document.getElementById("terminal")!);
fit.fit();
fit.observeResize();
followKeyboard();
term.focus();

const DIM = (text: string) => `\x1b[2m${text}\x1b[0m\r\n`;

// Networking needs the site's Worker; ask it for the Turnstile key while the
// state downloads.
const siteKeyRequest = networkSiteKey(base);
// The persistent disk: this tab's if no other has it, and from IndexedDB if
// it opens. Either way the guest gets a disk, since the saved state has one.
const diskRequest = attachDisk({ size: diskBytes(guest) });

const plan = await planBoot(guest, base, v86Version, {
  onStateDownload: (bytes) =>
    term.write(DIM(`Restoring saved state (${(bytes / 2 ** 20).toFixed(1)} MiB)…`)),
});
if (plan.mode === "cold" && plan.rejected) {
  console.warn(`strata: not using the saved state (${plan.reason}); cold booting`);
  term.write(DIM(`Can't use the saved state (${plan.reason}); booting from scratch.`));
} else if (plan.mode === "cold") {
  console.info(`strata: cold booting (${plan.reason})`);
}

const siteKey = await siteKeyRequest;
const attached = await diskRequest;
const disk = attached.disk;
if (attached.reason) console.warn(`strata: ${DISK_MOUNT} won't be kept (${attached.reason})`);
const diskStatus = showDisk(
  {
    root: document.getElementById("disk") as HTMLDetailsElement,
    status: document.getElementById("disk-status")!,
    focus: () => term.focus(),
  },
  attached,
);
// The guest's flushes never reach the disk, so write what's changed when the
// page is hidden or closed too, not only on the disk's own timer.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") void disk.flush();
});
addEventListener("pagehide", () => void disk.flush());

// What the page knows about the guest's network, shown in a corner only when
// something needs the visitor's attention.
const network: { session?: SessionState; address?: string; failed?: boolean } = {};
const networkBox = document.getElementById("network")!;
const networkStatus = document.getElementById("network-status")!;
let turnstileVisible = false;
function showNetwork(message?: string) {
  networkStatus.textContent = message ?? "";
  networkBox.hidden = !message && !turnstileVisible;
}

// Solve Turnstile before the guest needs the network. It's invisible unless
// Turnstile wants a click, and doesn't hold up the boot.
let session: NetworkSession | undefined;
if (siteKey) {
  session = startSession({
    root: base,
    siteKey,
    container: document.getElementById("turnstile-widget")!,
    onInteractive(visible) {
      turnstileVisible = visible;
      showNetwork(visible ? "Confirm you're human to turn on the guest's network:" : undefined);
    },
    onChange(state, detail) {
      network.session = state;
      if (state === "ok") showNetwork();
      else if (state === "failed") {
        console.warn(`strata: no network session (${detail})`);
        showNetwork("Networking is unavailable: the check didn't pass. Reload the page to try again.");
      } else if (state === "expired") showNetwork("The network session expired; renewing it…");
    },
  });
} else {
  console.info("strata: networking is off (no /session on this server)");
}

// serial0_send() sends one UTF-16 code unit per byte, which mangles anything
// outside ASCII, so encode what goes to the guest as UTF-8 ourselves.
const utf8 = new TextEncoder();
const emulator = new V86({
  ...v86MachineOptions(guest, disk),
  wasm_path: v86WasmUrl,
  bios: { url: `${base}bios/seabios.bin` },
  vga_bios: { url: `${base}bios/vgabios.bin` },
  filesystem: plan.filesystem,
  // The NIC is always there (it's part of the saved state); give it the
  // fetch backend only when there's a proxy to talk to.
  ...(siteKey ? { net_device: networkOptions(base) } : {}),
  ...(plan.mode === "state" ? { initial_state: plan.initial_state } : {}),
  autostart: true,
});

// Notice when the proxy says the session has run out, and get a new one.
const adapter = (emulator as unknown as { network_adapter?: { fetch?: FetchLike } }).network_adapter;
if (session && adapter?.fetch) {
  adapter.fetch = watchForExpiry(adapter.fetch, () => {
    // Only a session we had can expire; before the first one, the challenge
    // is still being solved and resetting it would start it over.
    if (session.state === "ok") session.renew();
  });
}

// File transfers. A restored guest's service is waiting for a hello; on a cold
// boot it announces itself when it starts.
const fileUi = showFiles({
  root: document.getElementById("files")!,
  button: document.getElementById("upload") as HTMLButtonElement,
  input: document.getElementById("upload-input") as HTMLInputElement,
  focus: () => term.focus(),
});
const files = attachFileChannel(emulator, fileUi.downloads);
emulator.add_listener("emulator-loaded", () => {
  if (!plainConsolePorts(emulator)) console.warn("strata: no file transfers (v86's virtio console isn't as expected)");
  else if (plan.mode === "state") {
    void files.connect().then((ok) => {
      if (!ok) console.warn("strata: the guest's file service did not answer");
    });
  }
});

const batcher = new SerialBatcher(
  (chunk) => term.write(chunk),
  (cb) => requestAnimationFrame(cb),
);

// The list of Rubies and a one-liner to try, printed above the first prompt.
const welcome = welcomeText(rubies, { network: !!siteKey, disk: { mount: "~/work", kept: disk.persistent } });
// Readline's clear-screen with a numeric argument (M-1 C-l) redraws the
// prompt on the current line instead of clearing the screen, so it lands
// below the welcome. It doesn't touch the line being edited or the history.
const REDRAW_PROMPT = "\x1b1\x0c";
function showWelcome() {
  term.write(welcome);
  emulator.serial0_send(REDRAW_PROMPT);
}

// The guest's serial console can't see the terminal's size, so tell it over
// the control port: once strata-control is known to be listening (the clock is
// set), and after each refit, a moment after the window stops changing.
let sizeReady = false;
let sentSize = "";
let sizeTimer: ReturnType<typeof setTimeout> | undefined;
function sendSize() {
  const line = sizeLine(term.cols, term.rows);
  if (!sizeReady || !line || line === sentSize) return;
  sentSize = line;
  emulator.serial_send_bytes(CONTROL_SERIAL, utf8.encode(line));
}
term.onResize(() => {
  clearTimeout(sizeTimer);
  sizeTimer = setTimeout(sendSize, 100);
});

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
 * strata-control service, which acknowledges them, then shows the welcome and
 * lets typing through. Until then the first command could still see the
 * build's time, or UTC.
 */
async function setClockThenWelcome(beforeWelcome?: () => void) {
  // With the offset too, for a zone the browser names but the guest doesn't know.
  const timezone = browserTimezone();
  const clock = syncClock({
    send: (line) => emulator.serial_send_bytes(CONTROL_SERIAL, utf8.encode(line)),
    now: () => Date.now(),
    timezone,
    utcOffsetMinutes: browserUtcOffsetMinutes(),
    // The guest's clock ends up about as slow as the acknowledgement was late.
    maxLagMs: 2000,
  });
  emulator.add_listener("serial1-output-byte", clock.push);
  if (!(await clock.done)) console.warn(`strata: the guest did not acknowledge the clock (zone ${timezone ?? "none"})`);
  emulator.remove_listener("serial1-output-byte", clock.push);
  beforeWelcome?.();
  // Ahead of `net up`, which can hold the port for up to 30 s.
  sizeReady = true;
  sendSize();
  showWelcome();
  releaseInput();
  // In order on the one port: `net up` can hold it for 30 s.
  await mountDisk();
  if (siteKey) void bringNetworkUp();
}

/**
 * Has strata-control mount the persistent disk (formatting it on first use),
 * after the clock is set, and never while the state is being saved.
 */
async function mountDisk() {
  diskStatus.mounting();
  const up = diskUp({ send: (line) => emulator.serial_send_bytes(CONTROL_SERIAL, utf8.encode(line)) });
  emulator.add_listener("serial1-output-byte", up.push);
  const ok = await up.done;
  emulator.remove_listener("serial1-output-byte", up.push);
  if (ok) console.info(`strata: ${DISK_MOUNT} is mounted`);
  else console.warn(`strata: the guest didn't mount ${DISK_MOUNT} (${ok === false ? "disk failed" : "no answer"})`);
  diskStatus.mounted(!!ok);
  // Not before: an upload would land in the directory the disk is mounted over.
  fileUi.enable(files);
}

/**
 * Has strata-control run DHCP against v86's fetch backend, on the same port and
 * after the clock is set, so a restored guest gets its address now rather
 * than keeping one from when the state was saved.
 */
async function bringNetworkUp() {
  const net = netUp({ send: (line) => emulator.serial_send_bytes(CONTROL_SERIAL, utf8.encode(line)) });
  emulator.add_listener("serial1-output-byte", net.push);
  const reply: NetReply | undefined = await net.done;
  emulator.remove_listener("serial1-output-byte", net.push);
  if (reply?.ok) {
    network.address = reply.address;
    console.info(`strata: guest network up at ${reply.address}`);
  } else {
    network.failed = true;
    console.warn(`strata: the guest's network didn't come up (${reply ? "no DHCP lease" : "no answer"})`);
  }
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
  // strata-control is reading its port (syncClock resends until it answers).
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

const keys = showKeys({
  root: document.getElementById("keys")!,
  toggle: document.getElementById("keys-toggle") as HTMLButtonElement,
  bar: document.getElementById("keys-bar")!,
  terminal: term.element!,
  send: (data) => sendInput(utf8.encode(data)),
  applicationCursor: () => term.getMode(1),
});
term.attachCustomKeyEventHandler(keys.shortcut);
term.onData((data) => sendInput(utf8.encode(keys.typed(data))));

// Handles for debugging from the console and for the end-to-end tests.
Object.assign(window, { strata: { emulator, term, bootMode: plan.mode, network, disk, diskStatus, files } });
