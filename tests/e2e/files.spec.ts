import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, type Page, test } from "@playwright/test";
import { bootMode, firstLineOf, outputAfter, PROMPT, screenLines, waitForPromptLine } from "./terminal";

// File transfers over the virtio console (src/files.ts, strata-files).

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const note = (page: Page) => page.locator("#files");

/** Waits for the prompt, and until files can be transferred. */
async function ready(page: Page, timeout = 60_000) {
  await waitForPromptLine(page, timeout);
  await expect(page.locator("#upload")).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => page.evaluate(() => (window as any).strata.files.connected)).toBe(true);
  await page.locator("#terminal").click();
}

async function upload(page: Page, name: string, buffer: Buffer) {
  await page.locator("#upload-input").setInputFiles({ name, mimeType: "application/octet-stream", buffer });
}

/** Types `download <args>` and returns the file the browser saves. */
async function download(page: Page, args: string) {
  const saved = page.waitForEvent("download");
  await page.keyboard.type(`download ${args}`);
  await page.keyboard.press("Enter");
  const file = await saved;
  return { name: file.suggestedFilename(), data: await readFile(await file.path()) };
}

test("uploads and downloads a file, after a restore, and it survives a reload", async ({ page }) => {
  await page.goto("/vm/");
  await ready(page);
  expect(await bootMode(page)).toBe("state");
  expect((await screenLines(page)).join("\n")).toContain("download FILE saves one to your computer.");

  const data = randomBytes(3_000_000);
  await upload(page, "data.bin", data);
  await expect(note(page)).toHaveText("Uploaded ~/work/data.bin.");
  expect(await firstLineOf(page, "sha256sum ~/work/data.bin | cut -c1-64")).toBe(sha256(data));

  const got = await download(page, "work/data.bin");
  expect(got.name).toBe("data.bin");
  expect(sha256(got.data)).toBe(sha256(data));
  await expect
    .poll(async () => (await outputAfter(page, `${PROMPT}download work/data.bin`))[0])
    .toBe("work/data.bin: sent to your browser");
  await expect(note(page)).toHaveText("Downloaded data.bin (2.9 MiB).");
  await waitForPromptLine(page);

  // A taken name gets a suffix.
  await upload(page, "data.bin", Buffer.from("other"));
  await expect(note(page)).toHaveText("Uploaded ~/work/data-1.bin.");

  expect(await firstLineOf(page, "sync; cat ~/work/data-1.bin; echo")).toBe("other");
  await expect.poll(() => page.evaluate(() => (window as any).strata.disk.pendingBlocks)).toBe(0);
  await page.reload();
  await ready(page);
  expect(await firstLineOf(page, "sha256sum ~/work/data.bin | cut -c1-64")).toBe(sha256(data));
});

test("uploads files dropped on the terminal", async ({ page }) => {
  await page.goto("/vm/");
  await ready(page);
  const transfer = await page.evaluateHandle(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(["one"], "one.txt"));
    dt.items.add(new File([""], "empty.txt"));
    return dt;
  });
  const terminal = page.locator("#terminal");
  await terminal.dispatchEvent("dragover", { dataTransfer: transfer });
  await expect(page.locator("body")).toHaveClass("dropping");
  await terminal.dispatchEvent("drop", { dataTransfer: transfer });
  await expect(note(page)).toHaveText("Uploaded ~/work/one.txt, ~/work/empty.txt.");
  await expect(page.locator("body")).not.toHaveClass("dropping");
  expect(await firstLineOf(page, "cat ~/work/one.txt ~/work/empty.txt; echo")).toBe("one");
});

test("says why an upload doesn't fit, and leaves nothing behind", async ({ page }) => {
  await page.goto("/vm/");
  await ready(page);
  // Root may use every block, so fill the disk for real.
  await firstLineOf(page, "fallocate -l $(( $(df -B1 --output=avail ~/work | tail -1) - 1000000 )) ~/work/fill; echo filled");
  await upload(page, "big.bin", randomBytes(4_000_000));
  await expect(note(page)).toHaveText("Couldn't upload big.bin: No space left on device.", { timeout: 60_000 });
  expect(await firstLineOf(page, "ls -A ~/work | grep -v lost+found | xargs")).toBe("fill");
  // And the channel still works.
  await upload(page, "small.txt", Buffer.from("small"));
  await expect(note(page)).toHaveText("Uploaded ~/work/small.txt.");
});

test("recovers when the guest's service restarts", async ({ page }) => {
  await page.goto("/vm/");
  await ready(page);
  // `connected` stays true until the new process announces itself, so wait for
  // its two ready frames: that, and its answer to the page's hello.
  await page.evaluate(() => {
    const strata = (window as any).strata;
    strata.readyFrames = 0;
    strata.emulator.add_listener("virtio-console1-output-bytes", (bytes: Uint8Array) => {
      if (String.fromCharCode(bytes[4]) === "R") strata.readyFrames++;
    });
  });
  expect(await firstLineOf(page, "systemctl restart strata-files; echo restarted")).toBe("restarted");
  await expect.poll(() => page.evaluate(() => (window as any).strata.readyFrames)).toBe(2);
  await upload(page, "after.txt", Buffer.from("after"));
  await expect(note(page)).toHaveText("Uploaded ~/work/after.txt.");
  expect((await download(page, "/root/work/after.txt")).data.toString()).toBe("after");
});

test("transfers files after a cold boot", async ({ page }) => {
  test.setTimeout(10 * 60_000);
  await page.route("**/images/debian/state.json", (route) => route.fulfill({ status: 404 }));
  await page.goto("/vm/");
  await ready(page, 8 * 60_000);
  expect(await bootMode(page)).toBe("cold");
  const data = randomBytes(200_000);
  await upload(page, "cold.bin", data);
  await expect(note(page)).toHaveText("Uploaded ~/work/cold.bin.", { timeout: 60_000 });
  expect(sha256((await download(page, "~/work/cold.bin")).data)).toBe(sha256(data));
});
