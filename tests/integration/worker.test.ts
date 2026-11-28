// The Worker under workerd, with `wrangler dev`: /session with Turnstile's
// test keys, checked by a fake siteverify on the local fixture server
// (TEST_SITEVERIFY_URL), and /proxy against the same fixture server, which
// also answers DNS over HTTPS (TEST_DOH_URL). Only "against Cloudflare's
// siteverify" and "against Cloudflare's DNS" call the real ones, so they need
// the internet. Most of it runs the handlers through tests/integration/worker.ts,
// without a build; "the Astro build" runs the real Worker from `pnpm build`
// and is skipped without one.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { type AddressInfo, createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fakeDoh } from "../support/doh.ts";
import { fakeSiteverify, readSiteverifyForm } from "../support/siteverify.ts";
import { noAssetWatchers } from "../support/wrangler.ts";

// https://developers.cloudflare.com/turnstile/troubleshooting/testing/
const SITE_KEY_PASS = "1x00000000000000000000AA";
const SECRET_PASS = "1x0000000000000000000000000000000AA";
const SECRET_FAIL = "2x0000000000000000000000000000000AA";
const DUMMY_TOKEN = "XXXX.DUMMY.TOKEN.XXXX";
const SESSION_SECRET = "integration test secret";
const SAME_ORIGIN = { "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty", "sec-fetch-mode": "cors" };

let fixture: Server;
let siteverifyCalls = 0;
const seen: { url?: string; headers: Record<string, string | string[] | undefined> }[] = [];
/** Requests to /stall that ended before the fixture answered them. */
let stallsCancelled = 0;

beforeAll(async () => {
  fixture = createServer(async (req, res) => {
    if (req.url === "/siteverify") {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const form = await readSiteverifyForm(req.headers["content-type"], Buffer.concat(chunks));
      siteverifyCalls++;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(fakeSiteverify(form)));
      return;
    }
    if (req.url?.startsWith("/dns-query?")) {
      res.writeHead(200, { "content-type": "application/dns-json" }).end(JSON.stringify(fakeDoh(req.url)));
      return;
    }
    seen.push({ url: req.url, headers: req.headers });
    // Never answers; counts it if the Worker gives up on it.
    if (req.url === "/stall") {
      res.on("close", () => !res.writableEnded && stallsCancelled++);
      return;
    }
    // Sends the headers and a first line, then one byte a second.
    if (req.url === "/trickle") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("first line\n");
      const timer = setInterval(() => res.write("."), 1000);
      res.on("close", () => clearInterval(timer));
      return;
    }
    if (req.url === "/redirect-rebind") {
      res.writeHead(302, { location: "http://rebind.test/" }).end();
      return;
    }
    if (req.url === "/redirect-local") {
      res.writeHead(302, { location: "http://localhost:1/" }).end();
      return;
    }
    // Statuses Astro might be tempted to handle itself: a 404, and a 3xx
    // without a Location, which the proxy hands back as it is.
    if (req.url === "/missing") {
      res.writeHead(404, { "content-type": "text/plain", "x-upstream": "1" }).end("upstream 404\n");
      return;
    }
    if (req.url === "/not-modified") {
      res.writeHead(304, { etag: '"x"' }).end();
      return;
    }
    if (req.url === "/echo") {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => res.writeHead(200, { "content-type": "text/plain" }).end(`${req.method} ${body}`));
      return;
    }
    res.writeHead(200, { "content-type": "text/plain", "set-cookie": "upstream=1", "strict-transport-security": "max-age=1" });
    res.end("fixture body\n");
  });
  await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
});
afterAll(() => new Promise<void>((resolve) => fixture.close(() => resolve())));

/**
 * Runs the Worker under `wrangler dev` with these vars and secrets. (Not
 * wrangler's createTestHarness: its outbound fetch follows redirects even
 * with redirect: "manual", which would skip the checks on every hop;
 * `wrangler dev`, like production, doesn't.)
 */
const TEST_CONFIG = join(import.meta.dirname, "wrangler.test.jsonc");
/** The Worker and assets that `pnpm build` writes. */
const BUILD_CONFIG = join(import.meta.dirname, "../../dist/server/wrangler.json");

async function harness(secret = SECRET_PASS, vars: Record<string, string> = {}, config = TEST_CONFIG) {
  const { port: fixturePort } = fixture.address() as AddressInfo;
  const env = {
    TURNSTILE_SITE_KEY: SITE_KEY_PASS,
    TURNSTILE_HOSTNAME: "example.com",
    TEST_UPSTREAM_OVERRIDES: JSON.stringify({ "fixture.test": `http://127.0.0.1:${fixturePort}` }),
    TEST_SITEVERIFY_URL: `http://127.0.0.1:${fixturePort}/siteverify`,
    TEST_DOH_URL: `http://127.0.0.1:${fixturePort}/dns-query`,
    TURNSTILE_SECRET_KEY: secret,
    SESSION_SECRET: SESSION_SECRET,
    ...vars,
  };
  const dir = mkdtempSync(join(tmpdir(), "strata-worker-"));
  const envFile = join(dir, "test.env");
  writeFileSync(envFile, Object.entries(env).map(([k, v]) => `${k}='${v}'\n`).join(""));
  const port = await freePort();
  const child = spawn(
    join(import.meta.dirname, "../../node_modules/.bin/wrangler"),
    ["dev", "--config", config, "--env-file", envFile, "--ip", "127.0.0.1", "--port", String(port), "--show-interactive-dev-session=false"],
    { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...noAssetWatchers, WRANGLER_SEND_METRICS: "false" } },
  );
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      await fetch(`${base}/session`);
      break;
    } catch {
      if (Date.now() > deadline || child.exitCode !== null) throw new Error(`wrangler dev didn't start:\n${log}`);
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  return {
    base,
    fetch: (path: string, init?: RequestInit) => fetch(`${base}${path}`, init),
    close: async () => {
      child.kill();
      await new Promise((r) => child.once("exit", r));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createNetServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

type Harness = Awaited<ReturnType<typeof harness>>;

async function newSession(h: Harness): Promise<string> {
  const res = await h.fetch(`/session`, {
    method: "POST",
    headers: { "content-type": "application/json", ...SAME_ORIGIN },
    body: JSON.stringify({ token: DUMMY_TOKEN }),
  });
  expect(res.status).toBe(200);
  const cookie = res.headers.get("set-cookie")!;
  return cookie.split(";")[0];
}

const proxy = (h: Harness, target: string, init: RequestInit & { headers?: Record<string, string> } = {}) =>
  h.fetch(`/proxy?url=${encodeURIComponent(target)}`, { ...init, headers: { ...SAME_ORIGIN, ...init.headers } });

describe("the Worker", { timeout: 60_000 }, () => {
  let h: Harness;
  beforeAll(async () => {
    h = await harness();
  });
  afterAll(() => h.close());

  it("gives the page the Turnstile site key", async () => {
    const res = await h.fetch(`/session`);
    expect(await res.json()).toEqual({ siteKey: SITE_KEY_PASS });
  });

  it("issues a session cookie for a token Turnstile accepts", async () => {
    const calls = siteverifyCalls;
    const res = await h.fetch(`/session`, {
      method: "POST",
      headers: { "content-type": "application/json", ...SAME_ORIGIN },
      body: JSON.stringify({ token: DUMMY_TOKEN }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()) as { expiresAt: number }).toMatchObject({ expiresAt: expect.any(Number) });
    expect(res.headers.get("set-cookie")).toMatch(/^strata_session=[^;]+; Max-Age=3600; Path=\/proxy; HttpOnly; Secure; SameSite=Strict$/);
    // Checked by the fixture's fake siteverify, not Cloudflare's.
    expect(siteverifyCalls).toBe(calls + 1);
  });

  it("refuses a cross-site POST to /session", async () => {
    const res = await h.fetch(`/session`, {
      method: "POST",
      headers: { "content-type": "application/json", "sec-fetch-site": "cross-site", "sec-fetch-dest": "empty" },
      body: JSON.stringify({ token: DUMMY_TOKEN }),
    });
    expect(res.status).toBe(403);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("proxies with a session, keeping our cookie and the upstream's apart", async () => {
    const cookie = await newSession(h);
    seen.length = 0;
    const res = await proxy(h, "http://fixture.test/hello", {
      headers: { cookie, referer: `${h.base}/vm/`, "x-from-guest": "1" },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("fixture body\n");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(res.headers.get("strict-transport-security")).toBeNull();
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe("/hello");
    expect(seen[0].headers.cookie).toBeUndefined();
    expect(seen[0].headers.referer).toBeUndefined();
    expect(seen[0].headers["x-from-guest"]).toBe("1");
  });

  it("refuses /proxy without a session, with a bad one, and cross-site", async () => {
    const none = await proxy(h, "http://fixture.test/");
    expect(none.status).toBe(401);
    expect(none.headers.get("x-strata-session")).toBe("missing");

    const bad = await proxy(h, "http://fixture.test/", { headers: { cookie: "strata_session=garbage" } });
    expect(bad.headers.get("x-strata-session")).toBe("invalid");

    const cookie = await newSession(h);
    for (const headers of <Record<string, string>[]>[
      { "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "same-site" },
      { "sec-fetch-site": "none", "sec-fetch-dest": "document" },
      { "sec-fetch-dest": "iframe" },
    ]) {
      const res = await proxy(h, "http://fixture.test/", { headers: { cookie, ...headers } });
      expect(res.status, JSON.stringify(headers)).toBe(403);
    }
  });

  it("refuses an expired session", async () => {
    // A session signed with the same secret, an hour in the past.
    const { signSession } = await import("../../src/server/session");
    const { value } = await signSession(SESSION_SECRET, Date.now() - 2 * 3600_000);
    const res = await proxy(h, "http://fixture.test/", { headers: { cookie: `strata_session=${value}` } });
    expect(res.status).toBe(401);
    expect(res.headers.get("x-strata-session")).toBe("expired");
  });

  it("refuses local targets, directly and through a redirect", async () => {
    const cookie = await newSession(h);
    for (const target of ["http://localhost:1/", "http://127.0.0.1:1/", `${h.base}/session`, "file:///etc/passwd"]) {
      const r = await proxy(h, target, { headers: { cookie } });
      expect(r.status, `${target}: ${await r.clone().text()}`).toBe(403);
    }
    const res = await proxy(h, "http://fixture.test/redirect-local", { headers: { cookie } });
    expect(res.status, await res.clone().text()).toBe(403);
    expect(await res.text()).toContain("refused redirect");
  });

  it("refuses names that resolve to non-public addresses, directly and through a redirect", async () => {
    const cookie = await newSession(h);
    seen.length = 0;
    for (const [target, address] of [
      ["http://rebind.test/", "127.0.0.1"],
      ["http://rebind6.test/", "::ffff:169.254.169.254"],
    ]) {
      const r = await proxy(h, target, { headers: { cookie } });
      expect(r.status).toBe(403);
      expect(await r.text()).toBe(`strata proxy: refused: ${new URL(target).hostname} resolves to a non-public address (${address})\n`);
    }
    expect(seen).toHaveLength(0);
    const res = await proxy(h, "http://fixture.test/redirect-rebind", { headers: { cookie } });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("refused redirect: rebind.test resolves to a non-public address");

    const missing = await proxy(h, "http://nowhere.test/", { headers: { cookie } });
    expect(missing.status).toBe(502);
    expect(await missing.text()).toContain("nowhere.test does not resolve");
  });

  it("rate limits per session, counting writes for more", async () => {
    const cookie = await newSession(h);
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await proxy(h, "http://fixture.test/", { headers: { cookie } })).status);
    expect(statuses.slice(0, 10)).toEqual(Array(10).fill(200));
    expect(statuses.slice(10)).toEqual([429, 429]);

    // A new session has its own budget; two POSTs (5 each) use it up.
    const other = await newSession(h);
    const post = () => proxy(h, "http://fixture.test/", { method: "POST", body: "x", headers: { cookie: other } });
    expect((await post()).status).toBe(200);
    expect((await post()).status).toBe(200);
    expect((await post()).status).toBe(429);
  });
});

describe("the Worker with other settings", { timeout: 60_000 }, () => {
  it("refuses a token Turnstile rejects", async () => {
    const h = await harness(SECRET_FAIL);
    try {
      const res = await h.fetch(`/session`, {
        method: "POST",
        headers: { "content-type": "application/json", ...SAME_ORIGIN },
        body: JSON.stringify({ token: DUMMY_TOKEN }),
      });
      expect(res.status).toBe(403);
      expect(res.headers.get("set-cookie")).toBeNull();
    } finally {
      await h.close();
    }
  });

  it("refuses a token solved on another hostname", async () => {
    // The test secret says example.com; without the override we expect 127.0.0.1.
    const h = await harness(SECRET_PASS, { TURNSTILE_HOSTNAME: "" });
    try {
      const res = await h.fetch(`/session`, {
        method: "POST",
        headers: { "content-type": "application/json", ...SAME_ORIGIN },
        body: JSON.stringify({ token: DUMMY_TOKEN }),
      });
      expect(res.status).toBe(403);
    } finally {
      await h.close();
    }
  });

  it("with an allowlist, proxies only listed hosts", async () => {
    const { port } = fixture.address() as AddressInfo;
    const h = await harness(SECRET_PASS, {
      ALLOWED_HOSTS: "fixture.test",
      TEST_UPSTREAM_OVERRIDES: JSON.stringify({ "fixture.test": `http://127.0.0.1:${port}`, "other.test": `http://127.0.0.1:${port}` }),
    });
    try {
      const cookie = await newSession(h);
      expect((await proxy(h, "http://fixture.test/", { headers: { cookie } })).status).toBe(200);
      const refused = await proxy(h, "http://other.test/", { headers: { cookie } });
      expect(refused.status).toBe(403);
      expect(await refused.text()).toContain("allowlist");
    } finally {
      await h.close();
    }
  });

  it("answers 504 for a stalled upstream, and cancels the request to it", async () => {
    const h = await harness(SECRET_PASS, { TEST_PROXY_TIMEOUTS: JSON.stringify({ headersMs: 1000 }) });
    try {
      const cookie = await newSession(h);
      const cancelled = stallsCancelled;
      const started = Date.now();
      const res = await proxy(h, "http://fixture.test/stall", { headers: { cookie } });
      expect(res.status).toBe(504);
      expect(await res.text()).toBe("strata proxy: no response from http://fixture.test/stall within 1 s\n");
      expect(Date.now() - started).toBeLessThan(5000);
      await expect.poll(() => stallsCancelled).toBe(cancelled + 1);
    } finally {
      await h.close();
    }
  });

  it("cuts off a body that trickles past the body deadline", async () => {
    const h = await harness(SECRET_PASS, { TEST_PROXY_TIMEOUTS: JSON.stringify({ headersMs: 1000, bodyMs: 2500 }) });
    try {
      const cookie = await newSession(h);
      const res = await proxy(h, "http://fixture.test/trickle", { headers: { cookie } });
      expect(res.status).toBe(200);
      const started = Date.now();
      const text = await res.text().catch((e: Error) => `error: ${e.message}`);
      // Cut short: either an error, or (if the connection closes cleanly) a few dots.
      expect(text.startsWith("first line\n") || text.startsWith("error:"), text).toBe(true);
      expect(Date.now() - started).toBeLessThan(6000);
    } finally {
      await h.close();
    }
  });

  // Not "cancels the upstream request when the guest goes away": under
  // `wrangler dev`, a client that disconnects never fires the Worker's
  // request.signal (wrangler's dev proxy holds the connection), so that's
  // only covered by the unit tests.

  it("answers 503 until networking is configured", async () => {
    const h = await harness(SECRET_PASS, { TURNSTILE_SITE_KEY: "" });
    try {
      expect((await h.fetch(`/session`)).status).toBe(503);
      expect((await proxy(h, "http://fixture.test/")).status).toBe(503);
    } finally {
      await h.close();
    }
  });
});

// The one place the Worker talks to Turnstile itself, so a change on
// Cloudflare's side still fails a test: its test secrets always pass or fail,
// and passing ones report example.com (TURNSTILE_HOSTNAME).
describe("against Cloudflare's siteverify", { timeout: 60_000 }, () => {
  const realSession = async (secret: string) => {
    const h = await harness(secret, { TEST_SITEVERIFY_URL: "" });
    try {
      const calls = siteverifyCalls;
      const res = await h.fetch(`/session`, {
        method: "POST",
        headers: { "content-type": "application/json", ...SAME_ORIGIN },
        body: JSON.stringify({ token: DUMMY_TOKEN }),
      });
      expect(siteverifyCalls).toBe(calls);
      return res;
    } finally {
      await h.close();
    }
  };

  it("accepts a token with the always-pass secret", async () => {
    const res = await realSession(SECRET_PASS);
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toMatch(/^strata_session=/);
  });

  it("refuses a token with the always-fail secret", async () => {
    const res = await realSession(SECRET_FAIL);
    expect(res.status).toBe(403);
    expect(res.headers.get("set-cookie")).toBeNull();
  });
});

// The same for DNS: Cloudflare's real DNS over HTTPS, for a name that's
// public (connecting to the fixture instead) and one that's loopback.
describe("against Cloudflare's DNS", { timeout: 60_000 }, () => {
  it("allows a public name and refuses one that resolves to loopback", async () => {
    const { port } = fixture.address() as AddressInfo;
    const h = await harness(SECRET_PASS, {
      TEST_DOH_URL: "",
      TEST_UPSTREAM_OVERRIDES: JSON.stringify({ "example.com": `http://127.0.0.1:${port}` }),
    });
    try {
      const cookie = await newSession(h);
      const ok = await proxy(h, "http://example.com/hello", { headers: { cookie } });
      expect(ok.status, await ok.clone().text()).toBe(200);
      expect(await ok.text()).toBe("fixture body\n");
      const refused = await proxy(h, "http://127.0.0.1.nip.io/", { headers: { cookie } });
      expect(refused.status).toBe(403);
      expect(await refused.text()).toContain("127.0.0.1.nip.io resolves to a non-public address (127.0.0.1)");
    } finally {
      await h.close();
    }
  });
});

describe.skipIf(!existsSync(BUILD_CONFIG))("the Astro build", { timeout: 60_000 }, () => {
  let h: Harness;
  beforeAll(async () => {
    h = await harness(SECRET_PASS, {}, BUILD_CONFIG);
  });
  afterAll(() => h.close());

  it("serves /session from the endpoint, without a trailing-slash redirect", async () => {
    const res = await h.fetch(`/session`, { redirect: "manual" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ siteKey: SITE_KEY_PASS });
    expect((await h.fetch(`/session`, { method: "PUT", redirect: "manual" })).headers.get("allow")).toBe("GET, POST");
  });

  it("issues a session cookie as it is", async () => {
    const res = await h.fetch(`/session`, {
      method: "POST",
      headers: { "content-type": "application/json", ...SAME_ORIGIN },
      body: JSON.stringify({ token: DUMMY_TOKEN }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("set-cookie")).toMatch(/^strata_session=[^;]+; Max-Age=3600; Path=\/proxy; HttpOnly; Secure; SameSite=Strict$/);
  });

  it("passes upstream responses through untouched", async () => {
    const cookie = await newSession(h);
    const ok = await proxy(h, "http://fixture.test/hello", { headers: { cookie }, redirect: "manual" });
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("fixture body\n");
    expect(ok.headers.get("set-cookie")).toBeNull();
    expect(ok.headers.get("strict-transport-security")).toBeNull();

    // Not Astro's 404 page.
    const missing = await proxy(h, "http://fixture.test/missing", { headers: { cookie } });
    expect(missing.status).toBe(404);
    expect(missing.headers.get("x-upstream")).toBe("1");
    expect(missing.headers.get("content-type")).toBe("text/plain");
    expect(await missing.text()).toBe("upstream 404\n");

    const notModified = await proxy(h, "http://fixture.test/not-modified", { headers: { cookie } });
    expect(notModified.status).toBe(304);
    expect(notModified.headers.get("etag")).toBe('"x"');

    const head = await proxy(h, "http://fixture.test/hello", { method: "HEAD", headers: { cookie } });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });

  it("forwards form-like bodies without an Origin (no Astro CSRF check)", async () => {
    const cookie = await newSession(h);
    for (const [method, type] of [
      ["POST", "text/plain"],
      ["POST", "application/x-www-form-urlencoded"],
      ["PUT", "multipart/form-data; boundary=x"],
      ["PATCH", "text/plain"],
      ["DELETE", "text/plain"],
    ]) {
      const res = await proxy(h, "http://fixture.test/echo", { method, body: "a=1", headers: { cookie, "content-type": type } });
      expect(res.status, `${method} ${type}`).toBe(200);
      expect(await res.text()).toBe(`${method} a=1`);
    }
  });

  it("still refuses cross-site requests itself", async () => {
    const cookie = await newSession(h);
    const res = await proxy(h, "http://fixture.test/", { headers: { cookie, "sec-fetch-site": "cross-site" } });
    expect(res.status).toBe(403);
  });

  it("serves the pages as assets and answers 404 for anything else", async () => {
    const home = await h.fetch(`/`);
    expect(home.status).toBe(200);
    expect(await home.text()).toContain("boot the vm");
    expect((await h.fetch(`/vm/`)).status).toBe(200);
    const missing = await h.fetch(`/no-such-page`);
    expect(missing.status).toBe(404);
    expect(await missing.text()).toContain("no such file or directory");
  });
});
