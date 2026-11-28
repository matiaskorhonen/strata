import { describe, expect, it } from "vitest";
import { checkTarget, type HostPolicy, parseAllowedHosts } from "../../src/server/hosts";

const OWN = "strata.example.workers.dev";
const open: HostPolicy = { ownHostname: OWN, allowedHosts: parseAllowedHosts(undefined) };
const listed: HostPolicy = { ownHostname: OWN, allowedHosts: parseAllowedHosts("example.com, Ruby-Lang.org.\n") };

const ALWAYS_REFUSED = [
  `http://${OWN}/proxy?url=http://example.com/`,
  `https://${OWN.toUpperCase()}./`,
  "http://127.0.0.1/",
  "http://0x7f.1/",
  "http://2130706433/",
  "http://127.1/",
  "http://10.0.0.1/",
  "http://169.254.169.254/latest/meta-data/",
  "http://[::1]/",
  "http://[fd00::1]/",
  "http://localhost/",
  "http://LOCALHOST./",
  "http://foo.localhost/",
  "http://printer.local/",
  "http://metadata.google.internal/",
  "http://intranet/",
];

describe("checkTarget", () => {
  describe("with the allowlist off", () => {
    it("allows any public host, over http and https", () => {
      for (const url of ["http://example.com/", "https://www.ruby-lang.org/en/", "http://example.org:8080/x?y=1"]) {
        expect(checkTarget(url, open), url).toMatchObject({ ok: true });
      }
    });

    it("refuses our own hostname, IP literals and local names", () => {
      for (const url of ALWAYS_REFUSED) expect(checkTarget(url, open), url).toMatchObject({ ok: false });
    });
  });

  describe("with the allowlist on", () => {
    it("allows only the listed hosts, ignoring case and trailing dots", () => {
      expect(checkTarget("http://example.com/", listed)).toMatchObject({ ok: true });
      expect(checkTarget("https://RUBY-LANG.ORG./", listed)).toMatchObject({ ok: true });
      expect(checkTarget("http://www.example.com/", listed)).toMatchObject({ ok: false, reason: expect.stringContaining("allowlist") });
      expect(checkTarget("http://example.org/", listed)).toMatchObject({ ok: false });
    });

    it("still refuses our own hostname, IP literals and local names, even if listed", () => {
      const all: HostPolicy = { ownHostname: OWN, allowedHosts: parseAllowedHosts([OWN, "localhost", "127.0.0.1", "intranet"].join(",")) };
      for (const url of ALWAYS_REFUSED) {
        expect(checkTarget(url, listed), url).toMatchObject({ ok: false });
        expect(checkTarget(url, all), url).toMatchObject({ ok: false });
      }
    });
  });

  it("refuses other schemes, credentials and garbage", () => {
    for (const url of [
      "ftp://example.com/",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "data:text/plain,hi",
      "ws://example.com/",
      "http://user:pass@example.com/",
      "http://user@example.com/",
      "example.com",
      "//example.com/",
      "http://",
      "not a url",
      "",
      null,
    ]) {
      expect(checkTarget(url, open), String(url)).toMatchObject({ ok: false });
    }
  });

  it("parses the allowlist", () => {
    expect([...parseAllowedHosts(" a.com,B.com.  c.com ,,")]).toEqual(["a.com", "b.com", "c.com"]);
    expect(parseAllowedHosts("").size).toBe(0);
  });
});
