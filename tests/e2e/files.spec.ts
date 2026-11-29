import { createHash, randomBytes } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { download, filesReady, upload } from "./files";
import { bootMode, commandOutput, firstLineOf, flushed, openVM, run, screenLines } from "./terminal";

// File transfers over the virtio console (src/files.ts, strata-files).

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");
const note = (page: Page) => page.locator("#files");

// One page for every test, like ruby.spec.ts. Each test uses its own files.
let page: Page;

test.beforeAll(async ({ browser }) => {
  page = await browser.newPage();
  await open(page);
});

test.afterAll(async () => {
  await page?.close();
});

/** Opens the VM and waits until files can be transferred. */
async function open(page: Page) {
  await openVM(page);
  await filesReady(page);
}

test("uploads and downloads a file, after a restore, and it survives a reload", async () => {
  expect(await bootMode(page)).toBe("state");
  expect((await screenLines(page)).join("\n")).toContain("download FILE saves one to your computer.");

  const data = randomBytes(3_000_000);
  await upload(page, "data.bin", data);
  await expect(note(page)).toHaveText("Uploaded ~/work/data.bin.");
  expect(await firstLineOf(page, "sha256sum ~/work/data.bin | cut -c1-64")).toBe(sha256(data));

  const got = await download(page, "work/data.bin");
  expect(got.name).toBe("data.bin");
  expect(sha256(got.data)).toBe(sha256(data));
  expect((await commandOutput(page, got.mark)).trim()).toBe("work/data.bin: sent to your browser");
  await expect(note(page)).toHaveText("Downloaded data.bin (2.9 MiB).");

  // A taken name gets a suffix.
  await upload(page, "data.bin", Buffer.from("other"));
  await expect(note(page)).toHaveText("Uploaded ~/work/data-1.bin.");

  expect(await firstLineOf(page, "sync; cat ~/work/data-1.bin; echo")).toBe("other");
  await flushed(page);
  await open(page);
  expect(await firstLineOf(page, "sha256sum ~/work/data.bin | cut -c1-64")).toBe(sha256(data));
});

test("uploads files dropped on the terminal", async () => {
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

test("recovers when the guest's service restarts", async () => {
  // `connected` stays true until the new process announces itself, so wait for
  // its two ready frames: that, and its answer to the page's hello.
  await page.evaluate(() => {
    const strata = (window as any).strata;
    strata.readyFrames = 0;
    strata.emulator.add_listener("virtio-console1-output-bytes", (bytes: Uint8Array) => {
      if (String.fromCharCode(bytes[4]) === "R") strata.readyFrames++;
    });
  });
  await run(page, "systemctl restart strata-files");
  await expect.poll(() => page.evaluate(() => (window as any).strata.readyFrames)).toBe(2);
  await upload(page, "after.txt", Buffer.from("after"));
  await expect(note(page)).toHaveText("Uploaded ~/work/after.txt.");
  expect((await download(page, "/root/work/after.txt")).data.toString()).toBe("after");
});

test("says why an upload doesn't fit, and leaves nothing behind", async () => {
  const files = "ls -A ~/work | grep -v lost+found | xargs";
  // Root may use every block, so fill the disk for real.
  await run(page, "fallocate -l $(( $(df -B1 --output=avail ~/work | tail -1) - 1000000 )) ~/work/fill");
  const before = await firstLineOf(page, files);
  expect(before).toContain("fill");
  await upload(page, "big.bin", randomBytes(4_000_000));
  await expect(note(page)).toHaveText("Couldn't upload big.bin: No space left on device.", { timeout: 60_000 });
  expect(await firstLineOf(page, files)).toBe(before);
  // And the channel still works.
  await upload(page, "small.txt", Buffer.from("small"));
  await expect(note(page)).toHaveText("Uploaded ~/work/small.txt.");
});
