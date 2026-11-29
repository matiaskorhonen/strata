// Guest networking through the Worker's proxy, under `wrangler dev` with
// Turnstile's always-pass keys (see the "network" project in
// playwright.config.ts). fixture.test and other.test both reach
// tests/e2e/network/fixture-server.mjs, which answers
// "strata fixture: <method> <path>". Every test but the one tagged
// @real-turnstile stubs Turnstile's widget and blocks Cloudflare, and the
// fixture server stands in for siteverify, so they don't depend on Turnstile.
//
// The proxy's own rules, the allowlist included, are tested without a guest in
// tests/unit/worker-*.test.ts and tests/integration/worker.test.ts.
import { expect, type Page, test } from "@playwright/test";
import { loadVersions, rubyCommand, shellQuote } from "../../scripts/rubies.ts";
import { bashGet, expectNetworkUp, stubTurnstile } from "./network";
import { bootMode, openVM, run, screenLines } from "./terminal";

/** The Worker that checks tokens with Cloudflare's real siteverify (real-turnstile.env). */
const REAL_TURNSTILE = "http://localhost:8789/";

test.skip(!!process.env.BASE_URL, "needs the local Worker and fixture server");

// Only the session: the guest's side is the same with the stub.
test("Turnstile's real widget and siteverify give the page a session", { tag: "@real-turnstile" }, async ({ page }) => {
  const turnstileScripts: string[] = [];
  page.on("request", (req) => {
    if (req.url().startsWith("https://challenges.cloudflare.com/turnstile/")) turnstileScripts.push(req.url());
  });
  await page.goto(new URL("vm/", REAL_TURNSTILE).href);
  await expect
    .poll(() => page.evaluate(() => (window as any).strata?.network.session), { timeout: 90_000 })
    .toBe("ok");
  expect(turnstileScripts.length).toBeGreaterThan(0);
  expect(await page.evaluate(() => (window as any).turnstile?.strataStub)).toBeUndefined();
});

// Bringing the network up takes the guest half a minute on CI, so do it once,
// like ruby.spec.ts.
test.describe("after a restore", () => {
  let page: Page;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(5 * 60_000);
    page = await browser.newPage();
    await stubTurnstile(page.context());
    await openVM(page);
    await expectNetworkUp(page);
  });

  test.afterAll(async () => {
    await page?.close();
  });

  test("the guest fetches the fixture", async () => {
    expect(await page.evaluate(() => (window as any).turnstile?.strataStub)).toBe(true);
    expect(await bootMode(page)).toBe("state");
    expect((await screenLines(page)).join("\n")).toContain("The network does plain HTTP only");
    const response = await run(page, bashGet("fixture.test", "/restored"));
    expect(response).toContain("strata fixture: GET /restored");
    // The upstream's cookie stayed out of the guest's view of our origin, and
    // the Worker's own headers are there.
    expect(response).not.toMatch(/^set-cookie:/im);
    expect(response).toMatch(/^content-security-policy: sandbox/im);
  });

  test("any other public host is reachable, but not local names or the proxy itself", async () => {
    const get = (host: string, path = "/") => run(page, bashGet(host, path));
    expect(await get("other.test", "/open")).toContain("strata fixture: GET /open");
    const refused = await get("printer.local");
    expect(refused).toMatch(/^HTTP\/1\.1 403/m);
    expect(refused).toContain("strata proxy: refused: local names are not proxied");
    // A public-looking name that resolves to loopback (tests/support/doh.ts).
    expect(await get("rebind.test")).toContain("strata proxy: refused: rebind.test resolves to a non-public address (127.0.0.1)");
    // The page is on localhost, so that's the proxy's own hostname here.
    expect(await get("localhost")).toContain("strata proxy: refused: the proxy's own hostname is not proxied");
  });

  for (const { version, checks } of loadVersions()) {
    // 0.95 has no usable HTTP support.
    if (!checks.http) continue;
    const ruby = rubyCommand(version);
    test(`${ruby} fetches the fixture`, async () => {
      const out = await run(page, `${ruby} -e ${shellQuote(checks.http!)} fixture.test /${ruby}`);
      expect(out).toContain(`strata fixture: GET /${ruby}`);
    });
  }
});
