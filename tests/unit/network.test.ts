import { describe, expect, it, vi } from "vitest";
import { NET_UP_LINE, netUp, networkOptions, parseNetReply } from "../../src/guest";
import { watchForExpiry } from "../../src/network";

const bytes = (s: string) => [...s].map((c) => c.charCodeAt(0));

describe("networkOptions", () => {
  it("uses the fetch backend through the site root's proxy", () => {
    expect(networkOptions("https://strata.example/")).toEqual({
      type: "virtio",
      relay_url: "fetch",
      cors_proxy: "https://strata.example/proxy?url=",
    });
  });
});

describe("parseNetReply", () => {
  it("reads strata-control's answers and nothing else", () => {
    expect(parseNetReply("net ok 192.168.86.100")).toEqual({ ok: true, address: "192.168.86.100" });
    expect(parseNetReply("net ok 192.168.86.100\r")).toEqual({ ok: true, address: "192.168.86.100" });
    expect(parseNetReply("net failed")).toEqual({ ok: false });
    for (const line of ["ok 1700000000", "net ok", "net ok 1.2.3", "net ok 1.2.3.4 extra", "tz ok UTC", "net up"]) {
      expect(parseNetReply(line), line).toBeUndefined();
    }
  });
});

describe("netUp", () => {
  it("sends net up and resolves with the answer, ignoring the clock's lines", async () => {
    const sent: string[] = [];
    const net = netUp({ send: (l) => sent.push(l), setTimeout: () => 0, clearTimeout: () => {} });
    expect(sent).toEqual([NET_UP_LINE]);
    for (const b of bytes("ok 1700000000\ntz ok UTC\nnet ok 192.168.86.100\n")) net.push(b);
    expect(await net.done).toEqual({ ok: true, address: "192.168.86.100" });
  });

  it("resolves to undefined when nothing answers in time", async () => {
    let fire!: () => void;
    const net = netUp({ send: () => {}, setTimeout: (cb) => (fire = cb), clearTimeout: () => {} });
    fire();
    expect(await net.done).toBeUndefined();
  });
});

describe("watchForExpiry", () => {
  it("reports a 401 from the proxy and passes every response through", async () => {
    const onExpired = vi.fn();
    const responses = [
      new Response("ok"),
      new Response("nope", { status: 401 }),
      new Response("expired", { status: 401, headers: { "x-strata-session": "expired" } }),
    ];
    const wrapped = watchForExpiry(async () => responses.shift()!, onExpired);
    expect((await wrapped("/proxy?url=a")).status).toBe(200);
    expect((await wrapped("/proxy?url=b")).status).toBe(401);
    expect(onExpired).not.toHaveBeenCalled();
    expect(await (await wrapped("/proxy?url=c")).text()).toBe("expired");
    expect(onExpired).toHaveBeenCalledWith("expired");
  });
});
