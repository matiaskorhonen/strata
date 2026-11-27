// Stateless sessions: a cookie holding a random ID and an expiry, signed with
// HMAC-SHA256 under SESSION_SECRET. Nothing is stored server-side; the ID is
// only there to key the rate limit.

export const SESSION_COOKIE = "strata_session";
/** How long a session lasts after Turnstile is solved. */
export const SESSION_TTL_SECONDS = 60 * 60;

export interface Session {
  id: string;
  /** Unix seconds. */
  expires: number;
}

export type SessionCheck = { ok: true; session: Session } | { ok: false; reason: "missing" | "invalid" | "expired" };

const encoder = new TextEncoder();
const FORMAT = /^([0-9a-f]{32})\.([0-9]{1,12})\.([A-Za-z0-9_-]{43})$/;

function base64url(bytes: ArrayBuffer): string {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  const s = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  const bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
  return bytes;
}

function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
    "verify",
  ]);
}

/** A new session's cookie value, `<id>.<expires>.<signature>`. */
export async function signSession(secret: string, now: number, ttl = SESSION_TTL_SECONDS): Promise<{ value: string; session: Session }> {
  const id = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const expires = Math.floor(now / 1000) + ttl;
  const payload = `${id}.${expires}`;
  const signature = await crypto.subtle.sign("HMAC", await hmacKey(secret), encoder.encode(payload));
  return { value: `${payload}.${base64url(signature)}`, session: { id, expires } };
}

/** Checks a cookie value from signSession(): well-formed, signed with `secret` and not expired at `now` (ms). */
export async function verifySession(secret: string, value: string | undefined, now: number): Promise<SessionCheck> {
  if (!value) return { ok: false, reason: "missing" };
  const match = FORMAT.exec(value);
  if (!match) return { ok: false, reason: "invalid" };
  const [, id, expiresText, signature] = match;
  // crypto.subtle.verify compares in constant time.
  const valid = await crypto.subtle.verify(
    "HMAC",
    await hmacKey(secret),
    fromBase64url(signature),
    encoder.encode(`${id}.${expiresText}`),
  );
  if (!valid) return { ok: false, reason: "invalid" };
  const expires = Number(expiresText);
  if (expires * 1000 <= now) return { ok: false, reason: "expired" };
  return { ok: true, session: { id, expires } };
}

/** The value of cookie `name` in a Cookie header. */
export function readCookie(header: string | null, name: string): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq !== -1 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

/**
 * The Set-Cookie header for a session. Path=/proxy, so the browser only ever
 * sends it to the proxy (which strips it before forwarding), not to the page's
 * assets or to /session.
 */
export function sessionCookie(value: string, maxAge = SESSION_TTL_SECONDS): string {
  return `${SESSION_COOKIE}=${value}; Max-Age=${maxAge}; Path=/proxy; HttpOnly; Secure; SameSite=Strict`;
}
