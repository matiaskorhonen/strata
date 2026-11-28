// Guest networking through the Worker's proxy, under `wrangler dev` with
// Turnstile's always-pass keys (see the "network" project in
// playwright.config.ts). fixture.test and other.test both reach
// tests/e2e/network/fixture-server.mjs, which answers
// "strata fixture: <method> <path>". Every test but the one tagged
// @real-turnstile stubs Turnstile's widget and blocks Cloudflare, and the
// fixture server stands in for siteverify, so they don't depend on Turnstile.
import { expect, type Page, test } from "@playwright/test";
import { loadVersions, rubyCommand, shellQuote } from "../../scripts/rubies.mjs";
import {
  bootMode,
  expectGuestClock,
  expectGuestZone,
  expectUname,
  expectWelcome,
  firstLineOf,
  kernelMessages,
  screenLines,
  waitForPromptLine,
} from "./terminal";

const ALLOWLIST_ON = "http://localhost:8788/";
/** The Worker that checks tokens with Cloudflare's real siteverify (real-turnstile.env). */
const REAL_TURNSTILE = "http://localhost:8789/";

test.skip(!!process.env.BASE_URL, "needs the local Worker and fixture server");

/**
 * Turnstile's api.js, stubbed: render() and reset() hand the page a token
 * at once, as an invisible managed challenge would, and the fixture's fake
 * siteverify accepts it. src/network.ts uses render() and reset().
 */
const TURNSTILE_STUB = `(() => {
  const widgets = new Map();
  let next = 0;
  const solve = (id) => setTimeout(() => widgets.get(id)?.callback?.("strata-e2e-token"), 0);
  window.turnstile = {
    strataStub: true,
    render(container, options) {
      const id = "strata-stub-" + next++;
      widgets.set(id, options);
      solve(id);
      return id;
    },
    reset: solve,
    remove: (id) => widgets.delete(id),
    getResponse: () => "strata-e2e-token",
  };
})();`;

test.beforeEach(async ({ page }, testInfo) => {
  if (testInfo.tags.includes("@real-turnstile")) return;
  // Nothing reaches Cloudflare; the stub stands in for the widget's script.
  await page.route("https://challenges.cloudflare.com/**", (route) => route.abort("blockedbyclient"));
  await page.route("https://challenges.cloudflare.com/turnstile/v0/api.js*", (route) =>
    route.fulfill({ contentType: "text/javascript", body: TURNSTILE_STUB }),
  );
});

/** Loads the VM page and waits for the prompt and for the guest to have an address. */
async function bootWithNetwork(page: Page, base?: string) {
  await page.goto(new URL("vm/", base ?? test.info().project.use.baseURL!).href);
  await waitForPromptLine(page, 60_000);
  await expectNetworkUp(page);
}

/** Waits for the page's network session and for the guest to have an address. */
async function expectNetworkUp(page: Page) {
  await expect
    .poll(() => page.evaluate(() => (window as any).strata.network), { timeout: 90_000 })
    .toMatchObject({ session: "ok", address: expect.stringMatching(/^\d+\.\d+\.\d+\.\d+$/) });
}

async function screenText(page: Page) {
  return (await screenLines(page)).join("\n");
}

/** Types `command` at the prompt and waits for `expected` to appear in what it prints. */
async function runExpecting(page: Page, command: string, expected: string | RegExp) {
  await page.keyboard.type(command);
  await page.keyboard.press("Enter");
  await expect.poll(() => screenText(page), { timeout: 60_000 }).toMatch(expected);
  await waitForPromptLine(page);
}

/** An HTTP/1.0 GET from bash, with nothing but /dev/tcp. */
const bashGet = (host: string, path: string) =>
  `exec 3<>/dev/tcp/${host}/80; printf 'GET ${path} HTTP/1.0\\r\\nHost: ${host}\\r\\n\\r\\n' >&3; cat <&3`;

test("with Turnstile's real widget and siteverify, the guest gets an address", { tag: "@real-turnstile" }, async ({ page }) => {
  const turnstileScripts: string[] = [];
  page.on("request", (req) => {
    if (req.url().startsWith("https://challenges.cloudflare.com/turnstile/")) turnstileScripts.push(req.url());
  });
  await bootWithNetwork(page, REAL_TURNSTILE);
  expect(turnstileScripts.length).toBeGreaterThan(0);
  expect(await page.evaluate(() => (window as any).turnstile?.strataStub)).toBeUndefined();
  await runExpecting(page, bashGet("fixture.test", "/real-turnstile"), "strata fixture: GET /real-turnstile");
});

test("after a restore, the guest gets an address and fetches the fixture", async ({ page }) => {
  await bootWithNetwork(page);
  expect(await page.evaluate(() => (window as any).turnstile?.strataStub)).toBe(true);
  expect(await bootMode(page)).toBe("state");
  expect(await screenText(page)).toContain("The network does plain HTTP only");
  await runExpecting(page, bashGet("fixture.test", "/restored"), "strata fixture: GET /restored");
  // The upstream's cookie stayed out of the guest's view of our origin, and
  // the Worker's own headers are there.
  const text = await screenText(page);
  expect(text).not.toMatch(/^set-cookie:/im);
  expect(text).toMatch(/^content-security-policy: sandbox/im);
});

test("with the allowlist off, any public host is reachable", async ({ page }) => {
  await bootWithNetwork(page);
  await runExpecting(page, bashGet("other.test", "/open"), "strata fixture: GET /open");
});

test("with the allowlist on, an unlisted host fails cleanly and a listed one works", async ({ page }) => {
  await bootWithNetwork(page, ALLOWLIST_ON);
  await runExpecting(page, bashGet("other.test", "/unlisted"), "strata proxy: refused: other.test is not on the allowlist");
  expect(await screenText(page)).toMatch(/^HTTP\/1\.1 403/m);
  await runExpecting(page, bashGet("fixture.test", "/listed"), "strata fixture: GET /listed");
});

test("the guest can't reach local names or the proxy itself", async ({ page }) => {
  await bootWithNetwork(page);
  await runExpecting(page, bashGet("printer.local", "/"), "strata proxy: refused: local names are not proxied");
  // A public-looking name that resolves to loopback (tests/support/doh.ts).
  await runExpecting(page, bashGet("rebind.test", "/"), "strata proxy: refused: rebind.test resolves to a non-public address (127.0.0.1)");
  // The page is on localhost, so that's the proxy's own hostname here.
  await runExpecting(page, bashGet("localhost", "/"), "strata proxy: refused: the proxy's own hostname is not proxied");
});

// The only test that cold boots all the way to a prompt (fallback.spec.ts
// checks just the decision), so it also checks the guest as a whole: the
// welcome, the shell, and the clock and a non-UTC zone, which a cold-booted
// guest gets from the page the same way a restored one does.
test.describe("after a cold boot", () => {
  test.use({ timezoneId: "Asia/Kolkata" });

  test("the guest is a working shell with the browser's clock and zone, and networking works", async ({ page }) => {
    // A cold boot in Chromium takes about two minutes on a typical CI runner,
    // but runners vary: the same image has taken from 56 to 93 s to boot under
    // Node in build-state.mjs, and over four minutes in the browser on the
    // slowest. Leave room for that.
    test.setTimeout(9 * 60_000);
    // As if the image had been rebuilt without rebuilding the state (the
    // first case in fallback.spec.ts).
    await page.route("**/images/debian/state.json", async (route) => {
      const res = await route.fetch();
      const manifest = await res.json();
      await route.fulfill({ response: res, json: { ...manifest, fsJsonSha256: "0".repeat(64) } });
    });
    await page.goto("/vm/");
    await waitForPromptLine(page, 7 * 60_000);
    expect(await bootMode(page)).toBe("cold");
    expect(kernelMessages(await screenLines(page))).not.toEqual([]);
    await expectWelcome(page);

    await page.locator("#terminal").click();
    await expectUname(page);
    // strata-quiet-console has kept the kernel's messages, from drivers udev
    // is still loading, off the shell's console.
    expect(await firstLineOf(page, "cut -f1 /proc/sys/kernel/printk")).toBe("1");
    // So the console doesn't get false soft-lockup reports after the tab has
    // been in the background (images/debian/sysctl/).
    expect(await firstLineOf(page, "cat /proc/sys/kernel/soft_watchdog")).toBe("0");
    await expectGuestClock(page);
    await expectGuestZone(page);

    await expectNetworkUp(page);
    await runExpecting(page, bashGet("fixture.test", "/cold"), "strata fixture: GET /cold");
  });
});

for (const ruby of loadVersions()) {
  test(`${rubyCommand(ruby.version)} fetches the fixture`, async ({ page }) => {
    test.skip(!ruby.checks.http, `${rubyCommand(ruby.version)} has no usable HTTP support`);
    await bootWithNetwork(page);
    const path = `/${rubyCommand(ruby.version)}`;
    await runExpecting(
      page,
      `${rubyCommand(ruby.version)} -e ${shellQuote(ruby.checks.http!)} fixture.test ${path}`,
      `strata fixture: GET ${path}`,
    );
  });
}
