import { expect, test } from "@playwright/test";
import { bootMode, expectUname, kernelMessages, screenLines, waitForPromptLine } from "./terminal";

test("a state saved from a different image falls back to a cold boot", async ({ page }) => {
  test.setTimeout(5 * 60_000);
  // Serve the real manifest with the index hash changed, as if the image had
  // been rebuilt without rebuilding the state.
  await page.route("**/images/debian/state.json", async (route) => {
    const res = await route.fetch();
    const manifest = await res.json();
    await route.fulfill({ response: res, json: { ...manifest, fsJsonSha256: "0".repeat(64) } });
  });
  const stateRequests: string[] = [];
  page.on("request", (req) => {
    if (req.url().endsWith("/state.bin.zst")) stateRequests.push(req.url());
  });
  const warnings: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "warning") warnings.push(msg.text());
  });

  await page.goto("/");
  await waitForPromptLine(page, 4 * 60_000);

  expect(await bootMode(page)).toBe("cold");
  expect(warnings.join("\n")).toContain("fsJsonSha256 mismatch");
  expect(stateRequests).toEqual([]);
  expect(kernelMessages(await screenLines(page))).not.toEqual([]);

  await page.locator("#terminal").click();
  await expectUname(page);
});
