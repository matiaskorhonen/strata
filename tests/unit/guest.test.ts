import { describe, expect, it } from "vitest";
import {
  browserTimezone,
  browserUtcOffsetMinutes,
  clockLine,
  sizeLine,
  debian,
  endsWithPrompt,
  formatUtcOffset,
  guestUrls,
  timezoneLine,
  v86MachineOptions,
  DISK_UP_LINE,
  diskUp,
  parseDiskReply,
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
  const hda = { size: 256 * 1024 * 1024 };

  it("sizes memory from the guest so the saved state matches the page", () => {
    expect(v86MachineOptions(debian, hda)).toMatchObject({
      memory_size: 128 * 1024 * 1024,
      cmdline: debian.cmdline,
      bzimage_initrd_from_filesystem: true,
    });
  });

  it("adds the second serial port that carries strata-control", () => {
    expect(v86MachineOptions(debian, hda).uart1).toBe(true);
  });

  it("attaches the disk as hda", () => {
    expect(v86MachineOptions(debian, hda).hda).toBe(hda);
  });

  it("refuses a disk of another size than the state was saved with", () => {
    expect(() => v86MachineOptions(debian, { size: 128 * 1024 * 1024 })).toThrow(/hda is 134217728 bytes/);
  });
});

describe("clockLine", () => {
  it("is Unix seconds with milliseconds, one line, for date -s @<seconds>", () => {
    expect(clockLine(Date.UTC(2026, 10, 26, 12, 0, 0, 42))).toBe("1795694400.042\n");
    expect(clockLine(0)).toBe("0.000\n");
  });
});

describe("sizeLine", () => {
  it("writes the terminal's columns and rows for strata-control", () => {
    expect(sizeLine(112, 40)).toBe("size 112 40\n");
    expect(sizeLine(1, 999)).toBe("size 1 999\n");
  });

  it("gives nothing for a size strata-control would ignore", () => {
    for (const [cols, rows] of [[0, 24], [80, 0], [1000, 24], [80.5, 24], [NaN, 24], [-1, 24]]) {
      expect(sizeLine(cols, rows)).toBeUndefined();
    }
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

describe("timezoneLine with an offset", () => {
  it("adds the offset as date +%z prints it", () => {
    expect(timezoneLine("Asia/Kolkata", 330)).toBe("tz Asia/Kolkata +0530\n");
    expect(timezoneLine("America/St_Johns", -150)).toBe("tz America/St_Johns -0230\n");
    expect(timezoneLine("UTC", 0)).toBe("tz UTC +0000\n");
  });

  it("sends - for a missing or odd zone, so the guest goes by the offset", () => {
    expect(timezoneLine(undefined, 120)).toBe("tz - +0200\n");
    expect(timezoneLine("../../etc/passwd", -300)).toBe("tz - -0500\n");
  });

  it("leaves out an offset that isn't a number", () => {
    expect(timezoneLine("Asia/Kolkata", NaN)).toBe("tz Asia/Kolkata\n");
    expect(timezoneLine(undefined, Infinity)).toBe("tz UTC\n");
  });
});

describe("formatUtcOffset", () => {
  it("formats minutes east of UTC", () => {
    expect(formatUtcOffset(0)).toBe("+0000");
    expect(formatUtcOffset(345)).toBe("+0545");
    expect(formatUtcOffset(840)).toBe("+1400");
    expect(formatUtcOffset(-720)).toBe("-1200");
    expect(formatUtcOffset(-570)).toBe("-0930");
  });
});

describe("browserUtcOffsetMinutes", () => {
  it("is minutes east of UTC, the opposite sign to getTimezoneOffset()", () => {
    const d = new Date(2026, 0, 1);
    expect(browserUtcOffsetMinutes(d)).toBe(-d.getTimezoneOffset());
  });
});

describe("parseDiskReply", () => {
  it("reads strata-control's answers and nothing else", () => {
    expect(parseDiskReply("disk ok")).toBe(true);
    expect(parseDiskReply("disk ok\r")).toBe(true);
    expect(parseDiskReply("disk failed")).toBe(false);
    for (const line of ["ok 1700000000", "disk", "disk up", "disk ok now", "net ok 1.2.3.4", "tz ok UTC"]) {
      expect(parseDiskReply(line), line).toBeUndefined();
    }
  });
});

describe("diskUp", () => {
  const bytes = (s: string) => [...s].map((c) => c.charCodeAt(0));

  it("sends disk up and resolves with the answer, ignoring the other lines", async () => {
    const sent: string[] = [];
    const disk = diskUp({ send: (l) => sent.push(l), setTimeout: () => 0, clearTimeout: () => {} });
    expect(sent).toEqual([DISK_UP_LINE]);
    for (const b of bytes("ok 1700000000\ntz ok UTC\ndisk failed\ndisk ok\n")) disk.push(b);
    expect(await disk.done).toBe(false);
  });

  it("resolves to undefined when nothing answers in time", async () => {
    let fire!: () => void;
    const disk = diskUp({ send: () => {}, setTimeout: (cb) => (fire = cb), clearTimeout: () => {} });
    fire();
    expect(await disk.done).toBeUndefined();
  });
});
