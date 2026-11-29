import { expect, type Page, test } from "@playwright/test";
import { diskSettled, firstLineOf, openVM, run, screenLines, writeFile } from "./terminal";

// The persistent disk (~/work): kept in IndexedDB across reloads, one tab at a
// time, and wiped by the reset button. cold-boot.spec.ts checks it survives a
// cold boot. Each test gets a new browser context,
// so a new, empty IndexedDB.

/** Opens the VM and waits until it's ready. */
async function open(page: Page) {
  await openVM(page);
  await diskSettled(page);
}

const status = (page: Page) => page.locator("#disk-status");
const disk = (page: Page) => page.locator("#disk");
const toggle = (page: Page) => page.locator("#disk-toggle");
const popover = (page: Page) => page.locator("#disk-popover");

test("files in ~/work outlive the tab, and a second tab gets no disk and says why", async ({ context }) => {
  const first = await context.newPage();
  await open(first);
  await expect(status(first)).toHaveText("~/work is kept in this browser");
  await expect(disk(first)).toHaveAttribute("data-kind", "kept");
  await expect(first.locator("#disk-size")).toHaveText("0 MiB");
  await expect(status(first)).toHaveClass("visually-hidden");
  await expect(popover(first)).toBeHidden();
  await toggle(first).click();
  await expect(popover(first)).toBeVisible();
  await expect(popover(first)).toContainText("~/work is kept in this browser");
  // Nothing of the filesystem's own overhead.
  await expect(first.locator("#disk-numbers")).toHaveText("0/231 MiB");
  await expect(popover(first).getByRole("meter")).toHaveAttribute("aria-valuetext", "0/231 MiB");
  await expect(popover(first)).toContainText("Drop files on the page");
  await expect(popover(first)).toContainText("download FILE");
  await expect(first.locator("#disk-reset")).toBeVisible();
  // Escape goes back to the toggle, a click anywhere else to the terminal.
  await first.keyboard.press("Escape");
  await expect(popover(first)).toBeHidden();
  await expect(toggle(first)).toBeFocused();
  await toggle(first).click();
  await expect(popover(first)).toBeVisible();
  await first.mouse.click(100, 400);
  await expect(popover(first)).toBeHidden();
  await expect(toggle(first)).not.toBeFocused();
  expect((await screenLines(first)).join("\n")).toContain("Files in ~/work/ are kept in this browser");
  expect(await firstLineOf(first, "findmnt -no SOURCE,FSTYPE /root/work")).toBe("/dev/sda ext4");
  await writeFile(first, "first.txt", "first-tab");

  const second = await context.newPage();
  await open(second);
  await expect(status(second)).toHaveText("~/work won't be kept: the disk is in use in another tab");
  await expect(disk(second)).toHaveAttribute("data-kind", "lost");
  await toggle(second).click();
  await expect(popover(second)).toContainText("the disk is in use in another tab");
  await expect(second.locator("#disk-reset")).toBeHidden();
  await second.mouse.click(100, 400);
  await expect(popover(second)).toBeHidden();
  await expect(second.locator("#disk-size")).toBeEmpty();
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

test("the disk's usage follows files being written and deleted", async ({ page }) => {
  await open(page);
  const size = page.locator("#disk-size");
  const numbers = page.locator("#disk-numbers");
  const bar = page.locator("#disk-bar");
  await expect(size).toHaveText("0 MiB");
  await run(page, "head -c 20971520 /dev/urandom >~/work/big; sync");
  await expect(size).toHaveText("20 MiB");
  await expect(numbers).toHaveText("20/231 MiB");
  const [value, max] = await bar.evaluate((el) =>
    ["valuenow", "valuemax"].map((name) => Number(el.getAttribute(`aria-${name}`))),
  );
  expect(value / max).toBeCloseTo(20 / 231, 2);
  const color = () => bar.evaluate((el) => getComputedStyle(el, "::before").backgroundColor);
  await expect(bar).toHaveAttribute("data-level", "normal");
  expect(await color()).toBe("rgb(129, 162, 190)");
  // 184 MiB is just under 80%, 185 over it; 207 and 208 are either side of 90%.
  for (const [mib, level, rgb] of [
    [184, "normal", "rgb(129, 162, 190)"],
    [185, "high", "rgb(240, 198, 116)"],
    [207, "high", "rgb(240, 198, 116)"],
    [208, "critical", "rgb(204, 102, 102)"],
  ] as const) {
    await run(page, `fallocate -l ${mib}M ~/work/big; sync`);
    await expect(numbers).toHaveText(`${mib}/231 MiB`);
    await expect(bar).toHaveAttribute("data-level", level);
    expect(await color()).toBe(rgb);
  }
  // Deleted files' blocks are still stored, but the space is free.
  await run(page, "rm ~/work/big; sync");
  await expect(size).toHaveText("0 MiB");
  await expect(numbers).toHaveText("0/231 MiB");
});

test("reset empties the disk", async ({ page }) => {
  await open(page);
  await writeFile(page, "doomed.txt", "soon-gone");
  await toggle(page).click();
  page.once("dialog", (dialog) => dialog.accept());
  // Erases the database and reloads the page.
  await Promise.all([page.waitForEvent("load"), page.locator("#disk-reset").click()]);
  await openVM(page, { navigate: false });
  await diskSettled(page);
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
