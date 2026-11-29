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
  run,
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
  // Typing goes through wterm's own keyboard handling into onData.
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
  // Playwright types characters missing from its US layout as plain insertText.
  expect(await firstLineOf(page, "echo ä€🙂")).toBe("ä€🙂");
});

test("pasted text round-trips as UTF-8", async () => {
  await page.keyboard.type("echo ");
  await page.evaluate((text) => {
    const data = new DataTransfer();
    data.setData("text/plain", text);
    document.activeElement!.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
    );
  }, "ö£🙃");
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await outputAfter(page, `${PROMPT}echo ö£🙃`))[0]).toBe("ö£🙃");
});

test("typing goes to the guest after text is selected", async () => {
  await page.locator(".term-row", { hasText: "Try: ruby-" }).first().dblclick({ position: { x: 4, y: 4 } });
  expect(await page.evaluate(() => getSelection()!.toString())).toBe("Try");
  // The first key is the one at risk, whether or not it's text.
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("Control+u");
  expect(await firstLineOf(page, "echo selected")).toBe("selected");
  await page.locator(".term-row", { hasText: "Try: ruby-" }).first().dblclick({ position: { x: 4, y: 4 } });
  expect(await firstLineOf(page, "echo again")).toBe("again");
});

test("the scrollback keeps 10,000 lines, and showing it doesn't change the grid", async () => {
  const size = () =>
    page.evaluate(() => {
      const { term } = (window as any).strata;
      return [term.cols, term.rows];
    });
  const before = await size();
  // Each number on a line of its own; more lines than are kept.
  await run(page, "seq 12000");
  const kept = await page.evaluate(() => (window as any).strata.term.bridge.getScrollbackCount());
  expect(kept).toBeGreaterThanOrEqual(10_000);
  const numbers = (await screenLines(page)).filter((line) => /^\d+$/.test(line)).map(Number);
  expect(numbers.length).toBeGreaterThanOrEqual(10_000);
  expect(numbers).toEqual(numbers.map((_, i) => numbers[0] + i));
  expect(numbers.at(-1)).toBe(12_000);
  expect(await size()).toEqual(before);
});

// With it on, the kernel would print "BUG: soft lockup" over the shell after the
// tab had been in the background, where v86 stops but the guest's clock doesn't.
test("the soft-lockup detector is off", async () => {
  expect(await firstLineOf(page, "cat /proc/sys/kernel/soft_watchdog")).toBe("0");
});
