import { describe, expect, it } from "vitest";
import { downstreamResponseHeaders, upstreamRequestHeaders } from "../../src/server/headers";

describe("upstreamRequestHeaders", () => {
  it("drops cookies, the page's origin, the visitor's IP and Sec- headers", () => {
    const out = upstreamRequestHeaders(
      new Headers({
        cookie: "strata_session=secret",
        referer: "https://strata.example/vm/",
        origin: "https://strata.example",
        "x-forwarded-for": "203.0.113.1",
        "cf-connecting-ip": "203.0.113.1",
        "cf-ipcountry": "FI",
        "sec-fetch-site": "same-origin",
        "sec-ch-ua": '"Chromium"',
        host: "strata.example",
        connection: "keep-alive",
        "content-length": "3",
        accept: "text/plain",
        "user-agent": "Ruby",
        authorization: "Basic eA==",
        "x-custom": "1",
      }),
    );
    expect([...out.keys()].sort()).toEqual(["accept", "authorization", "user-agent", "x-custom"]);
  });
});

describe("downstreamResponseHeaders", () => {
  it("drops cookies, HSTS, CSP and Alt-Svc, and keeps the rest", () => {
    const out = downstreamResponseHeaders(
      new Headers([
        ["set-cookie", "a=1"],
        ["set-cookie", "b=2"],
        ["strict-transport-security", "max-age=31536000"],
        ["content-security-policy", "default-src *"],
        ["content-security-policy-report-only", "default-src *"],
        ["alt-svc", 'h3=":443"'],
        ["content-type", "text/html"],
        ["etag", '"x"'],
        ["transfer-encoding", "chunked"],
      ]),
    );
    expect(out.get("set-cookie")).toBeNull();
    expect(out.get("strict-transport-security")).toBeNull();
    expect(out.get("alt-svc")).toBeNull();
    expect(out.get("content-security-policy-report-only")).toBeNull();
    expect(out.get("transfer-encoding")).toBeNull();
    expect(out.get("content-type")).toBe("text/html");
    expect(out.get("etag")).toBe('"x"');
    // Ours, so the response can't act as one of our pages.
    expect(out.get("content-security-policy")).toBe("sandbox; default-src 'none'");
    expect(out.get("x-content-type-options")).toBe("nosniff");
  });
});
