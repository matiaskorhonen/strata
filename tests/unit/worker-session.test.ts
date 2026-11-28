import { describe, expect, it } from "vitest";
import { readCookie, SESSION_TTL_SECONDS, sessionCookie, signSession, verifySession } from "../../src/server/session";

const SECRET = "test secret";
const NOW = Date.UTC(2026, 10, 27, 12);

describe("sessions", () => {
  it("verifies a session it signed, until it expires", async () => {
    const { value, session } = await signSession(SECRET, NOW);
    expect(session.expires).toBe(NOW / 1000 + SESSION_TTL_SECONDS);
    expect(await verifySession(SECRET, value, NOW)).toEqual({ ok: true, session });
    expect(await verifySession(SECRET, value, NOW + (SESSION_TTL_SECONDS - 1) * 1000)).toMatchObject({ ok: true });
    expect(await verifySession(SECRET, value, NOW + SESSION_TTL_SECONDS * 1000)).toEqual({ ok: false, reason: "expired" });
  });

  it("gives every session its own ID", async () => {
    const a = await signSession(SECRET, NOW);
    const b = await signSession(SECRET, NOW);
    expect(a.session.id).not.toBe(b.session.id);
  });

  it("rejects a session signed with another secret", async () => {
    const { value } = await signSession("another secret", NOW);
    expect(await verifySession(SECRET, value, NOW)).toEqual({ ok: false, reason: "invalid" });
  });

  it("rejects tampered sessions", async () => {
    const { value } = await signSession(SECRET, NOW);
    const [id, expires, sig] = value.split(".");
    const later = String(Number(expires) + 3600);
    const otherId = id.replace(/^./, id[0] === "a" ? "b" : "a");
    const otherSig = sig.replace(/^./, sig[0] === "A" ? "B" : "A");
    for (const tampered of [`${id}.${later}.${sig}`, `${otherId}.${expires}.${sig}`, `${id}.${expires}.${otherSig}`]) {
      expect(await verifySession(SECRET, tampered, NOW), tampered).toEqual({ ok: false, reason: "invalid" });
    }
  });

  it("rejects malformed and missing sessions", async () => {
    expect(await verifySession(SECRET, undefined, NOW)).toEqual({ ok: false, reason: "missing" });
    expect(await verifySession(SECRET, "", NOW)).toEqual({ ok: false, reason: "missing" });
    for (const value of ["garbage", "a.b.c", "x".repeat(4000), `${"0".repeat(32)}.1.${"A".repeat(42)}`, "..", "%00"]) {
      expect(await verifySession(SECRET, value, NOW), value).toEqual({ ok: false, reason: "invalid" });
    }
  });

  it("reads the session from a Cookie header", () => {
    expect(readCookie("a=1; strata_session=abc.1.x; b=2", "strata_session")).toBe("abc.1.x");
    expect(readCookie("xstrata_session=1", "strata_session")).toBeUndefined();
    expect(readCookie(null, "strata_session")).toBeUndefined();
  });

  it("sets a cookie only the proxy gets", () => {
    const cookie = sessionCookie("v");
    expect(cookie).toMatch(/^strata_session=v;/);
    for (const attr of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/proxy", "Max-Age=3600"]) {
      expect(cookie).toContain(attr);
    }
  });
});
