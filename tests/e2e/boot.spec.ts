import { expect, type Page, test } from "@playwright/test";
import {
  bootMode,
  commandOutput,
  expectGuestClock,
  expectUname,
  expectWelcome,
  firstLineOf,
  kernelMessages,
  openVM,
  outputAfter,
  PROMPT,
  screenLines,
  typeLine,
  waitForOutput,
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
  // With the saved state there's no boot to wait for, just the download.
  // Typing goes through ghostty-web's own keyboard handling into onData.
  await openVM(page);
  promptAfterMs = Date.now() - start;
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
  // Say so once the foreground command is the one to interrupt: between the
  // commands of a list, bash itself gets the SIGINT and carries on.
  const mark = await typeLine(page, "sh -c 'echo started; exec sleep 600'; echo not-interrupted");
  await waitForOutput(page, mark, /2004l\r?started\r\n/);
  await page.keyboard.press("Control+c");
  expect(await commandOutput(page, mark)).not.toContain("\nnot-interrupted");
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

// With it on, the kernel would print "BUG: soft lockup" over the shell after the
// tab had been in the background, where v86 stops but the guest's clock doesn't.
test("the soft-lockup detector is off", async () => {
  expect(await firstLineOf(page, "cat /proc/sys/kernel/soft_watchdog")).toBe("0");
});
