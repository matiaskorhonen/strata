import { expect, type Page, type Route, test } from "@playwright/test";
import { screenLines } from "./terminal";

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

// Only the decision is checked here: the page logs why it won't use the state
// and sets bootMode before the emulator starts, and every cold boot goes the
// same way from then on. Booting all the way to a prompt takes minutes on CI,
// so one cold boot, "after a cold boot" in network.spec.ts, does that for all
// of them, with the first case's setup.
for (const c of cases) {
  test(`${c.name} falls back to a cold boot`, async ({ page }) => {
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
    await expect.poll(() => page.evaluate(() => (window as any).strata?.bootMode), { timeout: 60_000 }).toBe("cold");
    expect(warnings.join("\n")).toMatch(c.reason);
    expect(stateRequests.length > 0).toBe(c.fetchesState);
    await expect.poll(async () => (await screenLines(page)).join("\n")).toContain("Can't use the saved state");
  });
}
