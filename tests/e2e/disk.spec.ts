import { expect, type Page, test } from "@playwright/test";
import { bootMode, firstLineOf, screenLines, waitForPromptLine } from "./terminal";

// The persistent disk (~/work): kept in IndexedDB across reloads, one tab at a
// time, and wiped by the reset button. Each test gets a new browser context,
// so a new, empty IndexedDB.

/** Waits for the prompt and for `disk up` to be answered, then focuses the terminal. */
async function ready(page: Page, timeout = 60_000) {
  await waitForPromptLine(page, timeout);
  await expect
    .poll(() => page.evaluate(() => (window as any).strata.diskStatus.state), { timeout: 60_000 })
    .toMatch(/^(ok|failed)$/);
  await page.locator("#terminal").click();
}

/** Opens the VM, or reloads it, and waits until it's ready. */
async function open(page: Page, { reload = false, timeout = 60_000 } = {}) {
  if (reload) await page.reload();
  else await page.goto("/vm/");
  await ready(page, timeout);
}

/** Waits until every block the guest has written is committed to IndexedDB. */
async function flushed(page: Page) {
  await expect
    .poll(() => page.evaluate(() => (window as any).strata.disk.pendingBlocks), { timeout: 10_000 })
    .toBe(0);
}

/** Writes `text` to ~/work/`name` and waits until it's stored. */
async function writeFile(page: Page, name: string, text: string) {
  expect(await firstLineOf(page, `echo ${text} >~/work/${name}; sync; cat ~/work/${name}`)).toBe(text);
  await flushed(page);
}

const status = (page: Page) => page.locator("#disk-status");

test("files in ~/work survive a reload, after a restore and after a cold boot", async ({ page }) => {
  test.setTimeout(10 * 60_000);
  await open(page);
  expect(await bootMode(page)).toBe("state");
  await expect(status(page)).toHaveText(/^~\/work is kept in this browser · \d/);
  expect((await screenLines(page)).join("\n")).toContain("Files in ~/work/ are kept in this browser");
  expect(await firstLineOf(page, "findmnt -no SOURCE,FSTYPE /root/work")).toBe("/dev/sda ext4");
  await writeFile(page, "restored.txt", "from-a-restore");

  // A state that doesn't match the image, so the page cold boots.
  await page.route("**/images/debian/state.json", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), fsJsonSha256: "0".repeat(64) } });
  });
  await open(page, { reload: true, timeout: 8 * 60_000 });
  expect(await bootMode(page)).toBe("cold");
  expect(await firstLineOf(page, "cat ~/work/restored.txt")).toBe("from-a-restore");
  await writeFile(page, "cold.txt", "from-a-cold-boot");

  await page.unroute("**/images/debian/state.json");
  await open(page, { reload: true });
  expect(await bootMode(page)).toBe("state");
  expect(await firstLineOf(page, "cat ~/work/cold.txt")).toBe("from-a-cold-boot");
});

test("a second tab gets no disk and says why", async ({ context }) => {
  const first = await context.newPage();
  await open(first);
  await writeFile(first, "first.txt", "first-tab");

  const second = await context.newPage();
  await open(second);
  await expect(status(second)).toHaveText("~/work won't be kept: the disk is in use in another tab");
  await expect(second.locator("#disk-reset")).toBeHidden();
  expect((await screenLines(second)).join("\n")).toContain("Files in ~/work/ won't be kept this time");
  // A blank scratch disk, not the first tab's.
  expect(await firstLineOf(second, "ls ~/work/first.txt 2>&1 | grep -c 'No such'")).toBe("1");

  // Once the first tab is gone, the disk is free again.
  await first.close();
  await second.close();
  const third = await context.newPage();
  await open(third);
  await expect(status(third)).toHaveText(/^~\/work is kept in this browser/);
  expect(await firstLineOf(third, "cat ~/work/first.txt")).toBe("first-tab");
});

test("reset empties the disk", async ({ page }) => {
  await open(page);
  await writeFile(page, "doomed.txt", "soon-gone");
  page.once("dialog", (dialog) => dialog.accept());
  // Erases the database and reloads the page.
  await Promise.all([page.waitForEvent("load"), page.locator("#disk-reset").click()]);
  await ready(page);
  await expect(status(page)).toHaveText(/^~\/work is kept in this browser/);
  expect(await firstLineOf(page, "test -e ~/work/doomed.txt && echo there || echo gone")).toBe("gone");
});

test("without IndexedDB the guest still boots and says the files won't be kept", async ({ page }) => {
  await page.addInitScript(() => {
    IDBFactory.prototype.open = () => {
      throw new DOMException("The operation is insecure.", "SecurityError");
    };
  });
  await open(page);
  await expect(status(page)).toHaveText(
    "~/work won't be kept: IndexedDB is unavailable (SecurityError: The operation is insecure.)",
  );
  expect((await screenLines(page)).join("\n")).toContain("Files in ~/work/ won't be kept this time");
  // Still a working disk for this visit.
  expect(await firstLineOf(page, "echo scratch >~/work/x; cat ~/work/x")).toBe("scratch");
});
