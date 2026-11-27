import { describe, expect, it } from "vitest";
import {
  browserTimezone,
  clockLine,
  debian,
  endsWithPrompt,
  guestUrls,
  timezoneLine,
  v86MachineOptions,
} from "../../src/guest";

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

  it("adds the second serial port that carries the clock", () => {
    expect(v86MachineOptions(debian).uart1).toBe(true);
  });
});

describe("clockLine", () => {
  it("is Unix seconds with milliseconds, one line, for date -s @<seconds>", () => {
    expect(clockLine(Date.UTC(2026, 10, 26, 12, 0, 0, 42))).toBe("1795694400.042\n");
    expect(clockLine(0)).toBe("0.000\n");
  });
});

describe("endsWithPrompt", () => {
  it("matches the prompt through its colors and window title", () => {
    const prompt =
      "\x1b]0;root@strata: ~\x07\x1b[01;31mroot@strata\x1b[00m:\x1b[01;34m~\x1b[00m# ";
    expect(endsWithPrompt(`uname -m\r\ni686\r\n${prompt}`, debian)).toBe(true);
    expect(endsWithPrompt(`${prompt}ls`, debian)).toBe(false);
    expect(endsWithPrompt("strata login: ", debian)).toBe(false);
  });
});

describe("timezoneLine", () => {
  it("sends IANA names as they are", () => {
    expect(timezoneLine("Europe/Helsinki")).toBe("tz Europe/Helsinki\n");
    expect(timezoneLine("America/Argentina/Buenos_Aires")).toBe("tz America/Argentina/Buenos_Aires\n");
    expect(timezoneLine("Etc/GMT+5")).toBe("tz Etc/GMT+5\n");
    expect(timezoneLine("America/Port-au-Prince")).toBe("tz America/Port-au-Prince\n");
    expect(timezoneLine("UTC")).toBe("tz UTC\n");
  });

  it("falls back to UTC when the browser reports no zone", () => {
    expect(timezoneLine(undefined)).toBe("tz UTC\n");
    expect(timezoneLine("")).toBe("tz UTC\n");
  });

  it("falls back to UTC for anything that can't be a zone name", () => {
    for (const odd of [
      "../../etc/passwd",
      "/etc/passwd",
      "Europe/",
      "Europe//Helsinki",
      "Europe/../Helsinki",
      "Europe/Helsinki\n1",
      "Europe/Helsinki 1",
      "Europe/Hel$inki",
      "Europe/Helsinkí",
      "A".repeat(65),
    ]) {
      expect(timezoneLine(odd), JSON.stringify(odd)).toBe("tz UTC\n");
    }
  });
});

describe("browserTimezone", () => {
  it("reads the zone from Intl", () => {
    expect(browserTimezone()).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });

  it("is undefined when Intl throws or reports nothing", () => {
    const original = Intl.DateTimeFormat;
    try {
      (Intl as any).DateTimeFormat = () => ({ resolvedOptions: () => ({ timeZone: undefined }) });
      expect(browserTimezone()).toBeUndefined();
      (Intl as any).DateTimeFormat = () => {
        throw new RangeError("no");
      };
      expect(browserTimezone()).toBeUndefined();
    } finally {
      (Intl as any).DateTimeFormat = original;
    }
  });
});
