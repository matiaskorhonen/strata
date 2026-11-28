import { afterEach, describe, expect, it, vi } from "vitest";
import { parseAllowedHosts } from "../../src/server/hosts";
import { BODY_TIMEOUT_MS, HEADERS_TIMEOUT_MS, MAX_REDIRECTS, proxyFetch } from "../../src/server/proxy";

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
/** Every name resolves to a public address. */
const publicDns = async () => ["93.184.215.14", "2606:2800:21f:cb07:6820:80da:af6b:8b2c"];
/** Resolves names from `table`; anything else has no addresses. */
const dns = (table: Record<string, string[]>) => async (hostname: string) => table[hostname] ?? [];
const body = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;

describe("proxyFetch", () => {
  it("fetches an allowed URL and strips the response headers", async () => {
    const u = upstream({ "http://example.com/": ok("hello") });
    const res = await proxyFetch("http://example.com/", "GET", new Headers({ cookie: "strata_session=x" }), undefined, {
      resolve: publicDns,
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
    const res = await proxyFetch("http://127.0.0.1/", "GET", new Headers(), undefined, { resolve: publicDns, policy: policy(), fetch: u.fetch });
    expect(res.status).toBe(403);
    expect(u.calls).toHaveLength(0);
  });

  it("follows an allowed redirect, including http to https", async () => {
    const u = upstream({
      "http://example.com/": redirect(301, "https://example.com/"),
      "https://example.com/": redirect(302, "/final"),
      "https://example.com/final": ok("done"),
    });
    const res = await proxyFetch("http://example.com/", "GET", new Headers(), undefined, { resolve: publicDns, policy: policy(), fetch: u.fetch });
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
      const res = await proxyFetch("http://example.com/", "GET", new Headers(), undefined, { resolve: publicDns, policy: policy(allowed), fetch: u.fetch });
      expect(res.status, location).toBe(403);
      expect(await res.text()).toContain("refused redirect");
      expect(u.calls, location).toHaveLength(1);
    }
  });

  it(`gives up after ${MAX_REDIRECTS} redirects`, async () => {
    const routes: Record<string, () => Response> = {};
    for (let i = 0; i < 10; i++) routes[`http://example.com/${i}`] = redirect(302, `/${i + 1}`);
    const u = upstream(routes);
    const res = await proxyFetch("http://example.com/0", "GET", new Headers(), undefined, { resolve: publicDns, policy: policy(), fetch: u.fetch });
    expect(res.status).toBe(502);
    expect(u.calls).toHaveLength(MAX_REDIRECTS + 1);

    // Exactly five is fine.
    routes["http://example.com/5"] = ok("five");
    const res5 = await proxyFetch("http://example.com/0", "GET", new Headers(), undefined, { resolve: publicDns, policy: policy(), fetch: upstream(routes).fetch });
    expect(await res5.text()).toBe("five");
  });

  it("turns a POST into a GET on 303, without the body", async () => {
    const u = upstream({ "http://example.com/form": redirect(303, "/thanks"), "http://example.com/thanks": ok("thanks") });
    const res = await proxyFetch("http://example.com/form", "POST", new Headers({ "content-type": "text/plain" }), body("a=1"), {
      resolve: publicDns,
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
    await proxyFetch("http://example.com/a", "PUT", new Headers(), body("x"), { resolve: publicDns, policy: policy(), fetch: u.fetch });
    expect(u.calls.map((c) => [c.method, c.body])).toEqual([
      ["PUT", "x"],
      ["PUT", "x"],
    ]);
  });

  it("answers 502 when the upstream can't be reached", async () => {
    const res = await proxyFetch("http://example.com/", "GET", new Headers(), undefined, {
      resolve: publicDns,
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
      resolve: publicDns,
      policy: policy(),
      fetch: u.fetch,
      upstreamOverrides: overrides,
    });
    expect(await res.text()).toBe("fixture");
    const refused = await proxyFetch("http://fixture.test/", "GET", new Headers(), undefined, {
      resolve: publicDns,
      policy: policy("other.test"),
      fetch: u.fetch,
      upstreamOverrides: overrides,
    });
    expect(refused.status).toBe(403);
  });

  it("refuses a name that resolves to a non-public address, first or after a redirect, without fetching it", async () => {
    const resolve = dns({ "example.com": ["93.184.215.14"], "127.0.0.1.nip.io": ["127.0.0.1"], "mixed.example": ["93.184.215.14", "fd00::1"] });
    for (const target of ["http://127.0.0.1.nip.io/", "http://mixed.example/"]) {
      const u = upstream({ [target]: ok("secret") });
      const res = await proxyFetch(target, "GET", new Headers(), undefined, { resolve, policy: policy(), fetch: u.fetch });
      expect(res.status, target).toBe(403);
      expect(await res.text()).toMatch(/^strata proxy: refused: .* resolves to a non-public address \(/);
      expect(u.calls).toHaveLength(0);
    }

    const u = upstream({ "http://example.com/": redirect(302, "http://127.0.0.1.nip.io/"), "http://127.0.0.1.nip.io/": ok("secret") });
    const res = await proxyFetch("http://example.com/", "GET", new Headers(), undefined, { resolve, policy: policy(), fetch: u.fetch });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("refused redirect: 127.0.0.1.nip.io resolves to a non-public address (127.0.0.1)");
    expect(u.calls).toHaveLength(1);
  });

  it("checks DNS even for allowlisted hosts and test overrides", async () => {
    const u = upstream({ "http://127.0.0.1:9999/": ok("fixture") });
    const res = await proxyFetch("http://fixture.test/", "GET", new Headers(), undefined, {
      resolve: dns({ "fixture.test": ["10.0.0.1"] }),
      policy: policy("fixture.test"),
      fetch: u.fetch,
      upstreamOverrides: { "fixture.test": "http://127.0.0.1:9999" },
    });
    expect(res.status).toBe(403);
    expect(u.calls).toHaveLength(0);
  });

  it("answers 502 when a name doesn't resolve or the lookup fails", async () => {
    const u = upstream({});
    const none = await proxyFetch("http://nowhere.example/", "GET", new Headers(), undefined, { resolve: dns({}), policy: policy(), fetch: u.fetch });
    expect(none.status).toBe(502);
    expect(await none.text()).toContain("nowhere.example does not resolve");
    const failing = await proxyFetch("http://example.com/", "GET", new Headers(), undefined, {
      resolve: async () => {
        throw new Error("DNS server answered 500");
      },
      policy: policy(),
      fetch: u.fetch,
    });
    expect(failing.status).toBe(502);
    expect(await failing.text()).toContain("could not resolve example.com: DNS server answered 500");
    expect(u.calls).toHaveLength(0);
  });
});

/** An upstream that never answers, until its signal fires. */
const stalled = (seen: AbortSignal[] = []) => (_url: string, init: RequestInit) =>
  new Promise<Response>((_, reject) => {
    seen.push(init.signal!);
    init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
  });

describe("proxyFetch's deadlines", () => {
  afterEach(() => vi.useRealTimers());

  it("are a few times longer than a slow page needs", () => {
    expect(HEADERS_TIMEOUT_MS).toBe(30_000);
    expect(BODY_TIMEOUT_MS).toBe(120_000);
  });

  it(`answers 504 when there are no response headers in time, counting every hop`, async () => {
    vi.useFakeTimers();
    const seen: AbortSignal[] = [];
    const res = proxyFetch("http://example.com/", "GET", new Headers(), undefined, { resolve: publicDns, policy: policy(), fetch: stalled(seen) });
    await vi.advanceTimersByTimeAsync(HEADERS_TIMEOUT_MS - 1);
    expect(seen[0].aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await res).status).toBe(504);
    expect(await (await res).text()).toBe(`strata proxy: no response from http://example.com/ within 30 s\n`);

    // Redirects share the one deadline.
    let calls = 0;
    const slowRedirects = async (url: string) => {
      calls++;
      await new Promise((r) => setTimeout(r, 400));
      return redirect(302, `${url}x`)();
    };
    const res2 = proxyFetch("http://example.com/", "GET", new Headers(), undefined, {
      resolve: publicDns,
      policy: policy(),
      fetch: async (url, init) => (calls < 2 ? slowRedirects(url) : stalled()(url, init)),
      timeouts: { headersMs: 1000 },
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect((await res2).status).toBe(504);
    expect(calls).toBe(2);
  });

  it("includes the DNS lookup in the headers deadline", async () => {
    vi.useFakeTimers();
    const res = proxyFetch("http://example.com/", "GET", new Headers(), undefined, {
      resolve: (_host, signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
      policy: policy(),
      fetch: upstream({}).fetch,
      timeouts: { headersMs: 500 },
    });
    await vi.advanceTimersByTimeAsync(500);
    expect((await res).status).toBe(504);
  });

  it("cuts a trickling body off at the body deadline, after sending the status", async () => {
    const onBodyTimeout = vi.fn();
    let cancelled = false;
    const trickle = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("first chunk\n"));
      },
      cancel() {
        cancelled = true;
      },
    });
    const res = await proxyFetch("http://example.com/", "GET", new Headers(), undefined, {
      resolve: publicDns,
      policy: policy(),
      fetch: async () => new Response(trickle),
      timeouts: { headersMs: 50, bodyMs: 200 },
      onBodyTimeout,
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("first chunk\n");
    // Past the headers deadline: that one no longer counts.
    await new Promise((r) => setTimeout(r, 100));
    await expect(reader.read()).rejects.toThrow();
    expect(cancelled).toBe(true);
    await vi.waitFor(() => expect(onBodyTimeout).toHaveBeenCalledOnce());
  });

  it("leaves a body that finishes in time alone", async () => {
    const onBodyTimeout = vi.fn();
    const res = await proxyFetch("http://example.com/", "GET", new Headers(), undefined, {
      resolve: publicDns,
      policy: policy(),
      fetch: upstream({ "http://example.com/": ok("quick") }).fetch,
      timeouts: { bodyMs: 1000 },
      onBodyTimeout,
    });
    expect(await res.text()).toBe("quick");
    expect(onBodyTimeout).not.toHaveBeenCalled();
  });

  it("cancels the upstream request, and its body, when the guest goes away", async () => {
    const guest = new AbortController();
    const seen: AbortSignal[] = [];
    const pending = proxyFetch("http://example.com/", "GET", new Headers(), undefined, {
      resolve: publicDns,
      policy: policy(),
      fetch: stalled(seen),
      signal: guest.signal,
    });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    guest.abort();
    expect(seen[0].aborted).toBe(true);
    expect((await pending).status).toBe(502);

    let cancelled = false;
    const guest2 = new AbortController();
    const res = await proxyFetch("http://example.com/", "GET", new Headers(), undefined, {
      resolve: publicDns,
      policy: policy(),
      fetch: async () => new Response(new ReadableStream({ cancel: () => void (cancelled = true) })),
      signal: guest2.signal,
    });
    expect(res.status).toBe(200);
    guest2.abort();
    await vi.waitFor(() => expect(cancelled).toBe(true));
  });
});

