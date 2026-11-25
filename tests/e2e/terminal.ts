import { expect, type Page } from "@playwright/test";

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
