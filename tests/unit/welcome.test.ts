import { describe, expect, it } from "vitest";
import { loadVersions } from "../../scripts/rubies.ts";
import { welcomeText } from "../../src/rubies";
import { stripEscapes } from "../../src/guest";

const ruby = (version: string, released: string, code = 'print "hi\\n"') => ({
  version,
  released,
  checks: { oneLiner: { code } },
});

const plain = (text: string) => stripEscapes(text).split("\r\n");

describe("welcomeText", () => {
  it("lists every Ruby oldest first, and suggests a one-liner with the newest", () => {
    const lines = plain(
      welcomeText([ruby("1.0", "1996-12-25", "p 1"), ruby("0.95", "1995-12-21"), ruby("0.99.4", "1996-07-05")]),
    );
    expect(lines.filter((l) => l.startsWith("  "))).toEqual([
      "  ruby-0.95    released 1995-12-21",
      "  ruby-0.99.4  released 1996-07-05",
      "  ruby-1.0     released 1996-12-25",
    ]);
    expect(lines).toContain("Try: ruby-1.0 -e 'p 1'");
  });

  it("says which Rubies have an irb-<version>", () => {
    const lines = plain(
      welcomeText([
        { ...ruby("1.0", "1996-12-25"), irb: true },
        { ...ruby("0.95", "1995-12-21"), irb: false },
        { ...ruby("1.2.6", "1999-07-15"), irb: true },
      ]),
    );
    expect(lines).toContain("For an interactive Ruby, run irb-<version> (from 1.0 on).");
    expect(plain(welcomeText([ruby("0.95", "1995-12-21")])).join()).not.toContain("irb");
  });

  it("points at each release's samples", () => {
    const lines = plain(welcomeText([ruby("0.95", "1995-12-21")]));
    expect(lines).toContain("Each release's example scripts are in ~/samples/<version>/.");
  });

  it("stays short", () => {
    const lines = plain(welcomeText([ruby("0.95", "1995-12-21")]));
    expect(lines.length).toBeLessThanOrEqual(7);
  });

  it("says whether files in the disk's mount are kept", () => {
    const kept = plain(welcomeText([ruby("0.95", "1995-12-21")], { disk: { mount: "~/work", kept: true } }));
    expect(kept).toContain("Files in ~/work/ are kept in this browser; everything else is lost when you leave.");
    const lost = plain(welcomeText([ruby("0.95", "1995-12-21")], { disk: { mount: "~/work", kept: false } }));
    expect(lost).toContain("Files in ~/work/ won't be kept this time (see the top of the page).");
    const both = plain(
      welcomeText([ruby("0.95", "1995-12-21")], { network: true, disk: { mount: "~/work", kept: true } }),
    );
    expect(both).toContain("Drop files on the page to upload them there; download FILE saves to your computer.");
    expect(both.length).toBeLessThanOrEqual(10);
  });

  it("ends each line with CRLF, ready for the terminal", () => {
    const text = welcomeText([ruby("0.95", "1995-12-21")]);
    expect(text.endsWith("\r\n")).toBe(true);
    expect(text.replaceAll("\r\n", "")).not.toMatch(/[\r\n]/);
  });

  it("names every version in rubies/versions.toml", () => {
    const versions = loadVersions();
    const text = stripEscapes(welcomeText(versions));
    for (const { version, released } of versions) {
      expect(text).toContain(`ruby-${version}  `);
      expect(text).toContain(released);
    }
  });
});
