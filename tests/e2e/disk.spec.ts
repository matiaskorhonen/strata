import { expect, type Page, test } from "@playwright/test";
import { diskSettled, firstLineOf, openVM, screenLines, writeFile } from "./terminal";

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

test("files in ~/work outlive the tab, and a second tab gets no disk and says why", async ({ context }) => {
  const first = await context.newPage();
  await open(first);
  await expect(status(first)).toHaveText(/^~\/work is kept in this browser · \d/);
  expect((await screenLines(first)).join("\n")).toContain("Files in ~/work/ are kept in this browser");
  expect(await firstLineOf(first, "findmnt -no SOURCE,FSTYPE /root/work")).toBe("/dev/sda ext4");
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
