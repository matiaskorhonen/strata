import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import {
  attachDisk,
  type BlockStore,
  DISK_BLOCK_BYTES,
  DISK_FORMAT_VERSION,
  deleteDiskDatabase,
  type DiskMeta,
  GuestDisk,
  type LockManagerLike,
  openBlockStore,
} from "../../src/disk";

const BLOCK = 1024;
const SIZE = 8 * BLOCK;
const meta: DiskMeta = { formatVersion: DISK_FORMAT_VERSION, diskBytes: SIZE, blockBytes: BLOCK };

const bytes = (...values: number[]) => new Uint8Array(values);
const filled = (length: number, value: number) => new Uint8Array(length).fill(value);

/** Timers that only fire when the test says so. */
function manualTimers() {
  const pending = new Map<number, () => void>();
  let next = 0;
  return {
    setTimeout: (cb: () => void) => {
      pending.set(++next, cb);
      return next;
    },
    clearTimeout: (handle: unknown) => void pending.delete(handle as number),
    get count() {
      return pending.size;
    },
    /** Runs every pending timer, and waits for what they start. */
    async fire() {
      const cbs = [...pending.values()];
      pending.clear();
      for (const cb of cbs) cb();
      await new Promise((r) => setTimeout(r, 0));
    },
  };
}

/** A store that records what it's asked to write, and can be made to fail. */
function recordingStore() {
  const writes: Map<number, Uint8Array | null>[] = [];
  const store = {
    writes,
    fail: false as boolean,
    /** While set, writes wait for release() before they resolve. */
    hold: undefined as Promise<void> | undefined,
    closed: false,
    async write(changes: Map<number, Uint8Array | null>) {
      // Copy, as IndexedDB's structured clone would.
      writes.push(new Map([...changes].map(([i, b]) => [i, b && b.slice()])));
      if (store.hold) await store.hold;
      if (store.fail) throw new DOMException("disk full", "QuotaExceededError");
    },
    close() {
      store.closed = true;
    },
  };
  return store satisfies BlockStore;
}

/** navigator.locks with ifAvailable, for one page's worth of tabs. */
function fakeLocks(): LockManagerLike {
  const held = new Set<string>();
  return {
    async request(name, _options, callback) {
      if (held.has(name)) return callback(null);
      held.add(name);
      try {
        return await callback({ name });
      } finally {
        held.delete(name);
      }
    },
  };
}

describe("GuestDisk", () => {
  it("acts as a v86 buffer: load() sets byteLength and calls onload", () => {
    const disk = new GuestDisk({ size: SIZE, blockBytes: BLOCK });
    const onload = vi.fn();
    disk.onload = onload;
    expect(disk.byteLength).toBe(0);
    disk.load();
    expect(disk.byteLength).toBe(SIZE);
    expect(onload).toHaveBeenCalledOnce();
  });

  it("reads unwritten blocks as zeros and stores nothing for them", () => {
    const disk = new GuestDisk({ size: SIZE, blockBytes: BLOCK });
    expect(disk.get_from_cache(0, 512)).toEqual(new Uint8Array(512));
    expect(disk.read(SIZE - 3, 3)).toEqual(bytes(0, 0, 0));
    expect(disk.storedBytes).toBe(0);
  });

  it("reads and writes across block boundaries", () => {
    const disk = new GuestDisk({ size: SIZE, blockBytes: BLOCK });
    const data = Uint8Array.from({ length: 2 * BLOCK + 100 }, (_, i) => (i % 251) + 1);
    const ack = vi.fn();
    disk.set(BLOCK - 50, data, ack);
    expect(ack).toHaveBeenCalledOnce();
    expect(disk.read(BLOCK - 50, data.length)).toEqual(data);
    // Four blocks touched: the end of 0, all of 1 and 2, the start of 3.
    expect(disk.storedBytes).toBe(4 * BLOCK);
    expect(disk.read(0, BLOCK - 50)).toEqual(new Uint8Array(BLOCK - 50));
    const got = vi.fn();
    disk.get(BLOCK - 52, 4, got);
    expect(got).toHaveBeenCalledWith(bytes(0, 0, 1, 2));
  });

  it("refuses accesses outside the disk", () => {
    const disk = new GuestDisk({ size: SIZE, blockBytes: BLOCK });
    expect(() => disk.read(SIZE - 1, 2)).toThrow(RangeError);
    expect(() => disk.write(-1, bytes(1))).toThrow(RangeError);
  });

  it("refuses a size that isn't a whole number of blocks", () => {
    expect(() => new GuestDisk({ size: SIZE + 512, blockBytes: BLOCK })).toThrow(RangeError);
  });

  it("keeps the disk sparse: a block written back to zeros is dropped", () => {
    const disk = new GuestDisk({ size: SIZE, blockBytes: BLOCK });
    disk.write(10, bytes(1, 2, 3));
    expect(disk.storedBytes).toBe(BLOCK);
    disk.write(10, bytes(0, 0, 0));
    expect(disk.storedBytes).toBe(0);
    disk.write(3 * BLOCK, new Uint8Array(BLOCK));
    expect(disk.storedBytes).toBe(0);
  });

  it("saves nothing of the disk in a state, and restoring one leaves the data alone", () => {
    const disk = new GuestDisk({ size: SIZE, blockBytes: BLOCK });
    disk.write(0, bytes(42));
    const state = disk.get_state();
    expect(state).toEqual([]);
    disk.set_state([[[0, new Uint8Array(BLOCK)]]]);
    disk.set_state(state);
    expect(disk.read(0, 1)).toEqual(bytes(42));
  });
});

describe("GuestDisk write-behind", () => {
  it("acknowledges writes at once and flushes them together after the delay", async () => {
    const timers = manualTimers();
    const store = recordingStore();
    const disk = new GuestDisk({ size: SIZE, blockBytes: BLOCK, store, ...timers });
    disk.write(0, bytes(1));
    disk.write(5, bytes(2));
    disk.write(3 * BLOCK, bytes(3));
    expect(store.writes).toEqual([]);
    expect(timers.count).toBe(1);
    expect(disk.pendingBlocks).toBe(2);

    await timers.fire();
    expect(store.writes).toHaveLength(1);
    expect([...store.writes[0].keys()].sort()).toEqual([0, 3]);
    expect(store.writes[0].get(0)!.subarray(0, 6)).toEqual(bytes(1, 0, 0, 0, 0, 2));
    expect(disk.pendingBlocks).toBe(0);
    expect(timers.count).toBe(0);
  });

  it("deletes blocks that went back to zeros", async () => {
    const store = recordingStore();
    const disk = new GuestDisk({ size: SIZE, blockBytes: BLOCK, store });
    disk.write(0, bytes(1));
    await disk.flush();
    disk.write(0, bytes(0));
    await disk.flush();
    expect(store.writes[1]).toEqual(new Map([[0, null]]));
  });

  it("keeps blocks dirty when the transaction fails, and tries again", async () => {
    const timers = manualTimers();
    const store = recordingStore();
    const disk = new GuestDisk({ size: SIZE, blockBytes: BLOCK, store, ...timers });
    const onflush = vi.fn();
    disk.onflush = onflush;
    store.fail = true;
    disk.write(0, bytes(1));
    const result = await disk.flush();
    expect(result.ok).toBe(false);
    expect(onflush).toHaveBeenLastCalledWith(result);
    expect(disk.pendingBlocks).toBe(1);
    // The retry is on the timer.
    expect(timers.count).toBe(1);

    store.fail = false;
    await timers.fire();
    expect(store.writes).toHaveLength(2);
    expect(disk.pendingBlocks).toBe(0);
    expect(onflush).toHaveBeenLastCalledWith({ ok: true, blocks: 1 });
  });

  it("keeps a block dirty if it's written again while its flush is in flight", async () => {
    const store = recordingStore();
    const disk = new GuestDisk({ size: SIZE, blockBytes: BLOCK, store });
    let release!: () => void;
    store.hold = new Promise((r) => (release = r));
    disk.write(0, bytes(1));
    const first = disk.flush();
    await Promise.resolve();
    disk.write(0, bytes(2));
    // A second flush waits for the first rather than overlapping it.
    const second = disk.flush();
    release();
    store.hold = undefined;
    await first;
    expect(disk.pendingBlocks).toBe(1);
    await second;
    expect(disk.pendingBlocks).toBe(0);
    expect(store.writes.map((w) => w.get(0)![0])).toEqual([1, 2]);
  });

  it("stops writing once detached, and says why", async () => {
    const timers = manualTimers();
    const store = recordingStore();
    const disk = new GuestDisk({ size: SIZE, blockBytes: BLOCK, store, ...timers });
    const onstorelost = vi.fn();
    disk.onstorelost = onstorelost;
    disk.write(0, bytes(1));
    disk.detach("gone");
    expect(store.closed).toBe(true);
    expect(onstorelost).toHaveBeenCalledWith("gone");
    expect(disk.persistent).toBe(false);
    expect(timers.count).toBe(0);
    await disk.flush();
    expect(store.writes).toEqual([]);
    // Still a working disk, in memory.
    expect(disk.read(0, 1)).toEqual(bytes(1));
  });
});

describe("openBlockStore", () => {
  it("stores flushed blocks so that a reload reads them back", async () => {
    const indexedDB = new IDBFactory();
    const first = await openBlockStore({ meta, indexedDB });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.blocks.size).toBe(0);
    const disk = new GuestDisk({ size: SIZE, blockBytes: BLOCK, blocks: first.blocks, store: first.store });
    disk.write(BLOCK - 2, bytes(7, 8, 9, 10));
    disk.write(6 * BLOCK, filled(BLOCK, 0xab));
    expect(await disk.flush()).toEqual({ ok: true, blocks: 3 });
    disk.detach();

    const again = await openBlockStore({ meta, indexedDB });
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect([...again.blocks.keys()].sort()).toEqual([0, 1, 6]);
    const reloaded = new GuestDisk({ size: SIZE, blockBytes: BLOCK, blocks: again.blocks, store: again.store });
    expect(reloaded.read(BLOCK - 2, 4)).toEqual(bytes(7, 8, 9, 10));
    expect(reloaded.read(6 * BLOCK, BLOCK)).toEqual(filled(BLOCK, 0xab));
    expect(reloaded.read(2 * BLOCK, 4)).toEqual(bytes(0, 0, 0, 0));
    reloaded.detach();
  });

  it("deletes blocks that went back to zeros from the database", async () => {
    const indexedDB = new IDBFactory();
    const first = await openBlockStore({ meta, indexedDB });
    if (!first.ok) throw new Error(first.reason);
    const disk = new GuestDisk({ size: SIZE, blockBytes: BLOCK, store: first.store });
    disk.write(0, bytes(1));
    await disk.flush();
    disk.write(0, bytes(0));
    await disk.flush();
    disk.detach();
    const again = await openBlockStore({ meta, indexedDB });
    if (!again.ok) throw new Error(again.reason);
    expect(again.blocks.size).toBe(0);
    again.store.close();
  });

  it.each([
    ["format version", { formatVersion: DISK_FORMAT_VERSION + 1 }],
    ["disk size", { diskBytes: 2 * SIZE }],
    ["block size", { blockBytes: 2 * BLOCK }],
  ])("refuses a stored disk with another %s, and leaves it alone", async (_, change) => {
    const indexedDB = new IDBFactory();
    const first = await openBlockStore({ meta, indexedDB });
    if (!first.ok) throw new Error(first.reason);
    await first.store.write(new Map([[0, filled(BLOCK, 1)]]));
    first.store.close();

    const other = await openBlockStore({ meta: { ...meta, ...change }, indexedDB });
    expect(other).toMatchObject({ ok: false, kind: "mismatch" });
    // Still there for a page that can use it.
    const same = await openBlockStore({ meta, indexedDB });
    expect(same.ok && same.blocks.size).toBe(1);
    if (same.ok) same.store.close();
  });

  it("gives up on an open() that never settles, and closes it if it opens later", async () => {
    let request: { onsuccess?: () => void; result?: unknown } = {};
    const close = vi.fn();
    const hanging = {
      open: () => (request = {}),
    } as unknown as IDBFactory;
    const result = await openBlockStore({ meta, indexedDB: hanging, timeoutMs: 20 });
    expect(result).toEqual({ ok: false, kind: "timeout", reason: "IndexedDB didn't open within 0.02 s" });
    request.result = { close };
    request.onsuccess?.();
    expect(close).toHaveBeenCalledOnce();
  });

  it("reports an open() that throws, as in some private modes", async () => {
    const broken = {
      open: () => {
        throw new DOMException("denied", "SecurityError");
      },
    } as unknown as IDBFactory;
    expect(await openBlockStore({ meta, indexedDB: broken })).toEqual({
      ok: false,
      kind: "unavailable",
      reason: "IndexedDB is unavailable (SecurityError: denied)",
    });
  });

  it("lets another tab delete the database, and says the store is gone", async () => {
    const indexedDB = new IDBFactory();
    const onClosed = vi.fn();
    const opened = await openBlockStore({ meta, indexedDB, onClosed });
    if (!opened.ok) throw new Error(opened.reason);
    await deleteDiskDatabase({ indexedDB, timeoutMs: 1000 });
    expect(onClosed).toHaveBeenCalledWith("the disk's database was upgraded or deleted from another tab");
    await expect(opened.store.write(new Map([[0, filled(BLOCK, 1)]]))).rejects.toThrow(/closed/);
  });
});

describe("attachDisk", () => {
  const size = 4 * DISK_BLOCK_BYTES;

  it("gives the first tab a stored disk", async () => {
    const indexedDB = new IDBFactory();
    const attached = await attachDisk({ size, indexedDB, locks: fakeLocks() });
    expect(attached).toMatchObject({ canReset: true });
    expect(attached.reason).toBeUndefined();
    expect(attached.disk.persistent).toBe(true);
    expect(attached.disk.size).toBe(size);
    attached.disk.detach();
  });

  it("gives a second tab a memory-only disk, and says why", async () => {
    const indexedDB = new IDBFactory();
    const locks = fakeLocks();
    const first = await attachDisk({ size, indexedDB, locks });
    const second = await attachDisk({ size, indexedDB, locks });
    expect(first.disk.persistent).toBe(true);
    expect(second.disk.persistent).toBe(false);
    expect(second).toMatchObject({ reason: "the disk is in use in another tab", canReset: false });
    // The same machine either way.
    expect(second.disk.size).toBe(size);
    first.disk.detach();
  });

  it("keeps a second tab off the disk with the real Web Locks API", async () => {
    const indexedDB = new IDBFactory();
    const lockName = `strata-disk-test-${Math.random()}`;
    const first = await attachDisk({ size, indexedDB, lockName });
    const second = await attachDisk({ size, indexedDB, lockName });
    expect([first.disk.persistent, second.disk.persistent]).toEqual([true, false]);
    first.disk.detach();
  });

  it("falls back to memory when IndexedDB hangs", async () => {
    const hanging = { open: () => ({}) } as unknown as IDBFactory;
    const attached = await attachDisk({ size, indexedDB: hanging, locks: fakeLocks(), timeoutMs: 20 });
    expect(attached.disk.persistent).toBe(false);
    expect(attached).toMatchObject({ reason: "IndexedDB didn't open within 0.02 s", canReset: true });
  });

  it("falls back to memory without IndexedDB or Web Locks", async () => {
    const noIdb = await attachDisk({ size, indexedDB: undefined as unknown as IDBFactory, locks: fakeLocks() });
    expect(noIdb).toMatchObject({ reason: "IndexedDB is unavailable" });
    const noLocks = await attachDisk({ size, indexedDB: new IDBFactory(), locks: null });
    expect(noLocks.disk.persistent).toBe(false);
    expect(noLocks).toMatchObject({
      reason: "this browser can't keep two tabs from using the disk at once",
      canReset: false,
    });
  });

  it("refuses a stored disk of another size and suggests a reset", async () => {
    const indexedDB = new IDBFactory();
    const locks = fakeLocks();
    const first = await attachDisk({ size, indexedDB, locks });
    first.disk.write(0, bytes(1));
    await first.disk.flush();
    first.disk.detach();
    // The lock is still held by `first` in this fake; use another lock name.
    const bigger = await attachDisk({ size: 2 * size, indexedDB, locks, lockName: "other" });
    expect(bigger.disk.persistent).toBe(false);
    expect(bigger.reason).toMatch(/^the stored disk has diskBytes 262144, this page needs 524288; reset the disk/);
    expect(bigger.canReset).toBe(true);
  });

  it("starts empty after the database is deleted", async () => {
    const indexedDB = new IDBFactory();
    const first = await attachDisk({ size, indexedDB, locks: fakeLocks() });
    first.disk.write(0, bytes(1));
    await first.disk.flush();
    first.disk.detach();
    await deleteDiskDatabase({ indexedDB });
    const after = await attachDisk({ size, indexedDB, locks: fakeLocks() });
    expect(after.disk.storedBytes).toBe(0);
    after.disk.detach();
  });
});
