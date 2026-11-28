// Which URLs the proxy will fetch. See "Networking" in the README.

export type TargetCheck = { ok: true; url: URL } | { ok: false; reason: string };

export interface HostPolicy {
  /** The proxy's own hostname, from the request; always refused. */
  ownHostname: string;
  /** If non-empty, only these hostnames are allowed. */
  allowedHosts: ReadonlySet<string>;
}

/** Parses ALLOWED_HOSTS: hostnames separated by commas or whitespace. Unset or empty turns the allowlist off. */
export function parseAllowedHosts(value: string | undefined): Set<string> {
  return new Set(
    (value ?? "")
      .split(/[\s,]+/)
      .map(normalizeHostname)
      .filter(Boolean),
  );
}

/** Lowercase, without trailing dots (`Example.COM.` is `example.com`). */
export function normalizeHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/\.+$/, "");
}

const LOCAL_SUFFIXES = [".localhost", ".local", ".internal"];

/** Why `hostname` (already normalized) can never be a target, or undefined if it can be. */
function refusedHostname(hostname: string, ownHostname: string): string | undefined {
  if (!hostname) return "URLs without a hostname are not proxied";
  if (hostname === normalizeHostname(ownHostname)) return "the proxy's own hostname is not proxied";
  // The URL parser turns every IPv4 spelling (0x7f.1, 2130706433, 127.1)
  // into dotted decimal and brackets IPv6, so these catch them all.
  if (hostname.startsWith("[") || /^[0-9.]+$/.test(hostname)) return "IP addresses are not proxied";
  if (hostname === "localhost" || LOCAL_SUFFIXES.some((s) => hostname.endsWith(s))) return "local names are not proxied";
  // Public names always have a dot; a single label could only mean
  // something on a local network.
  if (!hostname.includes(".")) return "single-label names are not proxied";
  return undefined;
}

/**
 * Parses `target` and checks it's an `http:` or `https:` URL, with no
 * credentials, whose host the proxy may fetch under `policy`. Run on the
 * first URL and on every redirect.
 */
export function checkTarget(target: string | URL | null, policy: HostPolicy): TargetCheck {
  if (target === null || target === "") return { ok: false, reason: "missing url" };
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return { ok: false, reason: "not a URL" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, reason: `${url.protocol} URLs are not proxied` };
  if (url.username || url.password) return { ok: false, reason: "URLs with credentials are not proxied" };
  const hostname = normalizeHostname(url.hostname);
  const refused = refusedHostname(hostname, policy.ownHostname);
  if (refused) return { ok: false, reason: refused };
  if (policy.allowedHosts.size > 0 && !policy.allowedHosts.has(hostname)) {
    return { ok: false, reason: `${hostname} is not on the allowlist` };
  }
  return { ok: true, url };
}
