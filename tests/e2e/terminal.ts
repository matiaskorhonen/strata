import { expect, type Page } from "@playwright/test";
import { loadVersions, rubyCommand } from "../../scripts/rubies.ts";

export const PROMPT = "root@strata:~# ";

/** The terminal's text (scrollback and screen), one string per row. */
export async function screenLines(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    // Set once the page has decided how to boot and created the emulator.
    const core = (window as any).strata?.term.bridge;
    if (!core) return [];
    const cols = core.getCols();
    // A cell that's the right half of a wide character has width 0.
    const text = (length: number, cell: (col: number) => { char: number; chars?: string; width?: number }) => {
      let line = "";
      for (let x = 0; x < length; x++) {
        const { char, chars, width } = cell(x);
        if (width !== 0) line += chars ?? (char ? String.fromCodePoint(char) : " ");
      }
      return line.trimEnd();
    };
    const lines: string[] = [];
    // The scrollback counts back from the screen.
    for (let y = core.getScrollbackCount() - 1; y >= 0; y--) {
      lines.push(text(core.getScrollbackLineLen(y), (x) => core.getScrollbackCell(y, x)));
    }
    for (let y = 0; y < core.getRows(); y++) lines.push(text(cols, (x) => core.getCell(y, x)));
    return lines;
  });
}

/** Rows printed after the last line that starts with `marker`. */
export async function outputAfter(page: Page, marker: string): Promise<string[]> {
  const lines = await screenLines(page);
  const idx = lines.findLastIndex((l) => l.startsWith(marker));
  return idx === -1 ? [] : lines.slice(idx + 1);
}

export async function waitForPromptLine(page: Page, timeout?: number) {
  await expect
    .poll(async () => (await screenLines(page)).filter((l) => l.trim()).at(-1), { timeout })
    .toBe(PROMPT.trimEnd());
}

/** Kernel log lines ("[    0.000000] ...") or the kernel banner. */
export function kernelMessages(lines: string[]): string[] {
  return lines.filter((l) => /^\[\s*\d+\.\d+\]/.test(l) || l.includes("Linux version"));
}

export async function bootMode(page: Page): Promise<string> {
  return page.evaluate(() => (window as any).strata.bootMode);
}

/**
 * Loads the VM page, waits for the prompt, and focuses the terminal. Without
 * `navigate`, only waits, for a page that is loading already.
 */
export async function openVM(page: Page, { navigate = true, timeout = 60_000 } = {}) {
  if (navigate) await page.goto("/vm/");
  await waitForPromptLine(page, timeout);
  await captureSerial(page);
  await page.locator("#terminal").click();
}

/** Waits for the page's answer about the persistent disk. */
export async function diskSettled(page: Page) {
  await expect
    .poll(() => page.evaluate(() => (window as any).strata.diskStatus.state), { timeout: 120_000 })
    .toMatch(/^(ok|failed)$/);
}

/** Waits until every block the guest has written is committed to IndexedDB. */
export async function flushed(page: Page) {
  await expect
    .poll(() => page.evaluate(() => (window as any).strata.disk.pendingBlocks), { timeout: 30_000 })
    .toBe(0);
}

/** Writes `text` to ~/work/`name` and waits until it's stored. */
export async function writeFile(page: Page, name: string, text: string) {
  expect(await firstLineOf(page, `echo ${text} >~/work/${name}; sync; cat ~/work/${name}`)).toBe(text);
  await flushed(page);
}

/**
 * Keeps the guest's serial output, for run() and waitForOutput(). Reading it
 * from there rather than from the screen means that a redrawn prompt doesn't
 * matter: just after a restore, the guest's terminal size arrives, and readline
 * redraws the line being typed, sometimes over a command's first output.
 */
async function captureSerial(page: Page) {
  await page.evaluate(() => {
    const strata = (window as any).strata;
    strata.serial = "";
    strata.emulator.add_listener("serial0-output-byte", (byte: number) => {
      strata.serial += String.fromCharCode(byte);
    });
  });
}

/** How much serial output there has been, to pass to waitForOutput(). */
export async function serialMark(page: Page): Promise<number> {
  return page.evaluate(() => (window as any).strata.serial.length);
}

/** Waits for serial output after `mark` to match `pattern`, and returns the match's groups. */
export async function waitForOutput(page: Page, mark: number, pattern: RegExp, timeout = 60_000): Promise<string[]> {
  try {
    const match = await page.waitForFunction(
      ([from, source]) => new RegExp(source).exec((window as any).strata.serial.slice(from))?.slice(),
      [mark, pattern.source] as const,
      { timeout, polling: 50 },
    );
    return (await match.jsonValue()) as string[];
  } catch (e) {
    const got = await page.evaluate((from) => (window as any).strata.serial.slice(from), mark).catch(() => "?");
    throw new Error(`no ${pattern} in serial output ${JSON.stringify(got.slice(-2000))}`, { cause: e });
  }
}

/**
 * Readline turns bracketed paste off when it accepts a line, just after it
 * turns the tty's echo back on, and on again before the next prompt. So what
 * a command prints is what's between the two. Redraws don't do either.
 */
const ACCEPTED = /\x1b\[\?2004l\r?/;
const PROMPT_AFTER = /\x1b\[\?2004h[^]*?# /;

/** Types a line and waits until bash has accepted it, so that what's typed next is echoed. */
export async function typeLine(page: Page, line: string): Promise<number> {
  const mark = await serialMark(page);
  await page.keyboard.type(line);
  await page.keyboard.press("Enter");
  await waitForOutput(page, mark, ACCEPTED);
  return mark;
}

/** What the line typed at `mark` printed, once the prompt is back. */
export async function commandOutput(page: Page, mark: number, timeout?: number): Promise<string> {
  const [, bytes] = await waitForOutput(
    page,
    mark,
    new RegExp(`${ACCEPTED.source}([^]*?)${PROMPT_AFTER.source}`),
    timeout,
  );
  return Buffer.from(bytes, "latin1").toString("utf8").replaceAll("\r\n", "\n");
}

/** Runs `command` at the prompt and returns everything it prints. */
export async function run(page: Page, command: string, timeout?: number): Promise<string> {
  return commandOutput(page, await typeLine(page, command), timeout);
}

/** Runs `command` at the prompt and returns the first line it prints. */
export async function firstLineOf(page: Page, command: string): Promise<string> {
  return (await run(page, command)).split("\n")[0];
}

/** Runs `uname -m` at the prompt and checks the guest is still a working i686 shell. */
export async function expectUname(page: Page) {
  expect(await firstLineOf(page, "uname -m")).toBe("i686");
}

/**
 * Checks the guest's clock (`date +%s`) is within a few seconds of the
 * browser's. `date` runs at some point between the two readings of the
 * browser's clock, however long it takes to load and print.
 */
export async function expectGuestClock(page: Page) {
  const now = () => page.evaluate(() => Date.now() / 1000);
  const before = await now();
  const guest = Number(await firstLineOf(page, "date +%s"));
  const after = await now();
  expect(guest, `guest ${guest}, browser ${before} to ${after}`).toBeGreaterThan(before - 5);
  expect(guest, `guest ${guest}, browser ${before} to ${after}`).toBeLessThan(after + 5);
}

/** The browser's UTC offset now, as `date +%z` prints it (e.g. `+0530`). */
export async function browserOffset(page: Page): Promise<string> {
  const minutes = await page.evaluate(() => -new Date().getTimezoneOffset());
  const abs = Math.abs(minutes);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${minutes < 0 ? "-" : "+"}${pad(Math.floor(abs / 60))}${pad(abs % 60)}`;
}

/**
 * Checks the guest is in the browser's zone: `date +%z` prints the browser's
 * offset, and the guest's local time is what the browser makes of the guest's
 * Unix time. Comparing the guest with itself, rather than with the browser's
 * clock, keeps a guest clock a few seconds slow (see expectGuestClock) from
 * failing this at a minute boundary.
 */
export async function expectGuestZone(page: Page) {
  expect(await firstLineOf(page, "date +%z")).toBe(await browserOffset(page));
  const [seconds, local] = (await firstLineOf(page, "date '+%s %Y-%m-%d %H:%M:%S'")).split(/ (.*)/);
  const want = await page.evaluate((s) => {
    const d = new Date(Number(s) * 1000);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }, seconds);
  expect(local, `guest Unix time ${seconds}`).toBe(want);
}

/** Checks the welcome above the prompt names every Ruby in rubies/versions.toml. */
export async function expectWelcome(page: Page) {
  const text = (await screenLines(page)).join("\n");
  for (const { version, released } of loadVersions()) {
    expect(text).toMatch(new RegExp(`^  ${rubyCommand(version).replaceAll(".", "\\.")} +released ${released}$`, "m"));
  }
  expect(text).toMatch(/^Try: ruby-\S+ -e /m);
  expect(text).toMatch(/^For an interactive Ruby, run irb-<version> /m);
}
