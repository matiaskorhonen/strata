// A stand-in for Cloudflare's DNS over HTTPS JSON API (TEST_DOH_URL), for the
// fixture servers: the test hosts resolve to a public address, the rebinding
// ones to loopback, and anything else is NXDOMAIN.

const TABLE: Record<string, { A?: string[]; AAAA?: string[] }> = {
  "fixture.test": { A: ["93.184.215.14"] },
  "other.test": { A: ["93.184.215.14"] },
  "rebind.test": { A: ["127.0.0.1"] },
  "rebind6.test": { A: ["93.184.215.14"], AAAA: ["::ffff:169.254.169.254"] },
};

/** The JSON answer for a `/dns-query?name=&type=` request URL. */
export function fakeDoh(requestUrl: string): unknown {
  const url = new URL(requestUrl, "http://localhost");
  const name = (url.searchParams.get("name") ?? "").replace(/\.$/, "");
  const type = url.searchParams.get("type") === "AAAA" ? "AAAA" : "A";
  const entry = TABLE[name];
  if (!entry) return { Status: 3, Question: [{ name, type: type === "A" ? 1 : 28 }] };
  return {
    Status: 0,
    Question: [{ name, type: type === "A" ? 1 : 28 }],
    Answer: (entry[type] ?? []).map((data) => ({ name, type: type === "A" ? 1 : 28, TTL: 60, data })),
  };
}
