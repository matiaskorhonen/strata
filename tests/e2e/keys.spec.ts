import { devices, expect, type Page, test } from "@playwright/test";
import { commandOutput, openVM, run, serialMark, typeLine, waitForOutput } from "./terminal";

// Boot once and run every test against the same shell.
test.describe.configure({ mode: "serial" });
let page: Page;

test.beforeAll(async ({ browser }) => {
  test.setTimeout(5 * 60_000);
  page = await browser.newPage();
  page.on("pageerror", (err) => console.error("page error:", err));
  await openVM(page);
});

test.afterAll(async () => {
  await page?.close();
});

const key = (name: string) => page.getByRole("toolbar", { name: "Terminal keys" }).getByRole("button", { name, exact: true });
const toggle = () => page.getByRole("button", { name: "Terminal keys", exact: true });
const terminalFocused = () =>
  page.evaluate(() => document.getElementById("terminal")!.contains(document.activeElement));

/** Presses `press`'s keys into a program that reads `count` bytes raw, and returns them in hex. */
async function bytes(count: number, press: () => Promise<void>): Promise<string> {
  const mark = await typeLine(
    page,
    `stty raw -echo; echo ready; head -c ${count} | od -An -tx1; stty sane`,
  );
  await waitForOutput(page, mark, /2004l\r?ready/);
  await press();
  return (await commandOutput(page, mark)).replace("ready", "").trim();
}

test("the bar opens from its button, and that's remembered", async () => {
  await expect(key("Ctrl+W")).toBeHidden();
  await expect(toggle()).toHaveAttribute("aria-expanded", "false");
  await toggle().click();
  await expect(toggle()).toHaveAttribute("aria-expanded", "true");
  await expect(key("Ctrl+W")).toBeVisible();
  // For touch screens only.
  await expect(key("Left")).toBeHidden();
  expect(await terminalFocused()).toBe(true);
  expect(await page.evaluate(() => localStorage.getItem("strata:keys"))).toBe("open");
});

test("the bar doesn't cover the terminal", async () => {
  const bar = (await page.locator("#keys").boundingBox())!;
  const terminal = (await page.locator("#terminal").boundingBox())!;
  expect(bar.y).toBeGreaterThanOrEqual(terminal.y + terminal.height);
  expect(bar.y + bar.height).toBeLessThanOrEqual(page.viewportSize()!.height);
});

test("keys the browser keeps reach the guest, and the focus stays in the terminal", async () => {
  const got = await bytes(6, async () => {
    for (const name of ["Ctrl+W", "Ctrl+N", "Ctrl+T", "Ctrl+V", "Escape", "Tab"]) await key(name).click();
  });
  expect(got).toBe("17 0e 14 16 1b 09");
  expect(await terminalFocused()).toBe(true);
});

test("Ctrl and Alt apply to the next key typed, and no more", async () => {
  const ctrl = key("Ctrl, for the next key");
  const alt = key("Alt (Meta), for the next key");
  const got = await bytes(9, async () => {
    await ctrl.click();
    await expect(ctrl).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.type("wx");
    await expect(ctrl).toHaveAttribute("aria-pressed", "false");
    await alt.click();
    await page.keyboard.type("fb");
    // Changing one's mind.
    await ctrl.click();
    await ctrl.click();
    await page.keyboard.type("a");
    await ctrl.click();
    await alt.click();
    await page.keyboard.type("gh");
  });
  expect(got).toBe("17 78 1b 66 62 61 1b 07 68");
});

test("keys typed with modifiers reach the guest as terminals send them", async () => {
  const got = await bytes(12, async () => {
    for (const name of ["Alt+b", "Alt+f", "Control+[", "Control+i", "Control+m", "Control+Space", "Shift+Tab", "Shift+Enter"]) {
      await page.keyboard.press(name);
    }
  });
  expect(got).toBe("1b 62 1b 66 1b 09 0d 00 1b 5b 5a 0d");
});

test("the bar can be used from the keyboard", async () => {
  const got = await bytes(2, async () => {
    await page.keyboard.press("Shift+F6");
    await expect(key("Escape")).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(key("Tab")).toBeFocused();
    // Past the keys that are only for touch screens.
    await page.keyboard.press("End");
    await expect(key("Ctrl+V")).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(key("Escape")).toBeFocused();
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("Enter");
    await expect.poll(terminalFocused).toBe(true);
    await page.keyboard.press("Shift+F6");
    await page.keyboard.press("Escape");
    await expect.poll(terminalFocused).toBe(true);
    await page.keyboard.type("q");
  });
  expect(got).toBe("16 71");
});

test("Ctrl+W searches in nano", async () => {
  await run(page, "printf 'one\\ntwo\\nthree\\n' >/tmp/search.txt");
  let mark = await serialMark(page);
  await page.keyboard.type("nano /tmp/search.txt\n");
  await waitForOutput(page, mark, /three/);
  mark = await serialMark(page);
  await key("Ctrl+W").click();
  await waitForOutput(page, mark, /Search/);
  mark = await serialMark(page);
  await page.keyboard.type("three\n");
  // Type where the search went, and save.
  await page.keyboard.type("x");
  await page.keyboard.press("Control+s");
  await waitForOutput(page, mark, /Wrote/);
  mark = await serialMark(page);
  await page.keyboard.press("Control+x");
  await waitForOutput(page, mark, /# $/);
  expect(await run(page, "cat /tmp/search.txt")).toBe("one\ntwo\nxthree\n");
});

test("Ctrl+W cuts in mg", async () => {
  let mark = await serialMark(page);
  await page.keyboard.type("mg /tmp/search.txt\n");
  await waitForOutput(page, mark, /xthree/);
  // Mark the start, go a line down, and kill the region.
  await page.keyboard.press("Control+Space");
  await key("Ctrl+N").click();
  await key("Ctrl+W").click();
  mark = await serialMark(page);
  await page.keyboard.press("Control+x");
  await page.keyboard.press("Control+s");
  await waitForOutput(page, mark, /Wrote/);
  mark = await serialMark(page);
  await page.keyboard.press("Control+x");
  await page.keyboard.press("Control+c");
  await waitForOutput(page, mark, /# $/);
  expect(await run(page, "cat /tmp/search.txt")).toBe("two\nxthree\n");
});

test("on a Mac, characters typed with Option reach the guest as they are", async ({ browser }) => {
  // Its own boot: the page looks at the platform as it loads.
  await page.close();
  page = await browser.newPage();
  await page.addInitScript(() => Object.defineProperty(navigator, "platform", { get: () => "MacIntel" }));
  await openVM(page);
  const got = await bytes(9, async () => {
    const cdp = await page.context().newCDPSession(page);
    for (const [key, code] of [["[", "Digit8"], ["|", "Digit7"], ["@", "KeyL"], ["∫", "KeyB"]]) {
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", modifiers: 1, key, code, text: key });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", modifiers: 1, key, code });
    }
    // Where Option types nothing else, it's still Meta.
    await page.keyboard.press("Alt+b");
    await page.keyboard.type("x");
  });
  expect(got).toBe("5b 7c 40 e2 88 ab 1b 62 78");
});

test("on a touch screen, the bar starts open and tapping sends arrows", async ({ browser }) => {
  // Its own boot: the pointer is the context's.
  await page.close();
  page = await browser.newPage({ ...devices["Pixel 7"] });
  await openVM(page);
  await expect(key("Ctrl+W")).toBeVisible();
  // One row, within the screen, below the terminal.
  const bar = (await page.locator("#keys").boundingBox())!;
  const terminal = (await page.locator("#terminal").boundingBox())!;
  expect(bar.height).toBeLessThanOrEqual(40);
  expect(bar.x).toBeGreaterThanOrEqual(0);
  expect(bar.x + bar.width).toBeLessThanOrEqual(page.viewportSize()!.width);
  expect(bar.y).toBeGreaterThanOrEqual(terminal.y + terminal.height);
  const got = await bytes(10, async () => {
    await key("Escape").tap();
    await key("Left").tap();
    await key("Ctrl, for the next key").tap();
    await key("Up").tap();
  });
  expect(got).toBe("1b 1b 5b 44 1b 5b 31 3b 35 41");
  expect(await terminalFocused()).toBe(true);
});
