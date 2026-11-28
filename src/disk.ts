// The guest's persistent disk: v86's `hda`, a raw ext4 disk with no partition
// table that the guest mounts at DISK_MOUNT once the page sends `disk up`.
//
// GuestDisk is the buffer v86 reads and writes. It keeps the whole disk in
// memory as fixed-size blocks (missing blocks read as zeros) and writes
// changed blocks behind to an IndexedDB object store, keyed by block index,
// so they're there on the next visit. Without IndexedDB, or when another tab
// has the disk, it's the same disk backed only by memory, so the machine
// still matches the saved state.
//
// This module has no imports so the Node build script can load it directly:
// the state builder attaches a memory-only GuestDisk of the same size.

/** Bumped whenever the stored layout changes; a stored disk with another version is refused. */
export const DISK_FORMAT_VERSION = 1;
export const DISK_BLOCK_BYTES = 64 * 1024;
export const DISK_DB_NAME = "strata-disk";
/** The IndexedDB schema (object stores), not the disk format. */
const DB_VERSION = 1;
const BLOCKS = "blocks";
const META = "meta";
const META_KEY = "disk";
/** The Web Lock that keeps a second tab off the disk. */
export const DISK_LOCK_NAME = "strata-disk";
/** Where the guest mounts the disk; strata-control has the same path. */
export const DISK_MOUNT = "/root/work";

/** What a stored disk was made for, kept in the `meta` store and checked on open. */
export interface DiskMeta {
  formatVersion: number;
  diskBytes: number;
  blockBytes: number;
}

/** Where GuestDisk writes its changed blocks. */
export interface BlockStore {
  /**
   * Stores every block in `changes` (null deletes it, for a block that's all
   * zeros again) in one transaction, and resolves once it has committed.
   */
  write(changes: Map<number, Uint8Array | null>): Promise<void>;
  close(): void;
}

export interface GuestDiskOptions {
  /** The disk's size in bytes, a multiple of blockBytes. */
  size: number;
  blockBytes?: number;
  /** Blocks already stored, by index, each blockBytes long. */
  blocks?: Map<number, Uint8Array>;
  /** Where to write changed blocks; without one the disk is memory-only. */
  store?: BlockStore;
  /** How long after a write to flush it. */
  flushDelayMs?: number;
  /** How long to wait before trying again after a flush fails. */
  retryMs?: number;
  setTimeout?: (cb: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
}

export type FlushResult = { ok: true; blocks: number } | { ok: false; error: unknown };

function isZero(bytes: Uint8Array): boolean {
  // Blocks and sector writes are word-aligned; anything else goes byte by byte.
  if (bytes.byteOffset % 4 === 0 && bytes.byteLength % 4 === 0) {
    const words = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 2);
    for (let i = 0; i < words.length; i++) if (words[i] !== 0) return false;
    return true;
  }
  for (let i = 0; i < bytes.length; i++) if (bytes[i] !== 0) return false;
  return true;
}

/**
 * A disk for v86's `hda`. v86 treats any object with `get`, `set` and `load`
 * as a ready buffer: `load()` sets `byteLength` and calls `onload`, and IDE
 * then calls `get`, `set`, `get_from_cache` (the first sector, for the
 * geometry) and `get_and_cache` (before a cold boot).
 *
 * Writes go to memory and are acknowledged at once; the guest's flushes never
 * reach the buffer (v86's FLUSH CACHE only raises an IRQ), so changed blocks
 * are written to the store flushDelayMs later, and on flush(). A block stays
 * dirty until the transaction that stores it has committed.
 *
 * The disk's contents stay out of saved states: get_state() saves nothing and
 * set_state() ignores what it's given, so restoring the page's snapshot
 * never replaces what the user has stored.
 */
export class GuestDisk {
  /** Set by load(), as v86 expects. */
  byteLength = 0;
  onload?: (event: object) => void;
  onprogress?: (event: object) => void;
  /** Called after every flush attempt. */
  onflush?: (result: FlushResult) => void;
  /** Called once if the store goes away (see detach()), with why. */
  onstorelost?: (reason: string) => void;

  readonly size: number;
  readonly blockBytes: number;
  private readonly blocks: Map<number, Uint8Array>;
  private store: BlockStore | undefined;
  /** Dirty blocks, with a count that changes on every write to them. */
  private readonly dirty = new Map<number, number>();
  private generation = 0;
  private flushing: Promise<void> | undefined;
  private timer: unknown;
  private readonly flushDelayMs: number;
  private readonly retryMs: number;
  private readonly set_timeout: (cb: () => void, ms: number) => unknown;
  private readonly clear_timeout: (handle: unknown) => void;

  constructor({
    size,
    blockBytes = DISK_BLOCK_BYTES,
    blocks = new Map(),
    store,
    flushDelayMs = 1000,
    retryMs = 5000,
    setTimeout: set = (cb, ms) => globalThis.setTimeout(cb, ms),
    clearTimeout: clear = (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
  }: GuestDiskOptions) {
    if (!Number.isSafeInteger(size) || size <= 0 || size % blockBytes !== 0 || blockBytes % 512 !== 0) {
      throw new RangeError(`disk size ${size} is not a positive multiple of the block size ${blockBytes}`);
    }
    this.size = size;
    this.blockBytes = blockBytes;
    this.blocks = blocks;
    this.store = store;
    this.flushDelayMs = flushDelayMs;
    this.retryMs = retryMs;
    this.set_timeout = set;
    this.clear_timeout = clear;
  }

  /** Whether changes are being written to a store. */
  get persistent(): boolean {
    return this.store !== undefined;
  }

  /** Bytes held in non-zero blocks: what the disk takes up in the store. */
  get storedBytes(): number {
    return this.blocks.size * this.blockBytes;
  }

  /** Blocks changed since they were last stored. */
  get pendingBlocks(): number {
    return this.dirty.size;
  }

  load(): void {
    this.byteLength = this.size;
    this.onload?.({});
  }

  private check(start: number, len: number) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(len) || start < 0 || len < 0 || start + len > this.size) {
      throw new RangeError(`disk access outside the disk: ${start}+${len} of ${this.size}`);
    }
  }

  /** Copies `len` bytes from `start` into a new array. */
  read(start: number, len: number): Uint8Array {
    this.check(start, len);
    const out = new Uint8Array(len);
    let pos = start;
    while (pos < start + len) {
      const index = Math.floor(pos / this.blockBytes);
      const offset = pos - index * this.blockBytes;
      const n = Math.min(this.blockBytes - offset, start + len - pos);
      const block = this.blocks.get(index);
      if (block) out.set(block.subarray(offset, offset + n), pos - start);
      pos += n;
    }
    return out;
  }

  /** Writes `data` at `start` and marks the blocks it touches dirty. */
  write(start: number, data: Uint8Array): void {
    this.check(start, data.length);
    let pos = start;
    const end = start + data.length;
    while (pos < end) {
      const index = Math.floor(pos / this.blockBytes);
      const offset = pos - index * this.blockBytes;
      const n = Math.min(this.blockBytes - offset, end - pos);
      const chunk = data.subarray(pos - start, pos - start + n);
      let block = this.blocks.get(index);
      if (!block) {
        // Writing zeros to a block that's all zeros changes nothing.
        if (isZero(chunk)) {
          pos += n;
          continue;
        }
        block = new Uint8Array(this.blockBytes);
        this.blocks.set(index, block);
      }
      block.set(chunk, offset);
      // Keep the disk sparse: mkfs and ext4's lazy init write a lot of zeros.
      if (isZero(block)) this.blocks.delete(index);
      if (this.store) this.dirty.set(index, ++this.generation);
      pos += n;
    }
    if (this.dirty.size > 0) this.schedule(this.flushDelayMs);
  }

  // v86's buffer interface.
  get(start: number, len: number, fn: (data: Uint8Array) => void): void {
    fn(this.read(start, len));
  }
  set(start: number, data: Uint8Array, fn: () => void): void {
    this.write(start, data);
    fn();
  }
  get_from_cache(start: number, len: number): Uint8Array {
    return this.read(start, len);
  }
  get_and_cache(start: number, len: number, fn: (data: Uint8Array) => void): void {
    this.get(start, len, fn);
  }
  get_buffer(fn: (buffer?: ArrayBuffer) => void): void {
    fn(undefined);
  }
  get_state(): unknown[] {
    return [];
  }
  set_state(_state: unknown): void {
    // The stored disk is the truth, not whatever the snapshot had.
  }

  private schedule(ms: number) {
    if (this.timer !== undefined || !this.store) return;
    this.timer = this.set_timeout(() => {
      this.timer = undefined;
      void this.flush();
    }, ms);
  }

  /**
   * Writes every dirty block to the store in one transaction, after any flush
   * already under way, and resolves once it has committed (or failed; the
   * blocks then stay dirty and are tried again retryMs later).
   */
  async flush(): Promise<FlushResult> {
    while (this.flushing) await this.flushing;
    const store = this.store;
    if (!store || this.dirty.size === 0) return { ok: true, blocks: 0 };
    if (this.timer !== undefined) {
      this.clear_timeout(this.timer);
      this.timer = undefined;
    }
    const batch = new Map(this.dirty);
    const changes = new Map<number, Uint8Array | null>();
    // IndexedDB copies each value when it's put, so later writes to a block
    // don't change what this transaction stores.
    for (const index of batch.keys()) changes.set(index, this.blocks.get(index) ?? null);
    let result: FlushResult;
    let done!: () => void;
    this.flushing = new Promise((r) => (done = r));
    try {
      await store.write(changes);
      // Only blocks that weren't written to again while this was in flight.
      for (const [index, generation] of batch) {
        if (this.dirty.get(index) === generation) this.dirty.delete(index);
      }
      result = { ok: true, blocks: batch.size };
    } catch (error) {
      result = { ok: false, error };
    } finally {
      this.flushing = undefined;
      done();
    }
    if (this.dirty.size > 0) this.schedule(result.ok ? this.flushDelayMs : this.retryMs);
    this.onflush?.(result);
    return result;
  }

  /**
   * Stops writing to the store and closes it; from then on the disk is
   * memory-only. With `reason`, reports it through onstorelost.
   */
  detach(reason?: string): void {
    const store = this.store;
    if (!store) return;
    this.store = undefined;
    if (this.timer !== undefined) {
      this.clear_timeout(this.timer);
      this.timer = undefined;
    }
    store.close();
    if (reason !== undefined) this.onstorelost?.(reason);
  }
}

/** Why a stored disk couldn't be opened. */
export type DiskOpenFailure = {
  ok: false;
  /** `mismatch`: there is a disk, but not one this page can use (resetting it would help). */
  kind: "unavailable" | "timeout" | "mismatch" | "error";
  reason: string;
};

export type DiskOpenResult = { ok: true; store: BlockStore; blocks: Map<number, Uint8Array> } | DiskOpenFailure;

export interface OpenStoreOptions {
  meta: DiskMeta;
  indexedDB?: IDBFactory;
  name?: string;
  /** How long to wait for `indexedDB.open()`, which can hang instead of failing. */
  timeoutMs?: number;
  /** Called if the database is closed under the store (another tab upgrading or deleting it). */
  onClosed?: (reason: string) => void;
  setTimeout?: (cb: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
}

function describe(error: unknown): string {
  if (error && typeof error === "object" && "name" in error) {
    const { name, message } = error as { name: string; message?: string };
    return message ? `${name}: ${message}` : name;
  }
  return String(error);
}

/** Resolves when `tx` commits, rejects if it aborts or fails. */
function committed(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new DOMException("transaction aborted", "AbortError"));
    tx.onerror = (event) => {
      // Let the transaction abort and report it once, from onabort.
      event.preventDefault?.();
      try {
        tx.abort();
      } catch {
        // Already finished.
      }
    };
  });
}

function openDatabase(
  idb: IDBFactory,
  name: string,
  timeoutMs: number,
  set: (cb: () => void, ms: number) => unknown,
  clear: (handle: unknown) => void,
): Promise<IDBDatabase | DiskOpenFailure> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: IDBDatabase | DiskOpenFailure) => {
      if (settled) return;
      settled = true;
      clear(timer);
      resolve(result);
    };
    const timer = set(
      () => finish({ ok: false, kind: "timeout", reason: `IndexedDB didn't open within ${timeoutMs / 1000} s` }),
      timeoutMs,
    );
    let request: IDBOpenDBRequest;
    try {
      request = idb.open(name, DB_VERSION);
    } catch (error) {
      finish({ ok: false, kind: "unavailable", reason: `IndexedDB is unavailable (${describe(error)})` });
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(BLOCKS)) db.createObjectStore(BLOCKS);
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META);
    };
    request.onsuccess = () => {
      const db = request.result;
      // Too late: the page has gone on without it.
      if (settled) db.close();
      else finish(db);
    };
    request.onerror = (event) => {
      event.preventDefault?.();
      finish({ ok: false, kind: "unavailable", reason: `IndexedDB is unavailable (${describe(request.error)})` });
    };
    // Another tab has the database open at an older schema version and
    // hasn't closed it yet. Keep waiting; the timeout covers it for good.
    request.onblocked = () => {};
  });
}

function asBlock(value: unknown, blockBytes: number): Uint8Array | undefined {
  const bytes =
    value instanceof ArrayBuffer
      ? new Uint8Array(value)
      : ArrayBuffer.isView(value)
        ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
        : undefined;
  if (!bytes || bytes.byteLength !== blockBytes) return undefined;
  // Own the buffer, aligned, as GuestDisk expects.
  return bytes.byteOffset === 0 && bytes.buffer.byteLength === blockBytes ? bytes : bytes.slice();
}

/**
 * Opens the disk's IndexedDB database and reads every stored block. A new
 * database gets `meta` written into it; an existing one must have been made
 * for the same format, disk size and block size, or it's refused (and left
 * alone, so resetting is the user's call).
 */
export async function openBlockStore({
  meta,
  indexedDB: idb = globalThis.indexedDB,
  name = DISK_DB_NAME,
  timeoutMs = 5000,
  onClosed,
  setTimeout: set = (cb, ms) => globalThis.setTimeout(cb, ms),
  clearTimeout: clear = (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
}: OpenStoreOptions): Promise<DiskOpenResult> {
  if (!idb) return { ok: false, kind: "unavailable", reason: "IndexedDB is unavailable" };
  const opened = await openDatabase(idb, name, timeoutMs, set, clear);
  if ("ok" in opened) return opened;
  const db = opened;

  let closed = false;
  const lost = (reason: string) => {
    if (closed) return;
    closed = true;
    db.close();
    onClosed?.(reason);
  };
  // A newer page in another tab wants to upgrade the schema, or the disk is
  // being deleted: let it, rather than block it.
  db.onversionchange = () => lost("the disk's database was upgraded or deleted from another tab");
  // The browser closed it (storage cleared, or an I/O error).
  db.onclose = () => lost("the browser closed the disk's database");

  const fail = (kind: DiskOpenFailure["kind"], reason: string): DiskOpenFailure => {
    closed = true;
    db.close();
    return { ok: false, kind, reason };
  };

  let stored: unknown;
  let keys: IDBValidKey[] = [];
  let values: unknown[] = [];
  try {
    const tx = db.transaction([META, BLOCKS], "readwrite");
    const done = committed(tx);
    const metaStore = tx.objectStore(META);
    const metaRequest = metaStore.get(META_KEY);
    metaRequest.onsuccess = () => {
      stored = metaRequest.result;
      if (stored === undefined) metaStore.put(meta, META_KEY);
    };
    const blocks = tx.objectStore(BLOCKS);
    const keysRequest = blocks.getAllKeys();
    const valuesRequest = blocks.getAll();
    keysRequest.onsuccess = () => (keys = keysRequest.result);
    valuesRequest.onsuccess = () => (values = valuesRequest.result);
    await done;
  } catch (error) {
    return fail("error", `couldn't read the disk (${describe(error)})`);
  }

  if (stored !== undefined) {
    const s = stored as Partial<DiskMeta>;
    for (const field of ["formatVersion", "diskBytes", "blockBytes"] as const) {
      if (s?.[field] !== meta[field]) {
        return fail(
          "mismatch",
          `the stored disk has ${field} ${JSON.stringify(s?.[field])}, this page needs ${JSON.stringify(meta[field])}`,
        );
      }
    }
  }
  const count = meta.diskBytes / meta.blockBytes;
  const blocks = new Map<number, Uint8Array>();
  for (let i = 0; i < keys.length; i++) {
    const index = keys[i];
    const block = asBlock(values[i], meta.blockBytes);
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= count || !block) {
      return fail("mismatch", `the stored disk is damaged (block ${JSON.stringify(index)})`);
    }
    blocks.set(index, block);
  }

  const store: BlockStore = {
    async write(changes) {
      if (closed) throw new DOMException("the disk's database is closed", "InvalidStateError");
      // Strict: committed means on disk, not just handed to the OS.
      const tx = db.transaction(BLOCKS, "readwrite", { durability: "strict" });
      const done = committed(tx);
      const objects = tx.objectStore(BLOCKS);
      for (const [index, block] of changes) {
        if (block) objects.put(block, index);
        else objects.delete(index);
      }
      await done;
    },
    close() {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
  return { ok: true, store, blocks };
}

/**
 * Deletes the disk's database. Resolves once it's gone, or rejects if it
 * can't be deleted or another connection keeps it open past `timeoutMs`.
 */
export function deleteDiskDatabase({
  indexedDB: idb = globalThis.indexedDB,
  name = DISK_DB_NAME,
  timeoutMs = 10_000,
}: { indexedDB?: IDBFactory; name?: string; timeoutMs?: number } = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!idb) return reject(new Error("IndexedDB is unavailable"));
    const timer = globalThis.setTimeout(() => reject(new Error("another tab is keeping the disk open")), timeoutMs);
    const request = idb.deleteDatabase(name);
    request.onsuccess = () => {
      globalThis.clearTimeout(timer);
      resolve();
    };
    request.onerror = () => {
      globalThis.clearTimeout(timer);
      reject(request.error ?? new Error("couldn't delete the disk"));
    };
  });
}

/** The subset of `navigator.locks` used here. */
export interface LockManagerLike {
  request(
    name: string,
    options: { ifAvailable: boolean },
    callback: (lock: unknown) => Promise<void> | void,
  ): Promise<unknown>;
}

/**
 * Takes the Web Lock `name` if no other tab holds it, and keeps it until the
 * returned function is called or the page goes away. Undefined if another
 * tab has it.
 */
export function tryLock(locks: LockManagerLike, name = DISK_LOCK_NAME): Promise<(() => void) | undefined> {
  return new Promise((resolve, reject) => {
    locks
      .request(name, { ifAvailable: true }, (lock) => {
        if (!lock) {
          resolve(undefined);
          return;
        }
        return new Promise<void>((release) => resolve(() => release()));
      })
      .catch(reject);
  });
}

export interface AttachedDisk {
  disk: GuestDisk;
  /**
   * Why the disk is memory-only, when it is. Stays as it was at open time: a
   * store lost later is reported through the disk's onstorelost.
   */
  reason?: string;
  /** Whether this tab may reset the disk: it holds the lock (whatever else failed). */
  canReset: boolean;
}

export interface AttachOptions {
  size: number;
  /** Defaults to `navigator.locks`; null for none. */
  locks?: LockManagerLike | null;
  indexedDB?: IDBFactory;
  name?: string;
  lockName?: string;
  timeoutMs?: number;
  flushDelayMs?: number;
}

/**
 * The disk the page gives the guest: stored in IndexedDB when this tab can
 * take the disk's lock and open the database, memory-only otherwise, with why.
 */
export async function attachDisk({
  size,
  locks = (globalThis.navigator as { locks?: LockManagerLike } | undefined)?.locks,
  indexedDB: idb = globalThis.indexedDB,
  name = DISK_DB_NAME,
  lockName = DISK_LOCK_NAME,
  timeoutMs,
  flushDelayMs,
}: AttachOptions): Promise<AttachedDisk> {
  const memory = (reason: string, canReset: boolean): AttachedDisk => ({
    disk: new GuestDisk({ size, flushDelayMs }),
    reason,
    canReset,
  });
  // Two tabs writing to one disk would corrupt it, so without locks there's
  // no safe way to share it.
  if (!locks) return memory("this browser can't keep two tabs from using the disk at once", false);
  let held: (() => void) | undefined;
  try {
    held = await tryLock(locks, lockName);
  } catch (error) {
    return memory(`couldn't take the disk's lock (${describe(error)})`, false);
  }
  if (!held) return memory("the disk is in use in another tab", false);

  let disk: GuestDisk | undefined;
  const opened = await openBlockStore({
    meta: { formatVersion: DISK_FORMAT_VERSION, diskBytes: size, blockBytes: DISK_BLOCK_BYTES },
    indexedDB: idb,
    name,
    timeoutMs,
    onClosed: (reason) => disk?.detach(reason),
  });
  if (!opened.ok) {
    // Keep the lock: this tab may still reset the disk, and no other may
    // open it meanwhile.
    return memory(
      opened.kind === "mismatch" ? `${opened.reason}; reset the disk to use it` : opened.reason,
      true,
    );
  }
  disk = new GuestDisk({ size, blocks: opened.blocks, store: opened.store, flushDelayMs });
  return { disk, canReset: true };
}
