// Headers the proxy drops on the way to an upstream and on the way back.

/** Hop-by-hop headers, and ones fetch() sets itself. */
const HOP_BY_HOP = new Set([
  "connection",
  "content-length",
  "host",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/**
 * Request headers that identify the visitor or our origin: our session
 * cookie, where the page is, and the visitor's IP as Cloudflare saw it.
 */
const REQUEST_DROP = new Set([
  "cookie",
  "referer",
  "origin",
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
  "true-client-ip",
  "cf-connecting-ip",
  "cf-connecting-ipv6",
  "cf-ipcountry",
  "cf-ray",
  "cf-visitor",
  "cf-worker",
  "cdn-loop",
]);

/** Response headers that would act on our origin if passed through. */
const RESPONSE_DROP = new Set([
  "set-cookie",
  "set-cookie2",
  "strict-transport-security",
  "content-security-policy",
  "content-security-policy-report-only",
  "alt-svc",
  "clear-site-data",
  "access-control-allow-origin",
  "access-control-allow-credentials",
  "permissions-policy",
  "report-to",
  "reporting-endpoints",
  "nel",
  "refresh",
  "link",
]);

/** The headers to send upstream: the guest's, without anything about the visitor or our origin. */
export function upstreamRequestHeaders(headers: Headers): Headers {
  const out = new Headers();
  for (const [name, value] of headers) {
    const key = name.toLowerCase();
    if (HOP_BY_HOP.has(key) || REQUEST_DROP.has(key) || key.startsWith("sec-") || key.startsWith("cf-")) continue;
    out.append(name, value);
  }
  return out;
}

/**
 * The headers to give the guest: the upstream's, without anything that would
 * set state on our origin, plus a sandbox so the response can't run as a page
 * of ours if something does manage to load it as one.
 */
export function downstreamResponseHeaders(headers: Headers): Headers {
  const out = new Headers();
  for (const [name, value] of headers) {
    const key = name.toLowerCase();
    if (HOP_BY_HOP.has(key) || RESPONSE_DROP.has(key)) continue;
    out.append(name, value);
  }
  out.set("content-security-policy", "sandbox; default-src 'none'");
  out.set("x-content-type-options", "nosniff");
  out.set("cross-origin-resource-policy", "same-origin");
  out.set("cache-control", "no-store");
  return out;
}
