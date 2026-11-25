import { describe, expect, it } from "vitest";
import { debian, guestUrls } from "../../src/guest";

describe("guestUrls", () => {
  it("points at the image's index and flat store under the base URL", () => {
    expect(guestUrls(debian, "/")).toEqual({
      basefs: "/images/debian/fs.json",
      baseurl: "/images/debian/flat/",
    });
  });

  it("handles relative bases and bases without a trailing slash", () => {
    expect(guestUrls(debian, "./").basefs).toBe("./images/debian/fs.json");
    expect(guestUrls(debian, "/strata").baseurl).toBe("/strata/images/debian/flat/");
  });
});

describe("debian guest", () => {
  it("boots with its root filesystem over 9p on the serial console", () => {
    expect(debian.memoryMiB).toBe(128);
    expect(debian.cmdline).toContain("root=host9p");
    expect(debian.cmdline).toContain("console=ttyS0");
  });
});
