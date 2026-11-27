import { expect, type Page, test } from "@playwright/test";
import {
  bootMode,
  expectGuestClock,
  expectUname,
  expectWelcome,
  kernelMessages,
  outputAfter,
  PROMPT,
  screenLines,
  waitForPromptLine,
} from "./terminal";

// Boot once and run every test against the same shell.
test.describe.configure({ mode: "serial" });
let page: Page;
let promptAfterMs: number;

test.beforeAll(async ({ browser }) => {
  test.setTimeout(5 * 60_000);
  page = await browser.newPage();
  page.on("pageerror", (err) => console.error("page error:", err));
  const start = Date.now();
  await page.goto("/vm/");
  // With the saved state there's no boot to wait for, just the download.
  await waitForPromptLine(page, 60_000);
  promptAfterMs = Date.now() - start;
  // Typing goes through ghostty-web's own keyboard handling into onData.
  await page.locator("#terminal").click();
});

test.afterAll(async () => {
  await page?.close();
});

test("restores the saved state straight to a prompt, without booting", async () => {
  console.log(`prompt after ${(promptAfterMs / 1000).toFixed(1)} s`);
  expect(await bootMode(page)).toBe("state");
  expect(kernelMessages(await screenLines(page))).toEqual([]);
});

test("a welcome above the prompt lists every Ruby", async () => {
  await expectWelcome(page);
});

test("the restored guest's clock is the browser's, not the build's", async () => {
  await expectGuestClock(page);
});

test("the restored guest is a working i686 shell", async () => {
  await expectUname(page);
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
