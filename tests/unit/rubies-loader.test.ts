import { describe, expect, it } from "vitest";
import { resolveLinks } from "../../scripts/rubies-loader.ts";

const link = (href: string) => resolveLinks(`<p>See <a href="${href}">this</a>.</p>`, ["0.49", "1.0-961225"]);

describe("resolveLinks", () => {
  it.each([
    ["#ruby-1.0-961225", "/rubies/1.0-961225/"],
    ["#ruby-9.9", "#ruby-9.9"],
    ["#elsewhere", "#elsewhere"],
    ["README.md#shared-build-settings", "https://github.com/matiaskorhonen/strata/blob/main/rubies/README.md#shared-build-settings"],
    ["../README.md", "https://github.com/matiaskorhonen/strata/blob/main/README.md"],
    ["https://github.com/ruby/all-ruby", "https://github.com/ruby/all-ruby"],
  ])("points %s at %s", (href, expected) => {
    expect(link(href)).toBe(`<p>See <a href="${expected}">this</a>.</p>`);
  });
});
