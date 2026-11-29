// How full an ext4 filesystem is, read from its metadata on the disk. The
// blocks the page stores aren't a measure of that: they include the
// filesystem's own overhead and what deleted files left behind.

const SUPERBLOCK = 1024;
const MAGIC = 0xef53;
const INCOMPAT_META_BG = 0x10;
const INCOMPAT_64BIT = 0x80;

export interface Usage {
  /** Bytes files take up. */
  used: number;
  /** Bytes files can take up in all, so `used` when the disk is full. */
  capacity: number;
}

/**
 * The usage of the ext4 filesystem that `read` reads from, as `df` in the
 * guest has it, or undefined if there's none (or not one mkfs.ext4 makes for
 * a disk this small). It's as recent as the guest's last write-back.
 */
export function ext4Usage(read: (start: number, len: number) => Uint8Array): Usage | undefined {
  const view = (start: number, len: number) => {
    const bytes = read(start, len);
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  };
  const sb = view(SUPERBLOCK, 1024);
  if (sb.getUint16(0x38, true) !== MAGIC) return undefined;
  const incompat = sb.getUint32(0x60, true);
  const blocks = sb.getUint32(0x04, true);
  const firstBlock = sb.getUint32(0x14, true);
  const blockBytes = 1024 << sb.getUint32(0x18, true);
  const groupBlocks = sb.getUint32(0x20, true);
  const overhead = sb.getUint32(0x248, true);
  const is64 = (incompat & INCOMPAT_64BIT) !== 0;
  const descriptorBytes = is64 ? sb.getUint16(0xfe, true) : 32;
  if (incompat & INCOMPAT_META_BG || groupBlocks === 0 || overhead === 0) return undefined;
  if (descriptorBytes < (is64 ? 64 : 32)) return undefined;

  // The superblock's own count of free blocks is only updated on unmount.
  const groups = Math.ceil((blocks - firstBlock) / groupBlocks);
  const descriptors = view((firstBlock + 1) * blockBytes, groups * descriptorBytes);
  let free = 0;
  for (let i = 0; i < groups; i++) {
    const at = i * descriptorBytes;
    free += descriptors.getUint16(at + 0x0c, true);
    if (is64) free += descriptors.getUint16(at + 0x2c, true) * 0x10000;
  }
  // What Linux keeps back so that it can always finish a delayed allocation.
  const reserved = Math.min(Math.floor(blocks / 50), 4096);
  return {
    used: Math.max(0, blocks - overhead - free) * blockBytes,
    capacity: Math.max(0, blocks - overhead - reserved) * blockBytes,
  };
}
