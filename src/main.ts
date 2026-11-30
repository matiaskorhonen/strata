// The VM page's entry point: boots the guest in v86, connects its first serial
// port to a wterm terminal, and sets up the rest of the page (disk, file
// transfers, networking, keys). Sends the guest the clock and prints the
// welcome once it's up.
import { WTerm } from "@wterm/dom";
import { GhosttyCore } from "@wterm/ghostty";
import ghosttyWasmUrl from "@wterm/ghostty/ghostty-vt.wasm?url";
import { V86 } from "v86";
import v86WasmUrl from "v86/build/v86.wasm?url";
import { version as v86Version } from "v86/package.json";
import rubies from "virtual:strata/rubies";
import { planBoot } from "./boot";
import { attachDisk, DISK_MOUNT } from "./disk";
import { showDisk } from "./disk-status";
import { find } from "./elements";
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
import { followKeyboard, showKeys, typedWithOption } from "./keys";
import { type FetchLike, type NetworkSession, networkSiteKey, type SessionState, startSession, watchForExpiry } from "./network";
import { showNetwork } from "./network-status";
import { welcomeText } from "./rubies";
import { showRubies } from "./ruby-sidebar";
import { SerialBatcher } from "./serial-batcher";

// The site root, where bios/ and images/ live (Astro's base, "/"). The page's
// stylesheets and fonts are imported by src/pages/vm/index.astro.
const base = new URL(import.meta.env.BASE_URL, location.href).href;
const guest = debian;

// Lines of history the terminal keeps.
const SCROLLBACK_LINES = 10_000;

// The core is libghostty. Without an explicit URL it looks for the wasm next to
// its own module, which `astro dev` has moved by bundling it.
//
// The terminal refits when the web font arrives, but have it by then so the
// first size, which is the one the guest is told, is right. The font, size and
// colours are in src/pages/vm/index.astro; document.fonts.load() needs a size,
// but any will do.
const [core] = await Promise.all([
  GhosttyCore.load({ wasmPath: ghosttyWasmUrl, scrollbackLines: SCROLLBACK_LINES }),
  ...["", "bold ", "italic ", "italic bold "].map((style) =>
    document.fonts.load(`${style}14px "Monaspace Neon"`).catch(() => []),
  ),
]);

// Anything written before init() is done is dropped.
const term = new WTerm(find(document, "#terminal"), { core, cursorBlink: true });
await term.init();
followKeyboard();
term.focus();
showRubies({
  toggle: find<HTMLButtonElement>(document, "#rubies-toggle"),
  root: find(document, "#ruby-sidebar"),
  focus: () => term.focus(),
});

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
    root: find<HTMLDetailsElement>(document, "#disk"),
    status: find(document, "#disk-status"),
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

// What the page knows about the guest's network.
const network: { session?: SessionState; address?: string; failed?: boolean } = {};
const networkStatus = showNetwork(find(document, "#network"));

// Solve Turnstile before the guest needs the network. It's invisible unless
// Turnstile wants a click, and doesn't hold up the boot.
let session: NetworkSession | undefined;
if (siteKey) {
  session = startSession({
    root: base,
    siteKey,
    container: networkStatus.widget,
    onInteractive: networkStatus.interactive,
    onChange(state, detail) {
      network.session = state;
      if (state === "failed") console.warn(`strata: no network session (${detail})`);
      networkStatus.session(state);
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
  root: find(document, "#files"),
  button: find<HTMLButtonElement>(document, "#upload"),
  input: find<HTMLInputElement>(document, "#upload-input"),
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
term.onResize = () => {
  clearTimeout(sizeTimer);
  sizeTimer = setTimeout(sendSize, 100);
};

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
  root: find(document, "#keys"),
  terminal: term.element,
  focus: () => term.focus(),
  send: (data) => {
    // As typing does.
    term.element.scrollTop = term.element.scrollHeight;
    sendInput(utf8.encode(data));
  },
  applicationCursor: () => core.cursorKeysApp(),
});
// What wterm sends for Shift+Enter even when the guest hasn't asked for such
// sequences. Readline would insert the end of it as text.
const SHIFT_ENTER = "\x1b[13;2u";
term.onData = (data) => {
  const plain = data === SHIFT_ENTER && !core.kittyKeyboardFlags() ? "\r" : data;
  sendInput(utf8.encode(keys.typed(plain)));
};

// On a Mac, wterm takes Option for Meta and sends an ESC before the character
// it typed. Keep the key from it, and the browser puts the character in the
// textarea, from where wterm sends it as it is.
if (/^(Mac|iP)/.test(navigator.platform)) {
  term.element.addEventListener(
    "keydown",
    (event) => {
      if (!event.isComposing && typedWithOption(event)) event.stopPropagation();
    },
    { capture: true },
  );
}

// Selecting text takes the focus from the terminal's textarea, and wterm leaves
// it like that to keep the selection, so what's typed next would be lost. Give
// the textarea the focus, and the key that was pressed, unless it's to copy.
const isPasteOrCopy = (event: KeyboardEvent) => (event.ctrlKey || event.metaKey) && !event.altKey && /^[cv]$/i.test(event.key);
document.addEventListener("keydown", (event) => {
  const selection = getSelection();
  if (document.activeElement !== document.body || !selection || selection.isCollapsed) return;
  if (!term.element.contains(selection.anchorNode)) return;
  if (["Shift", "Control", "Alt", "AltGraph", "Meta", "CapsLock"].includes(event.key)) return;
  if (isPasteOrCopy(event)) {
    if (event.key.toLowerCase() === "v") term.focus();
    return;
  }
  // The browser's own shortcuts on a Mac.
  if (event.metaKey) return;
  term.focus();
  // Left alone if wterm doesn't want it: the browser then puts what it types
  // (with a dead key or an IME, say) in the textarea.
  const handled = !document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", event));
  if (handled) event.preventDefault();
});

// Handles for debugging from the console and for the end-to-end tests.
Object.assign(window, { strata: { emulator, term, bootMode: plan.mode, network, disk, diskStatus, files } });
