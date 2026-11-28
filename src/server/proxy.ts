import { downstreamResponseHeaders, upstreamRequestHeaders } from "./headers";
import { checkTarget, type HostPolicy } from "./hosts";

/** Redirects followed per request, each checked like the first URL. */
export const MAX_REDIRECTS = 5;
/** The largest request body the proxy forwards. */
export const MAX_BODY_BYTES = 1024 * 1024;

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

export interface ProxyOptions {
  policy: HostPolicy;
  fetch: Fetcher;
  /**
   * Maps a hostname to the origin to actually connect to, for tests only:
   * host checks still apply to the URL as the guest wrote it.
   */
  upstreamOverrides?: Record<string, string>;
}

/** A plain-text error, which v86 hands to the guest as the HTTP response. */
export function textResponse(status: number, message: string, headers: Record<string, string> = {}): Response {
  return new Response(`${message}\n`, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

function connectUrl(url: URL, overrides: Record<string, string> | undefined): string {
  const origin = overrides?.[url.hostname];
  if (!origin) return url.href;
  return new URL(url.pathname + url.search, origin).href;
}

/**
 * Fetches `target` for the guest with `method`, `headers` and `body`,
 * following up to MAX_REDIRECTS redirects itself so that every hop gets the
 * host checks. (Letting fetch() follow them would skip the checks; handing a
 * redirect back would have the browser follow it cross-origin, which fails.)
 */
export async function proxyFetch(
  target: string | null,
  method: string,
  headers: Headers,
  body: ArrayBuffer | undefined,
  { policy, fetch, upstreamOverrides }: ProxyOptions,
): Promise<Response> {
  let check = checkTarget(target, policy);
  if (!check.ok) return textResponse(403, `strata proxy: refused: ${check.reason}`);
  let url = check.url;
  const upstreamHeaders = upstreamRequestHeaders(headers);

  for (let hop = 0; ; hop++) {
    let upstream: Response;
    try {
      upstream = await fetch(connectUrl(url, upstreamOverrides), {
        method,
        headers: upstreamHeaders,
        body: method === "GET" || method === "HEAD" ? undefined : body,
        redirect: "manual",
      });
    } catch (e) {
      return textResponse(502, `strata proxy: could not fetch ${url.href}: ${e instanceof Error ? e.message : e}`);
    }

    const location = upstream.headers.get("location");
    if (!REDIRECTS.has(upstream.status) || location === null) {
      return new Response(method === "HEAD" ? null : upstream.body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: downstreamResponseHeaders(upstream.headers),
      });
    }

    await upstream.body?.cancel();
    if (hop === MAX_REDIRECTS) return textResponse(502, `strata proxy: more than ${MAX_REDIRECTS} redirects`);
    let next: URL;
    try {
      next = new URL(location, url);
    } catch {
      return textResponse(502, "strata proxy: redirect to a malformed URL");
    }
    check = checkTarget(next, policy);
    if (!check.ok) return textResponse(403, `strata proxy: refused redirect: ${check.reason}`);
    url = check.url;

    // As fetch() does: 303 turns anything but HEAD into a GET, and 301/302
    // turn a POST into one. 307 and 308 keep the method and body.
    if ((upstream.status === 303 && method !== "HEAD") || ((upstream.status === 301 || upstream.status === 302) && method === "POST")) {
      method = "GET";
      body = undefined;
      for (const name of ["content-type", "content-encoding", "content-language", "content-location"]) {
        upstreamHeaders.delete(name);
      }
    }
  }
}
