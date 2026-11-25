import { describe, expect, it } from "vitest";
import { debian, guestUrls, v86MachineOptions } from "../../src/guest";

describe("guestUrls", () => {
  it("points at the image's index, flat store and saved state under the base URL", () => {
    expect(guestUrls(debian, "/")).toEqual({
      basefs: "/images/debian/fs.json",
      baseurl: "/images/debian/flat/",
      stateManifest: "/images/debian/state.json",
      state: "/images/debian/state.bin.zst",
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

describe("v86MachineOptions", () => {
  it("sizes memory from the guest so the saved state matches the page", () => {
    expect(v86MachineOptions(debian)).toMatchObject({
      memory_size: 128 * 1024 * 1024,
      cmdline: debian.cmdline,
      bzimage_initrd_from_filesystem: true,
    });
  });
});
