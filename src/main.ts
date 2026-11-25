import "@fontsource/monaspace-neon/400.css";
import "@fontsource/monaspace-neon/400-italic.css";
import "@fontsource/monaspace-neon/700.css";
import "@fontsource/monaspace-neon/700-italic.css";
import { FitAddon, init, Terminal } from "ghostty-web";
import { V86 } from "v86";
import v86WasmUrl from "v86/build/v86.wasm?url";
import { debian, guestUrls } from "./guest";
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

const emulator = new V86({
  wasm_path: v86WasmUrl,
  bios: { url: `${base}bios/seabios.bin` },
  vga_bios: { url: `${base}bios/vgabios.bin` },
  memory_size: guest.memoryMiB * 1024 * 1024,
  vga_memory_size: 2 * 1024 * 1024,
  filesystem: guestUrls(guest, base),
  bzimage_initrd_from_filesystem: true,
  cmdline: guest.cmdline,
  disable_keyboard: true,
  disable_mouse: true,
  disable_speaker: true,
  autostart: true,
});

const batcher = new SerialBatcher(
  (chunk) => term.write(chunk),
  (cb) => requestAnimationFrame(cb),
);
emulator.add_listener("serial0-output-byte", (byte) => batcher.push(byte));
term.onData((data) => emulator.serial0_send(data));

// Handles for debugging from the console and for the end-to-end tests.
Object.assign(window, { strata: { emulator, term } });
