import { describe, expect, it } from "vitest";
import { ext4Usage } from "../../src/ext4";

/** The metadata of the guest's disk, as mkfs.ext4 makes it: 256 MiB in two groups. */
function disk(free: [number, number], change: (view: DataView) => void = () => {}) {
  const bytes = new Uint8Array(16384);
  const view = new DataView(bytes.buffer);
  const sb = 1024;
  view.setUint32(sb + 0x04, 65536, true);
  view.setUint32(sb + 0x0c, 12345, true); // Stale, so not to be used.
  view.setUint32(sb + 0x18, 2, true);
  view.setUint32(sb + 0x20, 32768, true);
  view.setUint16(sb + 0x38, 0xef53, true);
  view.setUint32(sb + 0x60, 0x2c6, true);
  view.setUint16(sb + 0xfe, 64, true);
  view.setUint32(sb + 0x248, 5190, true);
  free.forEach((n, i) => {
    view.setUint16(4096 + i * 64 + 0x0c, n & 0xffff, true);
    view.setUint16(4096 + i * 64 + 0x2c, n >>> 16, true);
  });
  change(view);
  return (start: number, len: number) => bytes.slice(start, start + len);
}

// What df said in the guest, in KiB: 24 of an empty disk, and 236144 of a full one.
describe("ext4Usage", () => {
  it("matches df on an empty disk", () => {
    expect(ext4Usage(disk([30000, 30340]))).toEqual({ used: 24 * 1024, capacity: 236144 * 1024 });
  });

  it("is at its capacity when df says the disk is full", () => {
    const usage = ext4Usage(disk([1310, 0]))!;
    expect(usage.used).toBe(236144 * 1024);
    expect(usage.used).toBe(usage.capacity);
  });

  it("reads 32-byte descriptors too", () => {
    const read = disk([0, 0], (view) => {
      view.setUint32(1024 + 0x60, 0x246, true);
      view.setUint16(4096 + 0x0c, 30000, true);
      view.setUint16(4096 + 32 + 0x0c, 30340, true);
    });
    expect(ext4Usage(read)?.used).toBe(24 * 1024);
  });

  it("knows nothing of a disk that isn't formatted, or not as it expects", () => {
    expect(ext4Usage((_, len) => new Uint8Array(len))).toBeUndefined();
    expect(ext4Usage(disk([1, 1], (view) => view.setUint32(1024 + 0x248, 0, true)))).toBeUndefined();
    expect(ext4Usage(disk([1, 1], (view) => view.setUint32(1024 + 0x60, 0x2d6, true)))).toBeUndefined();
  });
});
