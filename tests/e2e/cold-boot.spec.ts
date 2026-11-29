// The only test that cold boots all the way to a prompt, which takes minutes on
// CI (fallback.spec.ts checks just the decision), so it checks the guest as a
// whole: the welcome, the shell, the clock, a non-UTC zone, the disk, file
// transfers and networking. In the "network" project, for the latter.
import { createHash, randomBytes } from "node:crypto";
import { expect, test } from "@playwright/test";
import { download, filesReady, upload } from "./files";
import { bashGet, expectNetworkUp, stubTurnstile } from "./network";
import {
  bootMode,
  diskSettled,
  expectGuestClock,
  expectGuestZone,
  expectUname,
  expectWelcome,
  firstLineOf,
  flushed,
  kernelMessages,
  openVM,
  run,
  screenLines,
  writeFile,
} from "./terminal";

test.skip(!!process.env.BASE_URL, "needs the local Worker and fixture server");
test.use({ timezoneId: "Asia/Kolkata" });

const sha256 = (data: Buffer) => createHash("sha256").update(data).digest("hex");

test("a cold-booted guest works, and ~/work moves between it and a restored one", async ({ page }) => {
  // A cold boot in Chromium takes about two minutes on a typical CI runner,
  // but over four on the slowest. Leave room for that.
  test.setTimeout(13 * 60_000);
  await stubTurnstile(page.context());
  await openVM(page);
  expect(await bootMode(page)).toBe("state");
  await diskSettled(page);
  await writeFile(page, "restored.txt", "from-a-restore");

  // As if the image had been rebuilt without rebuilding the state (the first
  // case in fallback.spec.ts).
  await page.route("**/images/debian/state.json", async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, json: { ...(await res.json()), fsJsonSha256: "0".repeat(64) } });
  });
  await openVM(page, { timeout: 7 * 60_000 });
  expect(await bootMode(page)).toBe("cold");
  expect(kernelMessages(await screenLines(page))).not.toEqual([]);
  await expectWelcome(page);
  await expectUname(page);
  // strata-quiet-console has kept the kernel's messages, from drivers udev is
  // still loading, off the shell's console.
  expect(await firstLineOf(page, "cut -f1 /proc/sys/kernel/printk")).toBe("1");
  // So the console doesn't get false soft-lockup reports after the tab has
  // been in the background (images/debian/sysctl/).
  expect(await firstLineOf(page, "cat /proc/sys/kernel/soft_watchdog")).toBe("0");
  await expectGuestClock(page);
  await expectGuestZone(page);

  await filesReady(page);
  expect(await firstLineOf(page, "cat ~/work/restored.txt")).toBe("from-a-restore");
  const data = randomBytes(200_000);
  await upload(page, "cold.bin", data);
  await expect(page.locator("#files")).toHaveText("Uploaded ~/work/cold.bin.", { timeout: 60_000 });
  expect(sha256((await download(page, "~/work/cold.bin")).data)).toBe(sha256(data));

  await expectNetworkUp(page);
  expect(await run(page, bashGet("fixture.test", "/cold"))).toContain("strata fixture: GET /cold");

  await run(page, "sync");
  await flushed(page);
  await page.unroute("**/images/debian/state.json");
  await openVM(page);
  expect(await bootMode(page)).toBe("state");
  await diskSettled(page);
  expect(await firstLineOf(page, "sha256sum ~/work/cold.bin | cut -c1-64")).toBe(sha256(data));
});
