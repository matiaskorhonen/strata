import { downstreamResponseHeaders, upstreamRequestHeaders } from "./headers";
import { checkResolved, type Resolver } from "./dns";
import { checkTarget, type HostPolicy } from "./hosts";

/** Redirects followed per request, each checked like the first URL. */
export const MAX_REDIRECTS = 5;
/** The largest request body the proxy forwards. */
export const MAX_BODY_BYTES = 1024 * 1024;
/** How long a request may take to get response headers, across every redirect and DNS lookup. */
export const HEADERS_TIMEOUT_MS = 30_000;
/** How long the response body may take, from the headers to its last byte. */
export const BODY_TIMEOUT_MS = 120_000;

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

export interface ProxyOptions {
  policy: HostPolicy;
  fetch: Fetcher;
  /** Looks up each hop's hostname, whose addresses must all be public. */
  resolve: Resolver;
  /** Fires when the guest goes away (the incoming request's signal); cancels the upstream request. */
  signal?: AbortSignal;
  /** Override HEADERS_TIMEOUT_MS and BODY_TIMEOUT_MS, for tests. */
  timeouts?: { headersMs?: number; bodyMs?: number };
  /** Called if the response body runs past its deadline (after the status has been sent). */
  onBodyTimeout?: () => void;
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

const seconds = (ms: number) => `${ms / 1000} s`;

/**
 * Passes `body` through, cancelling it if it isn't done within `ms` or
 * `signal` fires. The status has gone out by then, so the guest just sees
 * the body cut short.
 */
function deadlineBody(body: ReadableStream<Uint8Array>, ms: number, signal: AbortSignal | undefined, onTimeout: () => void) {
  const timeout = AbortSignal.timeout(ms);
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  body.pipeTo(writable, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout }).catch(() => {
    if (timeout.aborted) onTimeout();
  });
  return readable;
}

/**
 * Fetches `target` for the guest with `method`, `headers` and `body`,
 * following up to MAX_REDIRECTS redirects itself so that every hop gets the
 * host checks and the DNS check. (Letting fetch() follow them would skip the
 * checks; handing a redirect back would have the browser follow it
 * cross-origin, which fails.) Answers 504 if there are no response headers
 * within the headers timeout, and cuts the body off at the body timeout.
 */
export async function proxyFetch(
  target: string | null,
  method: string,
  headers: Headers,
  body: ArrayBuffer | undefined,
  { policy, fetch, resolve, signal, timeouts, onBodyTimeout, upstreamOverrides }: ProxyOptions,
): Promise<Response> {
  let check = checkTarget(target, policy);
  if (!check.ok) return textResponse(403, `strata proxy: refused: ${check.reason}`);
  let url = check.url;
  const upstreamHeaders = upstreamRequestHeaders(headers);

  const headersMs = timeouts?.headersMs ?? HEADERS_TIMEOUT_MS;
  const bodyMs = timeouts?.bodyMs ?? BODY_TIMEOUT_MS;
  // Not AbortSignal.timeout(): this one must stop counting once the headers
  // are in, or it would cut the body off too.
  const headersDeadline = new AbortController();
  const timer = setTimeout(() => headersDeadline.abort(new DOMException("headers timeout", "TimeoutError")), headersMs);
  const hopSignal = signal ? AbortSignal.any([signal, headersDeadline.signal]) : headersDeadline.signal;
  const failed = (e: unknown, what: string): Response => {
    if (headersDeadline.signal.aborted) return textResponse(504, `strata proxy: no response from ${url.href} within ${seconds(headersMs)}`);
    // Nobody will read this; it's for the log.
    if (signal?.aborted) return textResponse(502, "strata proxy: the guest went away");
    return textResponse(502, `strata proxy: ${what}: ${e instanceof Error ? e.message : e}`);
  };

  try {
    for (let hop = 0; ; hop++) {
      let lookup;
      try {
        lookup = await checkResolved(url.hostname, resolve, hopSignal);
      } catch (e) {
        return failed(e, `could not resolve ${url.hostname}`);
      }
      if (!lookup.ok) {
        return textResponse(lookup.status, `strata proxy: ${lookup.status === 403 ? (hop ? "refused redirect: " : "refused: ") : ""}${lookup.reason}`);
      }

      let upstream: Response;
      try {
        upstream = await fetch(connectUrl(url, upstreamOverrides), {
          method,
          headers: upstreamHeaders,
          body: method === "GET" || method === "HEAD" ? undefined : body,
          redirect: "manual",
          signal: hopSignal,
        });
      } catch (e) {
        return failed(e, `could not fetch ${url.href}`);
      }

      const location = upstream.headers.get("location");
      if (!REDIRECTS.has(upstream.status) || location === null) {
        clearTimeout(timer);
        let downstreamBody: ReadableStream<Uint8Array> | null = null;
        if (method === "HEAD") await upstream.body?.cancel();
        else if (upstream.body) downstreamBody = deadlineBody(upstream.body, bodyMs, signal, () => onBodyTimeout?.());
        return new Response(downstreamBody, {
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
  } finally {
    clearTimeout(timer);
  }
}
