// handleSession with a stubbed fetch() standing in for siteverify, for the
// paths the integration tests can't reach against Cloudflare: siteverify
// down or garbled, bad tokens and bodies, and the hostname check.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Env, handleSession } from "../../src/server/handlers";
import { verifySession } from "../../src/server/session";

const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const ENV: Env = { TURNSTILE_SITE_KEY: "site-key", TURNSTILE_SECRET_KEY: "secret-key", SESSION_SECRET: "session secret" };
const SAME_ORIGIN = { "sec-fetch-site": "same-origin", "sec-fetch-dest": "empty" };

let siteverify: ReturnType<typeof vi.fn<(url: string, init: RequestInit) => Promise<Response>>>;

beforeEach(() => {
  siteverify = vi.fn(async () => Response.json({ success: true, hostname: "strata.test" }));
  vi.stubGlobal("fetch", siteverify);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function post(body: BodyInit | null, headers: Record<string, string> = {}) {
  return new Request("https://strata.test/session", {
    method: "POST",
    headers: { "content-type": "application/json", ...SAME_ORIGIN, ...headers },
    body,
  });
}
const token = (value: unknown) => post(JSON.stringify({ token: value }));

/** The form fields handleSession sent to siteverify. */
const sentForm = (call = 0) => siteverify.mock.calls[call][1].body as FormData;

describe("handleSession", () => {
  it("answers 503 until the site key and both secrets are set", async () => {
    for (const missing of ["TURNSTILE_SITE_KEY", "TURNSTILE_SECRET_KEY", "SESSION_SECRET"] as const) {
      const env = { ...ENV, [missing]: "" };
      expect((await handleSession(new Request("https://strata.test/session"), env)).status, missing).toBe(503);
      expect((await handleSession(token("t"), env)).status, missing).toBe(503);
    }
    expect(siteverify).not.toHaveBeenCalled();
  });

  it("gives GET the site key, uncached", async () => {
    const res = await handleSession(new Request("https://strata.test/session"), ENV);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ siteKey: "site-key" });
  });

  it("answers other methods with 405 and Allow", async () => {
    for (const method of ["PUT", "DELETE", "PATCH", "HEAD"]) {
      const res = await handleSession(new Request("https://strata.test/session", { method }), ENV);
      expect(res.status, method).toBe(405);
      expect(res.headers.get("allow")).toBe("GET, POST");
    }
  });

  it("refuses POSTs that aren't the page's own fetch()", async () => {
    for (const headers of <Record<string, string>[]>[
      { "sec-fetch-site": "cross-site" },
      { "sec-fetch-site": "same-site" },
      { "sec-fetch-dest": "document" },
      { "sec-fetch-site": "", "sec-fetch-dest": "" },
    ]) {
      const res = await handleSession(post(JSON.stringify({ token: "t" }), headers), ENV);
      expect(res.status, JSON.stringify(headers)).toBe(403);
    }
    expect(siteverify).not.toHaveBeenCalled();
  });

  it("refuses a missing, empty, non-string or oversized token, and a body that isn't JSON", async () => {
    for (const req of [
      post(JSON.stringify({})),
      token(""),
      token(42),
      token(null),
      token(["t"]),
      token("x".repeat(2049)),
      post("not json"),
      post(null),
    ]) {
      const res = await handleSession(req, ENV);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "missing token" });
    }
    expect(siteverify).not.toHaveBeenCalled();
  });

  it("accepts a token of exactly 2048 characters", async () => {
    expect((await handleSession(token("x".repeat(2048)), ENV)).status).toBe(200);
  });

  it("sends siteverify the secret, the token and the visitor's IP", async () => {
    await handleSession(post(JSON.stringify({ token: "tok" }), { "cf-connecting-ip": "203.0.113.7" }), ENV);
    expect(siteverify).toHaveBeenCalledOnce();
    expect(siteverify.mock.calls[0][0]).toBe(SITEVERIFY);
    expect(siteverify.mock.calls[0][1].method).toBe("POST");
    expect(Object.fromEntries(sentForm())).toEqual({ secret: "secret-key", response: "tok", remoteip: "203.0.113.7" });

    await handleSession(token("tok"), ENV);
    expect(sentForm(1).has("remoteip")).toBe(false);
  });

  it("uses TEST_SITEVERIFY_URL when it's set", async () => {
    await handleSession(token("tok"), { ...ENV, TEST_SITEVERIFY_URL: "http://127.0.0.1:1/siteverify" });
    expect(siteverify.mock.calls[0][0]).toBe("http://127.0.0.1:1/siteverify");
  });

  it("answers 502 when siteverify can't be reached or answers garbage", async () => {
    siteverify.mockRejectedValueOnce(new TypeError("fetch failed"));
    siteverify.mockResolvedValueOnce(new Response("<html>bad gateway</html>", { status: 502 }));
    for (let i = 0; i < 2; i++) {
      const res = await handleSession(token("tok"), ENV);
      expect(res.status).toBe(502);
      expect(await res.json()).toEqual({ error: "could not reach Turnstile" });
      expect(res.headers.get("set-cookie")).toBeNull();
    }
  });

  it("refuses a token siteverify rejects, or one that wasn't exactly success: true", async () => {
    for (const outcome of [
      { success: false, "error-codes": ["invalid-input-response"] },
      { success: "true", hostname: "strata.test" },
      { hostname: "strata.test" },
      {},
    ]) {
      siteverify.mockResolvedValueOnce(Response.json(outcome));
      const res = await handleSession(token("tok"), ENV);
      expect(res.status, JSON.stringify(outcome)).toBe(403);
      expect(res.headers.get("set-cookie")).toBeNull();
    }
  });

  it("requires the challenge to have been solved on the request's hostname, or TURNSTILE_HOSTNAME", async () => {
    siteverify.mockImplementation(async () => Response.json({ success: true, hostname: "example.com" }));
    expect((await handleSession(token("tok"), ENV)).status).toBe(403);
    expect((await handleSession(token("tok"), { ...ENV, TURNSTILE_HOSTNAME: "example.com" })).status).toBe(200);
    expect((await handleSession(token("tok"), { ...ENV, TURNSTILE_HOSTNAME: "other.example" })).status).toBe(403);
  });

  it("issues a signed session cookie that lasts an hour", async () => {
    const before = Date.now();
    const res = await handleSession(token("tok"), ENV);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const { expiresAt } = (await res.json()) as { expiresAt: number };
    expect(expiresAt).toBeGreaterThanOrEqual(Math.floor(before / 1000) * 1000 + 3600_000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 3600_000);

    const cookie = res.headers.get("set-cookie")!;
    expect(cookie).toMatch(/^strata_session=[^;]+; Max-Age=3600; Path=\/proxy; HttpOnly; Secure; SameSite=Strict$/);
    const value = cookie.slice("strata_session=".length, cookie.indexOf(";"));
    expect(await verifySession("session secret", value, Date.now())).toMatchObject({ ok: true });
    expect(await verifySession("another secret", value, Date.now())).toEqual({ ok: false, reason: "invalid" });
  });
});
