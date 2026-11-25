import { expect, type Page, test } from "@playwright/test";

const PROMPT = "root@strata:~# ";

/** The terminal's text (scrollback and screen), one string per row. */
async function screenLines(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const { term } = (window as any).strata;
    const buf = term.buffer.active;
    const lines: string[] = [];
    for (let y = 0; y < buf.length; y++) {
      lines.push(buf.getLine(y)?.translateToString(true) ?? "");
    }
    return lines;
  });
}

/** Rows printed after the last line that starts with `marker`. */
async function outputAfter(page: Page, marker: string): Promise<string[]> {
  const lines = await screenLines(page);
  const idx = lines.findLastIndex((l) => l.startsWith(marker));
  return idx === -1 ? [] : lines.slice(idx + 1);
}

async function waitForPromptLine(page: Page, timeout?: number) {
  await expect
    .poll(async () => (await screenLines(page)).filter((l) => l.trim()).at(-1), { timeout })
    .toBe(PROMPT.trimEnd());
}

// Boot once and run every test against the same shell.
test.describe.configure({ mode: "serial" });
let page: Page;

test.beforeAll(async ({ browser }) => {
  test.setTimeout(5 * 60_000);
  page = await browser.newPage();
  page.on("pageerror", (err) => console.error("page error:", err));
  await page.goto("/");
  await waitForPromptLine(page, 4 * 60_000);
  // Typing goes through ghostty-web's own keyboard handling into onData.
  await page.locator("#terminal").click();
});

test.afterAll(async () => {
  await page?.close();
});

test("boots to a root shell on an i686 guest", async () => {
  await page.keyboard.type("uname -m");
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await outputAfter(page, `${PROMPT}uname -m`))[0]).toBe("i686");
  await waitForPromptLine(page);
});

test("line editing: backspace and cursor movement", async () => {
  await page.keyboard.type("echo helo");
  await page.keyboard.press("Backspace");
  await page.keyboard.type("lo wrld");
  for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowLeft");
  await page.keyboard.type("o");
  await page.keyboard.press("Enter");
  await expect
    .poll(async () => (await outputAfter(page, `${PROMPT}echo hello world`))[0])
    .toBe("hello world");
});

test("Ctrl-C interrupts the foreground command", async () => {
  await page.keyboard.type("sleep 600; echo not-interrupted");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(1000);
  await page.keyboard.press("Control+c");
  await waitForPromptLine(page);
  const lines = await screenLines(page);
  expect(lines.join("\n")).not.toContain("\nnot-interrupted");
});

test("non-ASCII input round-trips as UTF-8", async () => {
  // Playwright types characters missing from its US layout as plain
  // insertText, which ghostty-web ignores (it handles keydown, paste and IME
  // composition), so paste them instead.
  await page.keyboard.type("echo ");
  await page.evaluate((text) => {
    const data = new DataTransfer();
    data.setData("text/plain", text);
    document.activeElement!.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
    );
  }, "ä€🙂");
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await outputAfter(page, `${PROMPT}echo ä€🙂`))[0]).toBe("ä€🙂");
});
