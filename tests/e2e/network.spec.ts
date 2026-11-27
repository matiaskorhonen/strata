// Guest networking through the Worker's proxy, under `wrangler dev` with
// Turnstile's always-pass keys (see the "network" project in
// playwright.config.ts). fixture.test and other.test both reach
// tests/e2e/network/fixture-server.mjs, which answers
// "strata fixture: <method> <path>".
import { expect, type Page, test } from "@playwright/test";
import { loadVersions, rubyCommand, shellQuote } from "../../scripts/rubies.mjs";
import { bootMode, screenLines, waitForPromptLine } from "./terminal";

const ALLOWLIST_ON = "http://localhost:8788/";

test.skip(!!process.env.BASE_URL, "needs the local Worker and fixture server");

/** Loads the VM page and waits for the prompt and for the guest to have an address. */
async function bootWithNetwork(page: Page, base?: string) {
  await page.goto(new URL("vm/", base ?? test.info().project.use.baseURL!).href);
  await waitForPromptLine(page, 4 * 60_000);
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

test("after a restore, the guest gets an address and fetches the fixture", async ({ page }) => {
  await bootWithNetwork(page);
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
  // The page is on localhost, so that's the proxy's own hostname here.
  await runExpecting(page, bashGet("localhost", "/"), "strata proxy: refused: the proxy's own hostname is not proxied");
});

test("networking also works after a cold boot", async ({ page }) => {
  await page.route("**/images/debian/state.json", (route) => route.fulfill({ status: 404 }));
  await bootWithNetwork(page);
  expect(await bootMode(page)).toBe("cold");
  await runExpecting(page, bashGet("fixture.test", "/cold"), "strata fixture: GET /cold");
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
