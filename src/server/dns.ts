// Resolves a target's hostname before the proxy fetches it, and refuses it if
// any address is private, loopback, link-local or otherwise not on the public
// Internet. See "DNS checks" in docs/networking.md.
import * as v from "valibot";

/** Cloudflare's DNS over HTTPS, JSON API. */
export const DOH_URL = "https://cloudflare-dns.com/dns-query";

export type Lookup = { ok: true; addresses: string[] } | { ok: false; status: 403 | 502; reason: string };

/** Looks up `hostname`'s A and AAAA records. */
export type Resolver = (hostname: string, signal: AbortSignal) => Promise<string[]>;

const RECORD_TYPES = { A: 1, AAAA: 28 } as const;
const CNAME = 5;

/** CNAMEs followed from the name asked for before giving up. Real chains are one to three long. */
export const MAX_CNAME_CHAIN = 8;
/** Records in one answer before giving up. */
export const MAX_ANSWER_RECORDS = 64;
/** The largest DNS over HTTPS answer read. */
export const MAX_DOH_RESPONSE_BYTES = 64 * 1024;

/** A record addressesFromAnswer can use. Others in an answer are skipped, not fatal. */
const DohRecord = v.object({ name: v.string(), type: v.number(), data: v.string() });

/**
 * A DNS over HTTPS JSON answer. `Answer`'s records are checked one at a time
 * by addressesFromAnswer, so one it can't read doesn't spoil the rest.
 */
const DohAnswer = v.object({
  Status: v.number(),
  TC: v.optional(v.boolean()),
  Answer: v.optional(v.array(v.unknown())),
});
export type DohAnswer = v.InferOutput<typeof DohAnswer>;

const dnsName = (name: string) => name.toLowerCase().replace(/\.+$/, "");

/** Reads `res`'s body as text, failing if it's over `limit` bytes. */
async function readCapped(res: Response, limit: number): Promise<string> {
  if (Number(res.headers.get("content-length") ?? 0) > limit) throw new Error("DNS answer too large");
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new Error("DNS answer too large");
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) all.set(c, (at += c.byteLength) - c.byteLength);
  return new TextDecoder().decode(all);
}

/**
 * The addresses of record type `type` that `qname` leads to in `answer`,
 * following CNAMEs from `qname` itself (records for names off the chain are
 * ignored). Throws on a CNAME loop, a chain over MAX_CNAME_CHAIN, a name
 * with more than one CNAME, or too many records.
 */
export function addressesFromAnswer(qname: string, type: number, answer: Pick<DohAnswer, "Answer">): string[] {
  const records = answer.Answer ?? [];
  if (records.length > MAX_ANSWER_RECORDS) throw new Error(`DNS answer has more than ${MAX_ANSWER_RECORDS} records`);
  const cnames = new Map<string, string>();
  const addresses = new Map<string, string[]>();
  for (const r of records) {
    if (!v.is(DohRecord, r)) continue;
    const name = dnsName(r.name);
    if (r.type === CNAME) {
      const target = dnsName(r.data);
      if (cnames.has(name) && cnames.get(name) !== target) throw new Error(`${name} has more than one CNAME`);
      cnames.set(name, target);
    } else if (r.type === type) {
      addresses.set(name, [...(addresses.get(name) ?? []), r.data]);
    }
  }
  const found: string[] = [];
  const visited = new Set<string>();
  let name = dnsName(qname);
  for (;;) {
    visited.add(name);
    found.push(...(addresses.get(name) ?? []));
    const next = cnames.get(name);
    if (next === undefined) return found;
    if (visited.has(next)) throw new Error(`CNAME loop at ${next}`);
    if (visited.size > MAX_CNAME_CHAIN) throw new Error(`more than ${MAX_CNAME_CHAIN} CNAMEs`);
    name = next;
  }
}

/**
 * A Resolver that asks a DNS over HTTPS server's JSON API (`dohUrl`) for A and
 * AAAA records. The server does the recursion and hands back the whole chain;
 * this checks it (addressesFromAnswer) rather than trusting it. Throws if the
 * server can't be reached, reports anything but success or NXDOMAIN (a
 * resolver that finds a loop or too long a chain answers SERVFAIL), or sends
 * an answer that is truncated, too large or malformed.
 */
export function dohResolver(dohUrl: string, fetch: (url: string, init: RequestInit) => Promise<Response>): Resolver {
  return async (hostname, signal) => {
    const lists = await Promise.all(
      Object.entries(RECORD_TYPES).map(async ([name, type]) => {
        const url = new URL(dohUrl);
        url.searchParams.set("name", hostname);
        url.searchParams.set("type", name);
        const res = await fetch(url.href, { headers: { accept: "application/dns-json" }, signal });
        if (!res.ok) {
          await res.body?.cancel();
          throw new Error(`DNS server answered ${res.status}`);
        }
        let data: unknown;
        try {
          data = JSON.parse(await readCapped(res, MAX_DOH_RESPONSE_BYTES));
        } catch (e) {
          if (signal.aborted) throw e;
          throw e instanceof SyntaxError ? new Error("malformed DNS answer") : e;
        }
        const parsed = v.safeParse(DohAnswer, data);
        if (!parsed.success) throw new Error("malformed DNS answer");
        const answer = parsed.output;
        // 3 is NXDOMAIN: no such name, so no addresses.
        if (answer.Status === 3) return [];
        if (answer.Status !== 0) throw new Error(`DNS lookup failed with status ${answer.Status}`);
        if (answer.TC) throw new Error("DNS answer was truncated");
        return addressesFromAnswer(hostname, type, answer);
      }),
    );
    return lists.flat();
  };
}

/**
 * Resolves `hostname` with `resolve` and checks every address it has. Refuses
 * it (403) if any is not public, and fails (502) if it has none or the lookup
 * fails.
 */
export async function checkResolved(hostname: string, resolve: Resolver, signal: AbortSignal): Promise<Lookup> {
  let addresses: string[];
  try {
    addresses = await resolve(hostname, signal);
  } catch (e) {
    if (signal.aborted) throw e;
    return { ok: false, status: 502, reason: `could not resolve ${hostname}: ${e instanceof Error ? e.message : e}` };
  }
  if (addresses.length === 0) return { ok: false, status: 502, reason: `${hostname} does not resolve` };
  const bad = addresses.find((a) => !isPublicAddress(a));
  if (bad !== undefined) return { ok: false, status: 403, reason: `${hostname} resolves to a non-public address (${bad})` };
  return { ok: true, addresses };
}

type Range = [bytes: number[], prefix: number];

/** IPv4 ranges that aren't on the public Internet: IANA's special-purpose registry, plus multicast and 240/4. */
const NON_PUBLIC_V4: Range[] = [
  [[0, 0, 0, 0], 8], // "this network"
  [[10, 0, 0, 0], 8], // RFC 1918
  [[100, 64, 0, 0], 10], // CGNAT
  [[127, 0, 0, 0], 8], // loopback
  [[169, 254, 0, 0], 16], // link-local, including 169.254.169.254
  [[172, 16, 0, 0], 12], // RFC 1918
  [[192, 0, 0, 0], 24], // IETF protocol assignments
  [[192, 0, 2, 0], 24], // documentation
  [[192, 88, 99, 0], 24], // 6to4 relay anycast
  [[192, 168, 0, 0], 16], // RFC 1918
  [[198, 18, 0, 0], 15], // benchmarking
  [[198, 51, 100, 0], 24], // documentation
  [[203, 0, 113, 0], 24], // documentation
  [[224, 0, 0, 0], 4], // multicast
  [[240, 0, 0, 0], 4], // reserved, and 255.255.255.255
];

/** IPv6 ranges inside 2000::/3 (global unicast) that aren't public anyway. */
const NON_PUBLIC_V6_GLOBAL: Range[] = [
  [[0x20, 0x01, 0, 0], 23], // IETF protocol assignments, including Teredo
  [[0x20, 0x01, 0x0d, 0xb8], 32], // documentation
  [[0x3f, 0xff], 20], // documentation
];

function inRange(bytes: number[], [base, prefix]: Range): boolean {
  for (let bit = 0; bit < prefix; bit += 8) {
    const mask = prefix - bit >= 8 ? 0xff : (0xff << (8 - (prefix - bit))) & 0xff;
    if ((bytes[bit / 8] & mask) !== ((base[bit / 8] ?? 0) & mask)) return false;
  }
  return true;
}

function parseIPv4(text: string): number[] | undefined {
  const parts = text.split(".");
  if (parts.length !== 4 || !parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255)) return undefined;
  return parts.map(Number);
}

function parseIPv6(text: string): number[] | undefined {
  let s = text.toLowerCase();
  // A dotted IPv4 tail, as in ::ffff:127.0.0.1, stands for the last two groups.
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (dotted) {
    const v4 = parseIPv4(dotted[2]);
    if (!v4) return undefined;
    s = `${dotted[1]}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return undefined;
  const groups = (part: string) => (part === "" ? [] : part.split(":"));
  const left = groups(halves[0]);
  const right = halves.length === 2 ? groups(halves[1]) : [];
  if (![...left, ...right].every((g) => /^[0-9a-f]{1,4}$/.test(g))) return undefined;
  const given = left.length + right.length;
  if (halves.length === 1 ? given !== 8 : given > 7) return undefined;
  const words = [...left, ...Array(8 - given).fill("0"), ...right].map((g) => parseInt(g, 16));
  return words.flatMap((w) => [w >> 8, w & 0xff]);
}

/**
 * Whether `address` (an IPv4 or IPv6 address as text, as DNS answers give
 * them) is on the public Internet. Anything that doesn't parse is not.
 */
export function isPublicAddress(address: string): boolean {
  const v4 = parseIPv4(address);
  if (v4) return !NON_PUBLIC_V4.some((r) => inRange(v4, r));
  const v6 = parseIPv6(address);
  if (!v6) return false;
  // NAT64 (64:ff9b::/96) and 6to4 (2002::/16) carry an IPv4 address, which decides.
  if (inRange(v6, [[0, 0x64, 0xff, 0x9b, 0, 0, 0, 0, 0, 0, 0, 0], 96])) return isPublicAddress(v6.slice(12).join("."));
  if (inRange(v6, [[0x20, 0x02], 16])) return isPublicAddress(v6.slice(2, 6).join("."));
  // Everything else outside 2000::/3 is loopback, unspecified, IPv4-mapped,
  // ULA (fc00::/7), link-local (fe80::/10), multicast or reserved.
  if (!inRange(v6, [[0x20], 3])) return false;
  return !NON_PUBLIC_V6_GLOBAL.some((r) => inRange(v6, r));
}
