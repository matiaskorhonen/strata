import { describe, expect, it } from "vitest";
import { parseAllowedHosts } from "../../src/server/hosts";
import { MAX_REDIRECTS, proxyFetch } from "../../src/server/proxy";

type Call = { url: string; method: string; body?: string; headers: Headers };

/** A fake upstream: `routes` maps a URL to the response it gives. */
function upstream(routes: Record<string, () => Response>) {
  const calls: Call[] = [];
  const fetch = async (url: string, init: RequestInit) => {
    calls.push({
      url,
      method: init.method ?? "GET",
      body: init.body ? new TextDecoder().decode(init.body as ArrayBuffer) : undefined,
      headers: new Headers(init.headers),
    });
    expect(init.redirect).toBe("manual");
    const route = routes[url];
    return route ? route() : new Response("not found", { status: 404 });
  };
  return { calls, fetch };
}

const redirect = (status: number, location: string) => () => new Response(null, { status, headers: { location } });
const ok = (body: string) => () => new Response(body, { headers: { "content-type": "text/plain", "set-cookie": "x=1" } });
const policy = (allowed = "") => ({ ownHostname: "strata.test.dev", allowedHosts: parseAllowedHosts(allowed) });
const body = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;

describe("proxyFetch", () => {
  it("fetches an allowed URL and strips the response headers", async () => {
    const u = upstream({ "http://example.com/": ok("hello") });
    const res = await proxyFetch("http://example.com/", "GET", new Headers({ cookie: "strata_session=x" }), undefined, {
      policy: policy(),
      fetch: u.fetch,
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("hello");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(u.calls[0].headers.get("cookie")).toBeNull();
  });

  it("refuses a disallowed first URL without fetching it", async () => {
    const u = upstream({});
    const res = await proxyFetch("http://127.0.0.1/", "GET", new Headers(), undefined, { policy: policy(), fetch: u.fetch });
    expect(res.status).toBe(403);
    expect(u.calls).toHaveLength(0);
  });

  it("follows an allowed redirect, including http to https", async () => {
    const u = upstream({
      "http://example.com/": redirect(301, "https://example.com/"),
      "https://example.com/": redirect(302, "/final"),
      "https://example.com/final": ok("done"),
    });
    const res = await proxyFetch("http://example.com/", "GET", new Headers(), undefined, { policy: policy(), fetch: u.fetch });
    expect(await res.text()).toBe("done");
    expect(u.calls.map((c) => c.url)).toEqual(["http://example.com/", "https://example.com/", "https://example.com/final"]);
  });

  it("refuses a redirect to a refused host, with the allowlist off and on", async () => {
    for (const [allowed, location] of [
      ["", "http://169.254.169.254/latest/meta-data/"],
      ["", "http://localhost:8080/"],
      ["", "http://strata.test.dev/proxy?url=x"],
      ["example.com", "http://example.org/"],
    ]) {
      const u = upstream({ "http://example.com/": redirect(302, location), [location]: ok("secret") });
      const res = await proxyFetch("http://example.com/", "GET", new Headers(), undefined, { policy: policy(allowed), fetch: u.fetch });
      expect(res.status, location).toBe(403);
      expect(await res.text()).toContain("refused redirect");
      expect(u.calls, location).toHaveLength(1);
    }
  });

  it(`gives up after ${MAX_REDIRECTS} redirects`, async () => {
    const routes: Record<string, () => Response> = {};
    for (let i = 0; i < 10; i++) routes[`http://example.com/${i}`] = redirect(302, `/${i + 1}`);
    const u = upstream(routes);
    const res = await proxyFetch("http://example.com/0", "GET", new Headers(), undefined, { policy: policy(), fetch: u.fetch });
    expect(res.status).toBe(502);
    expect(u.calls).toHaveLength(MAX_REDIRECTS + 1);

    // Exactly five is fine.
    routes["http://example.com/5"] = ok("five");
    const res5 = await proxyFetch("http://example.com/0", "GET", new Headers(), undefined, { policy: policy(), fetch: upstream(routes).fetch });
    expect(await res5.text()).toBe("five");
  });

  it("turns a POST into a GET on 303, without the body", async () => {
    const u = upstream({ "http://example.com/form": redirect(303, "/thanks"), "http://example.com/thanks": ok("thanks") });
    const res = await proxyFetch("http://example.com/form", "POST", new Headers({ "content-type": "text/plain" }), body("a=1"), {
      policy: policy(),
      fetch: u.fetch,
    });
    expect(await res.text()).toBe("thanks");
    expect(u.calls.map((c) => [c.method, c.body, c.headers.get("content-type")])).toEqual([
      ["POST", "a=1", "text/plain"],
      ["GET", undefined, null],
    ]);
  });

  it("keeps the method and body on 307", async () => {
    const u = upstream({ "http://example.com/a": redirect(307, "/b"), "http://example.com/b": ok("b") });
    await proxyFetch("http://example.com/a", "PUT", new Headers(), body("x"), { policy: policy(), fetch: u.fetch });
    expect(u.calls.map((c) => [c.method, c.body])).toEqual([
      ["PUT", "x"],
      ["PUT", "x"],
    ]);
  });

  it("answers 502 when the upstream can't be reached", async () => {
    const res = await proxyFetch("http://example.com/", "GET", new Headers(), undefined, {
      policy: policy(),
      fetch: async () => {
        throw new Error("connection refused");
      },
    });
    expect(res.status).toBe(502);
  });

  it("connects to an override origin, but checks the guest's URL", async () => {
    const u = upstream({ "http://127.0.0.1:9999/path?q=1": ok("fixture") });
    const overrides = { "fixture.test": "http://127.0.0.1:9999" };
    const res = await proxyFetch("http://fixture.test/path?q=1", "GET", new Headers(), undefined, {
      policy: policy(),
      fetch: u.fetch,
      upstreamOverrides: overrides,
    });
    expect(await res.text()).toBe("fixture");
    const refused = await proxyFetch("http://fixture.test/", "GET", new Headers(), undefined, {
      policy: policy("other.test"),
      fetch: u.fetch,
      upstreamOverrides: overrides,
    });
    expect(refused.status).toBe(403);
  });
});
