import { expect, type Page } from "@playwright/test";
import { loadVersions, rubyCommand } from "../../scripts/rubies.ts";

export const PROMPT = "root@strata:~# ";

/** The terminal's text (scrollback and screen), one string per row. */
export async function screenLines(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    // Set once the page has decided how to boot and created the emulator.
    const term = (window as any).strata?.term;
    if (!term) return [];
    const buf = term.buffer.active;
    const lines: string[] = [];
    for (let y = 0; y < buf.length; y++) {
      lines.push(buf.getLine(y)?.translateToString(true) ?? "");
    }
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

/** Runs `uname -m` at the prompt and checks the guest is still a working i686 shell. */
export async function expectUname(page: Page) {
  await page.keyboard.type("uname -m");
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await outputAfter(page, `${PROMPT}uname -m`))[0]).toBe("i686");
  await waitForPromptLine(page);
}

/** Checks the guest's clock (`date +%s`) is within a few seconds of the browser's. */
export async function expectGuestClock(page: Page) {
  await page.keyboard.type("date +%s");
  await page.keyboard.press("Enter");
  let guest = NaN;
  await expect
    .poll(async () => (guest = Number((await outputAfter(page, `${PROMPT}date +%s`))[0])))
    .toBeGreaterThan(0);
  const browser = (await page.evaluate(() => Date.now())) / 1000;
  expect(Math.abs(guest - browser), `guest ${guest}, browser ${browser}`).toBeLessThan(5);
  await waitForPromptLine(page);
}

/** Runs `command` at the prompt and returns the first line it prints. */
export async function firstLineOf(page: Page, command: string): Promise<string> {
  await page.keyboard.type(command);
  await page.keyboard.press("Enter");
  let line = "";
  await expect.poll(async () => (line = (await outputAfter(page, `${PROMPT}${command}`))[0] ?? "")).not.toBe("");
  await waitForPromptLine(page);
  return line;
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

/** Checks the welcome above the prompt names every Ruby in rubies/versions.json. */
export async function expectWelcome(page: Page) {
  const text = (await screenLines(page)).join("\n");
  for (const { version, released } of loadVersions()) {
    expect(text).toMatch(new RegExp(`^  ${rubyCommand(version).replaceAll(".", "\\.")} +released ${released}$`, "m"));
  }
  expect(text).toMatch(/^Try: ruby-\S+ -e /m);
}

/**
 * Starts counting the lines bash's readline accepts, from the guest's serial
 * output. Readline turns off the tty's echo while it edits a line and turns
 * it back on when the line is accepted, just after it switches bracketed paste
 * off (`ESC [?2004l`), so a count that has gone up means keystrokes sent from
 * then on are echoed.
 *
 * A person never types fast enough to notice: in Chromium on an Apple Silicon
 * Mac, from the saved state, echo is back 2.5 to 4 ms after Enter (measured by
 * sending a keystroke on every event-loop turn), as quickly for the first
 * `ruby-0.95` as for `cat`, so only a keystroke sent in the same task as the
 * Enter is lost. Playwright sends a whole line and a Ctrl-D in about 10 ms, so
 * the tests wait for this count before typing more.
 */
export async function countAcceptedLines(page: Page) {
  await page.evaluate(() => {
    const strata = (window as any).strata;
    strata.acceptedLines = 0;
    let tail = "";
    strata.emulator.add_listener("serial0-output-byte", (byte: number) => {
      tail = (tail + String.fromCharCode(byte)).slice(-8);
      if (tail === "\x1b[?2004l") strata.acceptedLines++;
    });
  });
}

/** Lines accepted since countAcceptedLines(). */
export async function acceptedLines(page: Page): Promise<number> {
  return page.evaluate(() => (window as any).strata.acceptedLines);
}
