import { readFile } from "node:fs/promises";
import { expect, type Page } from "@playwright/test";
import { typeLine } from "./terminal";

/** Waits until files can be transferred, which is once the disk is mounted. */
export async function filesReady(page: Page) {
  await expect(page.locator("#upload")).toBeVisible({ timeout: 120_000 });
  await expect.poll(() => page.evaluate(() => (window as any).strata.files.connected)).toBe(true);
  await page.locator("#terminal").click();
}

export async function upload(page: Page, name: string, buffer: Buffer) {
  await page.locator("#upload-input").setInputFiles({ name, mimeType: "application/octet-stream", buffer });
}

/** Types `download <args>` and returns the file the browser saves, and the mark for commandOutput(). */
export async function download(page: Page, args: string) {
  const saved = page.waitForEvent("download");
  const mark = await typeLine(page, `download ${args}`);
  const file = await saved;
  return { mark, name: file.suggestedFilename(), data: await readFile(await file.path()) };
}
