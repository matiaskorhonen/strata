import { expect, type Page, type Route, test } from "@playwright/test";
import {
  bootMode,
  expectGuestClock,
  expectGuestZone,
  expectUname,
  expectWelcome,
  kernelMessages,
  screenLines,
  waitForPromptLine,
} from "./terminal";

interface Case {
  name: string;
  /** Tampers with the served files to simulate the failure. */
  setup: (page: Page) => Promise<unknown>;
  /** The reason the page should log for cold booting. */
  reason: string | RegExp;
  /** Whether the page should get as far as downloading the state file. */
  fetchesState: boolean;
}

const cases: Case[] = [
  {
    // As if the image had been rebuilt without rebuilding the state.
    name: "a state saved from a different image",
    setup: (page) =>
      page.route("**/images/debian/state.json", async (route) => {
        const res = await route.fetch();
        const manifest = await res.json();
        await route.fulfill({ response: res, json: { ...manifest, fsJsonSha256: "0".repeat(64) } });
      }),
    reason: "fsJsonSha256 mismatch",
    fetchesState: false,
  },
  {
    name: "a missing state file",
    setup: (page) =>
      page.route("**/images/debian/state.bin.zst", (route: Route) => route.fulfill({ status: 404 })),
    reason: "could not fetch the state file",
    fetchesState: true,
  },
  {
    name: "a corrupted state file",
    setup: (page) =>
      page.route("**/images/debian/state.bin.zst", async (route) => {
        const res = await route.fetch();
        const body = Buffer.from(await res.body());
        body[body.length >> 1] ^= 0xff;
        await route.fulfill({ response: res, body });
      }),
    reason: "state file SHA-256 does not match the manifest",
    fetchesState: true,
  },
];

// Not UTC, so the checks below show the zone is also set after a cold boot.
test.use({ timezoneId: "Asia/Kolkata" });

for (const c of cases) {
  test(`${c.name} falls back to a cold boot`, async ({ page }) => {
    // A cold boot in Chromium takes about two minutes on a typical CI runner,
    // but runners vary: the same image has taken from 56 to 93 s to boot under
    // Node in build-state.mjs, and over four minutes in the browser on the
    // slowest. Leave room for that.
    test.setTimeout(9 * 60_000);
    await c.setup(page);
    const stateRequests: string[] = [];
    page.on("request", (req) => {
      if (req.url().endsWith("/state.bin.zst")) stateRequests.push(req.url());
    });
    const warnings: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "warning") warnings.push(msg.text());
    });

    await page.goto("/vm/");
    await waitForPromptLine(page, 7 * 60_000);

    expect(await bootMode(page)).toBe("cold");
    expect(warnings.join("\n")).toMatch(c.reason);
    expect(stateRequests.length > 0).toBe(c.fetchesState);
    expect(kernelMessages(await screenLines(page))).not.toEqual([]);

    await expectWelcome(page);

    await page.locator("#terminal").click();
    await expectUname(page);
    await expectGuestClock(page);
    await expectGuestZone(page);
  });
}
