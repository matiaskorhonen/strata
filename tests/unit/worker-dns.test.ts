import { describe, expect, it } from "vitest";
import { addressesFromAnswer, checkResolved, dohResolver, isPublicAddress, MAX_ANSWER_RECORDS, MAX_CNAME_CHAIN, MAX_DOH_RESPONSE_BYTES } from "../../src/server/dns";

describe("isPublicAddress", () => {
  it("refuses loopback, private, link-local, CGNAT and other special IPv4 ranges", () => {
    for (const a of [
      "0.0.0.0",
      "0.1.2.3",
      "10.0.0.1",
      "100.64.0.1",
      "100.127.255.255",
      "127.0.0.1",
      "127.255.255.254",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.255",
      "192.0.0.8",
      "192.0.2.1",
      "192.168.1.1",
      "198.18.0.1",
      "198.51.100.7",
      "203.0.113.9",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
    ]) {
      expect(isPublicAddress(a), a).toBe(false);
    }
  });

  it("allows public IPv4, including just outside the private ranges", () => {
    for (const a of ["1.1.1.1", "93.184.215.14", "9.255.255.255", "11.0.0.0", "100.63.255.255", "100.128.0.0", "172.15.255.255", "172.32.0.0", "172.130.153.16", "192.169.0.1", "223.255.255.255"]) {
      expect(isPublicAddress(a), a).toBe(true);
    }
  });

  it("refuses loopback, ULA, link-local, mapped and other special IPv6", () => {
    for (const a of [
      "::",
      "::1",
      "0:0:0:0:0:0:0:1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:8.8.8.8",
      "::127.0.0.1",
      "fc00::1",
      "fd12:3456:789a::1",
      "fe80::1",
      "febf:ffff::1",
      "fec0::1",
      "ff02::1",
      "100::1",
      "64:ff9b::10.0.0.1",
      "64:ff9b::7f00:1",
      "2002:7f00:1::1",
      "2001:db8::1",
      "2001::1",
      "3fff::1",
    ]) {
      expect(isPublicAddress(a), a).toBe(false);
    }
  });

  it("allows public IPv6, including NAT64 and 6to4 of public IPv4", () => {
    for (const a of ["2606:4700:4700::1111", "2a00:1450:4001:80b::200e", "2001:4860:4860::8888", "64:ff9b::8.8.8.8", "2002:808:808::1", "2606:2800:21F:CB07:6820:80DA:AF6B:8B2C"]) {
      expect(isPublicAddress(a), a).toBe(true);
    }
  });

  it("refuses anything that isn't an address", () => {
    for (const a of ["", "example.com", "1.2.3", "1.2.3.256", "1.2.3.4.5", "::1::", "1:2:3:4:5:6:7:8:9", "12345::", "fe80::1%eth0"]) {
      expect(isPublicAddress(a), a).toBe(false);
    }
  });
});

describe("dohResolver", () => {
  const signal = new AbortController().signal;
  /** A DNS over HTTPS server that answers from `table` (type name to JSON). */
  const doh = (table: Record<string, unknown>, status = 200) => {
    const urls: string[] = [];
    const fetch = async (url: string, init: RequestInit) => {
      urls.push(url);
      expect(new Headers(init.headers).get("accept")).toBe("application/dns-json");
      const type = new URL(url).searchParams.get("type")!;
      return new Response(JSON.stringify(table[type]), { status });
    };
    return { urls, fetch };
  };

  it("asks for A and AAAA and keeps only the addresses, through CNAMEs", async () => {
    const server = doh({
      A: {
        Status: 0,
        Answer: [
          { name: "www.example.com", type: 5, data: "example.com." },
          { name: "example.com", type: 1, data: "93.184.215.14" },
        ],
      },
      AAAA: {
        Status: 0,
        Answer: [
          { name: "www.example.com", type: 5, data: "example.com." },
          { name: "example.com", type: 28, data: "2606:2800:21f:cb07:6820:80da:af6b:8b2c" },
        ],
      },
    });
    const resolve = dohResolver("https://dns.test/dns-query", server.fetch);
    expect(await resolve("www.example.com", signal)).toEqual(["93.184.215.14", "2606:2800:21f:cb07:6820:80da:af6b:8b2c"]);
    expect(server.urls.sort()).toEqual([
      "https://dns.test/dns-query?name=www.example.com&type=A",
      "https://dns.test/dns-query?name=www.example.com&type=AAAA",
    ]);
  });

  it("treats NXDOMAIN and no answer as no addresses, and other failures as errors", async () => {
    const empty = dohResolver("https://dns.test/", doh({ A: { Status: 3 }, AAAA: { Status: 0 } }).fetch);
    expect(await empty("nowhere.example", signal)).toEqual([]);
    const servfail = dohResolver("https://dns.test/", doh({ A: { Status: 2 }, AAAA: { Status: 0 } }).fetch);
    await expect(servfail("example.com", signal)).rejects.toThrow("status 2");
    const down = dohResolver("https://dns.test/", doh({}, 503).fetch);
    await expect(down("example.com", signal)).rejects.toThrow("503");
    const truncated = dohResolver("https://dns.test/", doh({ A: { Status: 0, TC: true }, AAAA: { Status: 0 } }).fetch);
    await expect(truncated("example.com", signal)).rejects.toThrow("truncated");
  });

  it("refuses an oversized or malformed answer without reading it all", async () => {
    let pulled = 0;
    const endless = async () =>
      new Response(
        new ReadableStream({
          pull(c) {
            pulled++;
            c.enqueue(new Uint8Array(16 * 1024).fill(32));
          },
        }),
      );
    await expect(dohResolver("https://dns.test/", endless)("example.com", signal)).rejects.toThrow("too large");
    expect(pulled).toBeLessThan((2 * 2 * MAX_DOH_RESPONSE_BYTES) / (16 * 1024) + 4);
    const garbage = dohResolver("https://dns.test/", async () => new Response("<html>"));
    await expect(garbage("example.com", signal)).rejects.toThrow("malformed DNS answer");
  });

  it("refuses an answer without a status or with an Answer that isn't a list, but skips records it can't read", async () => {
    for (const bad of [null, [], {}, { Status: "0" }, { Status: 0, Answer: {} }, { Status: 0, TC: "yes" }]) {
      const resolve = dohResolver("https://dns.test/", doh({ A: bad, AAAA: { Status: 0 } }).fetch);
      await expect(resolve("example.com", signal), JSON.stringify(bad)).rejects.toThrow("malformed DNS answer");
    }
    const odd = { Status: 0, Answer: [null, { name: "example.com", type: "1", data: "1.1.1.1" }, { name: "example.com", type: 1, data: "1.0.0.1" }] };
    const resolve = dohResolver("https://dns.test/", doh({ A: odd, AAAA: { Status: 0 } }).fetch);
    expect(await resolve("example.com", signal)).toEqual(["1.0.0.1"]);
  });
});

describe("addressesFromAnswer", () => {
  const cname = (name: string, data: string) => ({ name, type: 5, data });
  const a = (name: string, data: string) => ({ name, type: 1, data });
  /** host0 -> host1 -> ... -> host<n>, which has an A record. */
  const chain = (n: number) => ({
    Status: 0,
    Answer: [...Array.from({ length: n }, (_, i) => cname(`host${i}.example`, `host${i + 1}.example.`)), a(`host${n}.example`, "1.1.1.1")],
  });

  it(`follows up to ${MAX_CNAME_CHAIN} CNAMEs, whatever order the records come in`, () => {
    expect(addressesFromAnswer("host0.example", 1, chain(MAX_CNAME_CHAIN))).toEqual(["1.1.1.1"]);
    const shuffled = chain(3);
    shuffled.Answer.reverse();
    expect(addressesFromAnswer("HOST0.example.", 1, shuffled)).toEqual(["1.1.1.1"]);
    expect(() => addressesFromAnswer("host0.example", 1, chain(MAX_CNAME_CHAIN + 1))).toThrow(`more than ${MAX_CNAME_CHAIN} CNAMEs`);
  });

  it("fails on a CNAME loop, including one to itself", () => {
    expect(() => addressesFromAnswer("a.example", 1, { Answer: [cname("a.example", "b.example."), cname("b.example", "a.example.")] })).toThrow(
      "CNAME loop",
    );
    expect(() => addressesFromAnswer("a.example", 1, { Answer: [cname("a.example", "a.example")] })).toThrow("CNAME loop");
  });

  it("fails on a name with two CNAMEs, and on too many records", () => {
    expect(() => addressesFromAnswer("a.example", 1, { Answer: [cname("a.example", "b.example"), cname("a.example", "c.example")] })).toThrow(
      "more than one CNAME",
    );
    const many = { Answer: Array.from({ length: MAX_ANSWER_RECORDS + 1 }, (_, i) => a("a.example", `1.1.1.${i % 250}`)) };
    expect(() => addressesFromAnswer("a.example", 1, many)).toThrow(`more than ${MAX_ANSWER_RECORDS} records`);
  });

  it("ignores records for names off the chain, and an unanswered chain has no addresses", () => {
    const answer = { Answer: [cname("a.example", "b.example"), a("b.example", "1.1.1.1"), a("unrelated.example", "127.0.0.1")] };
    expect(addressesFromAnswer("a.example", 1, answer)).toEqual(["1.1.1.1"]);
    expect(addressesFromAnswer("a.example", 1, { Answer: [cname("a.example", "b.example")] })).toEqual([]);
  });
});

describe("checkResolved", () => {
  const signal = new AbortController().signal;

  it("refuses a name if any of its addresses isn't public", async () => {
    expect(await checkResolved("ok.example", async () => ["1.1.1.1", "2606:4700:4700::1111"], signal)).toEqual({
      ok: true,
      addresses: ["1.1.1.1", "2606:4700:4700::1111"],
    });
    expect(await checkResolved("rebind.example", async () => ["1.1.1.1", "::ffff:127.0.0.1"], signal)).toEqual({
      ok: false,
      status: 403,
      reason: "rebind.example resolves to a non-public address (::ffff:127.0.0.1)",
    });
  });
});
