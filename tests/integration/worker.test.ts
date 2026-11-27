// The Worker under workerd, with `wrangler dev`: /session with
// Turnstile's test keys (which call Cloudflare's real siteverify, so these
// need the internet), and /proxy against a local fixture server.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { type AddressInfo, createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// https://developers.cloudflare.com/turnstile/troubleshooting/testing/
const SITE_KEY_PASS = "1x00000000000000000000AA";
const SECRET_PASS = "1x0000000000000000000000000000000AA";
const SECRET_FAIL = "2x0000000000000000000000000000000AA";
const DUMMY_TOKEN = "XXXX.DUMMY.TOKEN.XXXX";
const SESSION_SECRET = "integration test secret";
const SAME_ORIGIN = { "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty", "sec-fetch-mode": "cors" };

let fixture: Server;
const seen: { url?: string; headers: Record<string, string | string[] | undefined> }[] = [];

beforeAll(async () => {
  fixture = createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    if (req.url === "/redirect-local") {
      res.writeHead(302, { location: "http://localhost:1/" }).end();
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
async function harness(secret = SECRET_PASS, vars: Record<string, string> = {}) {
  const { port: fixturePort } = fixture.address() as AddressInfo;
  const env = {
    TURNSTILE_SITE_KEY: SITE_KEY_PASS,
    TURNSTILE_HOSTNAME: "example.com",
    TEST_UPSTREAM_OVERRIDES: JSON.stringify({ "fixture.test": `http://127.0.0.1:${fixturePort}` }),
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
    ["dev", "--config", join(import.meta.dirname, "wrangler.test.jsonc"), "--env-file", envFile, "--ip", "127.0.0.1", "--port", String(port), "--show-interactive-dev-session=false"],
    { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, WRANGLER_SEND_METRICS: "false" } },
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
    const res = await h.fetch(`/session`, {
      method: "POST",
      headers: { "content-type": "application/json", ...SAME_ORIGIN },
      body: JSON.stringify({ token: DUMMY_TOKEN }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()) as { expiresAt: number }).toMatchObject({ expiresAt: expect.any(Number) });
    expect(res.headers.get("set-cookie")).toMatch(/^strata_session=[^;]+; Max-Age=3600; Path=\/proxy; HttpOnly; Secure; SameSite=Strict$/);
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
    const { signSession } = await import("../../worker/session");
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
