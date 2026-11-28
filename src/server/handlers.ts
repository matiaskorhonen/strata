// What /session and /proxy do, as plain (Request, Env) => Response functions:
// src/pages/session.ts and src/pages/proxy.ts are thin Astro endpoints around
// them, and tests/integration/worker.ts runs them without Astro. See
// "Networking" in the README.
import * as v from "valibot";
import { DOH_URL, dohResolver } from "./dns";
import { parseAllowedHosts } from "./hosts";
import { MAX_BODY_BYTES, proxyFetch, textResponse } from "./proxy";
import { readCookie, SESSION_COOKIE, sessionCookie, signSession, verifySession } from "./session";

interface RateLimit {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/**
 * What the handlers read from the Worker's env. Everything is optional: until
 * the Turnstile keys and SESSION_SECRET are all set, both endpoints answer
 * 503. (The generated Cloudflare.Env in worker-configuration.d.ts types the
 * vars and bindings in wrangler.jsonc, but not secrets or test-only vars.)
 */
export interface Env {
  /** Turnstile's public site key, for the page's widget. */
  TURNSTILE_SITE_KEY?: string;
  /** Secret. */
  TURNSTILE_SECRET_KEY?: string;
  /** Secret: signs session cookies. */
  SESSION_SECRET?: string;
  /**
   * The hostname Turnstile must report the challenge was solved on. Defaults
   * to the request's. Turnstile's test keys always report example.com.
   */
  TURNSTILE_HOSTNAME?: string;
  /** Optional allowlist of upstream hostnames; empty or unset allows any public host. */
  ALLOWED_HOSTS?: string;
  /** Tests only: JSON map of hostname to the origin to connect to instead. */
  TEST_UPSTREAM_OVERRIDES?: string;
  /** Tests only: a DNS over HTTPS JSON endpoint to resolve targets with instead of Cloudflare's. */
  TEST_DOH_URL?: string;
  /** Tests only: JSON `{"headersMs": n, "bodyMs": n}` to use instead of the proxy's timeouts. */
  TEST_PROXY_TIMEOUTS?: string;
  /** Tests only: where to check Turnstile tokens instead of Cloudflare's siteverify. */
  TEST_SITEVERIFY_URL?: string;
  PROXY_RATE_LIMIT?: RateLimit;
}

const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
/** Rate-limit units per request: anything that can change upstream state counts for more. */
const WEIGHT_READ = 1;
const WEIGHT_WRITE = 5;
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

/** POST /session's body: the token Turnstile gave the page. */
const SessionRequest = v.object({ token: v.pipe(v.string(), v.minLength(1), v.maxLength(2048)) });

/** The parts of siteverify's answer this reads. Anything else is a failed verification. */
const SiteverifyOutcome = v.object({
  success: v.boolean(),
  hostname: v.optional(v.string()),
  "error-codes": v.optional(v.array(v.string())),
});

const UpstreamOverrides = v.record(v.string(), v.string());
const ProxyTimeouts = v.object({
  headersMs: v.optional(v.pipe(v.number(), v.minValue(0))),
  bodyMs: v.optional(v.pipe(v.number(), v.minValue(0))),
});

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });

/** Only the page's own fetch() calls: not other sites, and not navigations or embeds on ours. */
function isSameOriginFetch(request: Request): boolean {
  return request.headers.get("sec-fetch-site") === "same-origin" && request.headers.get("sec-fetch-dest") === "empty";
}

function configured(env: Env): env is Env & Required<Pick<Env, "TURNSTILE_SITE_KEY" | "TURNSTILE_SECRET_KEY" | "SESSION_SECRET">> {
  return !!(env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET_KEY && env.SESSION_SECRET);
}

export async function handleSession(request: Request, env: Env): Promise<Response> {
  if (!configured(env)) return json(503, { error: "networking is not configured" });
  if (request.method === "GET") return json(200, { siteKey: env.TURNSTILE_SITE_KEY });
  if (request.method !== "POST") return json(405, { error: "method not allowed" }, { allow: "GET, POST" });
  if (!isSameOriginFetch(request)) return json(403, { error: "cross-site request" });

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    body = undefined;
  }
  const parsed = v.safeParse(SessionRequest, body);
  if (!parsed.success) return json(400, { error: "missing token" });
  const { token } = parsed.output;

  const form = new FormData();
  form.set("secret", env.TURNSTILE_SECRET_KEY);
  form.set("response", token);
  const ip = request.headers.get("cf-connecting-ip");
  if (ip) form.set("remoteip", ip);
  let answer: unknown;
  try {
    const res = await fetch(env.TEST_SITEVERIFY_URL || SITEVERIFY, { method: "POST", body: form });
    answer = await res.json();
  } catch {
    return json(502, { error: "could not reach Turnstile" });
  }
  const outcome = v.safeParse(SiteverifyOutcome, answer);
  if (!outcome.success) {
    console.warn("strata: siteverify answered something unexpected", { issues: v.summarize(outcome.issues) });
    return json(403, { error: "Turnstile verification failed" });
  }
  const hostname = env.TURNSTILE_HOSTNAME || new URL(request.url).hostname;
  const { success, hostname: solvedOn, "error-codes": errors } = outcome.output;
  if (!success || solvedOn !== hostname) {
    console.warn("strata: Turnstile rejected a token", { errors, hostname: solvedOn });
    return json(403, { error: "Turnstile verification failed" });
  }

  const { value, session } = await signSession(env.SESSION_SECRET, Date.now());
  return json(200, { expiresAt: session.expires * 1000 }, { "set-cookie": sessionCookie(value) });
}

export async function handleProxy(request: Request, env: Env): Promise<Response> {
  if (!configured(env)) return textResponse(503, "strata proxy: networking is not configured");
  if (!isSameOriginFetch(request)) return textResponse(403, "strata proxy: cross-site request");
  const method = request.method.toUpperCase();
  if (!METHODS.has(method)) return textResponse(405, `strata proxy: ${method} is not proxied`);

  const check = await verifySession(env.SESSION_SECRET, readCookie(request.headers.get("cookie"), SESSION_COOKIE), Date.now());
  if (!check.ok) {
    return textResponse(401, `strata proxy: session ${check.reason}; reload the page to get a new one`, {
      "x-strata-session": check.reason,
    });
  }

  if (env.PROXY_RATE_LIMIT) {
    const weight = method === "GET" || method === "HEAD" ? WEIGHT_READ : WEIGHT_WRITE;
    for (let i = 0; i < weight; i++) {
      if (!(await env.PROXY_RATE_LIMIT.limit({ key: check.session.id })).success) {
        return textResponse(429, "strata proxy: too many requests; slow down", { "retry-after": "60" });
      }
    }
  }

  let body: ArrayBuffer | undefined;
  if (method !== "GET" && method !== "HEAD") {
    const length = Number(request.headers.get("content-length") ?? 0);
    if (length > MAX_BODY_BYTES) return textResponse(413, "strata proxy: request body too large");
    body = await request.arrayBuffer();
    if (body.byteLength > MAX_BODY_BYTES) return textResponse(413, "strata proxy: request body too large");
  }

  const requestUrl = new URL(request.url);
  const upstreamOverrides = testJson(env, "TEST_UPSTREAM_OVERRIDES", UpstreamOverrides);
  const timeouts = testJson(env, "TEST_PROXY_TIMEOUTS", ProxyTimeouts);
  const target = requestUrl.searchParams.get("url");
  const log = { session: check.session.id.slice(0, 8), method, target };
  const response = await proxyFetch(target, method, request.headers, body, {
    policy: { ownHostname: requestUrl.hostname, allowedHosts: parseAllowedHosts(env.ALLOWED_HOSTS) },
    fetch: (url, init) => fetch(url, init),
    resolve: dohResolver(env.TEST_DOH_URL || DOH_URL, (url, init) => fetch(url, init)),
    signal: request.signal,
    timeouts,
    onBodyTimeout: () => console.warn("strata proxy: response body timed out", log),
    upstreamOverrides,
  });
  console.log("strata proxy", { ...log, status: response.status });
  return response;
}

/** Parses a test-only JSON var, or undefined if it's unset, not JSON or not what `schema` describes. */
function testJson<S extends v.GenericSchema>(
  env: Env,
  name: "TEST_UPSTREAM_OVERRIDES" | "TEST_PROXY_TIMEOUTS",
  schema: S,
): v.InferOutput<S> | undefined {
  const value = env[name];
  if (!value) return undefined;
  let data: unknown;
  try {
    data = JSON.parse(value);
  } catch {
    console.error(`strata: ${name} is not JSON; ignoring it`);
    return undefined;
  }
  const parsed = v.safeParse(schema, data);
  if (parsed.success) return parsed.output;
  console.error(`strata: ${name} is malformed; ignoring it`, v.summarize(parsed.issues));
  return undefined;
}
