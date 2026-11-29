import { type BrowserContext, expect, type Page } from "@playwright/test";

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

/** Stands the stub in for the widget's script; nothing else reaches Cloudflare. */
export async function stubTurnstile(context: BrowserContext) {
  await context.route("https://challenges.cloudflare.com/**", (route) => route.abort("blockedbyclient"));
  await context.route("https://challenges.cloudflare.com/turnstile/v0/api.js*", (route) =>
    route.fulfill({ contentType: "text/javascript", body: TURNSTILE_STUB }),
  );
}

/** Waits for the page's network session and for the guest to have an address. */
export async function expectNetworkUp(page: Page) {
  const network = () => page.evaluate(() => (window as any).strata.network);
  // The page gives the guest 45 s once the disk is mounted, and then says it failed.
  await expect
    .poll(async () => {
      const { address, failed } = await network();
      return !!(address || failed);
    }, { timeout: 180_000 })
    .toBe(true);
  await expect
    .poll(network)
    .toMatchObject({ session: "ok", address: expect.stringMatching(/^\d+\.\d+\.\d+\.\d+$/) });
}

/** An HTTP/1.0 GET from bash, with nothing but /dev/tcp. */
export const bashGet = (host: string, path: string) =>
  `exec 3<>/dev/tcp/${host}/80; printf 'GET ${path} HTTP/1.0\\r\\nHost: ${host}\\r\\n\\r\\n' >&3; cat <&3`;
