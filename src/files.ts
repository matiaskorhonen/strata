// File transfers with the guest's strata-files service (images/debian/files/),
// over a virtio console port. The frames are listed at the top of that script;
// docs/files.md explains the design.
//
// The Node build script loads this module directly, so it imports nothing (no
// path aliases or Vite-only modules).

/** The virtio console port strata-files has open: /dev/virtio-ports/virtio-1 in the guest. */
export const FILES_PORT = 1;

/** The parts of a V86 instance used here that v86's types leave out, or only have for port 0. */
interface ConsoleEmulator {
  add_listener(event: string, listener: (data: Uint8Array) => void): void;
  bus: { send(event: string, data: Uint8Array): void };
  v86?: { cpu?: { devices?: { virtio_console?: { SendEvent?: SendEvent } } } };
}
type SendEvent = (port: number, event: number, value: number) => void;

/** VIRTIO_CONSOLE_CONSOLE_PORT: "this port is a console". */
const CONSOLE_PORT_EVENT = 4;

/**
 * Stops v86 from calling every port of its virtio console a console. Linux
 * makes a tty (/dev/hvcN) of a console port and refuses to open it as a plain
 * port, and v86 says so of all four. Ports 1 to 3 become plain, binary-safe
 * ports instead. The guest asks while it boots, so call this on
 * "emulator-loaded"; a restored guest remembers. Returns whether it could:
 * this reaches into v86, whose version is pinned.
 */
export function plainConsolePorts(emulator: unknown): boolean {
  const device = (emulator as ConsoleEmulator).v86?.cpu?.devices?.virtio_console;
  const send = device?.SendEvent;
  if (!device || typeof send !== "function") return false;
  device.SendEvent = (port, event, value) => {
    if (event === CONSOLE_PORT_EVENT && port !== 0) return;
    send.call(device, port, event, value);
  };
  return true;
}

/** Connects a FileChannel to the emulator's port. */
export function attachFileChannel(emulator: unknown, options: Omit<FileChannelOptions, "send"> = {}): FileChannel {
  const { bus } = emulator as ConsoleEmulator;
  const channel = new FileChannel({
    ...options,
    send: (frame) => bus.send(`virtio-console${FILES_PORT}-input-bytes`, frame),
  });
  (emulator as ConsoleEmulator).add_listener(`virtio-console${FILES_PORT}-output-bytes`, (bytes) => channel.push(bytes));
  return channel;
}

const HEADER = 9;
/** The size of the receive buffers Linux posts. v86 cuts off a message that's longer. */
export const MAX_FRAME = 4096;
const MAX_DATA = MAX_FRAME - HEADER;
/**
 * The most frames to have unacknowledged. Linux posts 16 buffers, each frame
 * takes one whatever its size, and v86 drops a frame there's no buffer for.
 */
export const WINDOW = 12;
/** More than strata-files puts in a frame. */
const MAX_GUEST_PAYLOAD = 64 * 1024;
/** The guest's IDs (downloads) have the top bit set; ours (uploads) don't. */
const GUEST_ID = 0x80000000;

/** The largest upload: the whole file is read into memory to hash it, and ~/work holds 256 MiB. */
export const MAX_UPLOAD_BYTES = 256 * 2 ** 20;
/** The largest download, which is also kept in memory until it's complete. */
export const MAX_DOWNLOAD_BYTES = 512 * 2 ** 20;

export function encodeFrame(type: string, id: number, payload: Uint8Array = new Uint8Array()): Uint8Array<ArrayBuffer> {
  const frame = new Uint8Array(HEADER + payload.length);
  const view = new DataView(frame.buffer);
  view.setUint32(0, 5 + payload.length, true);
  view.setUint8(4, type.charCodeAt(0));
  view.setUint32(5, id, true);
  frame.set(payload, HEADER);
  return frame;
}

export interface Frame {
  type: string;
  id: number;
  payload: Uint8Array<ArrayBuffer>;
}

/** Splits a stream of bytes, in pieces of any size, into frames. */
export class FrameParser {
  #header = new Uint8Array(HEADER);
  #payload: Uint8Array<ArrayBuffer> | undefined;
  #filled = 0;

  *push(bytes: Uint8Array): Generator<Frame> {
    let offset = 0;
    for (;;) {
      const target = this.#payload ?? this.#header;
      const part = bytes.subarray(offset, offset + target.length - this.#filled);
      target.set(part, this.#filled);
      this.#filled += part.length;
      offset += part.length;
      if (this.#filled < target.length) return;
      this.#filled = 0;
      const view = new DataView(this.#header.buffer);
      if (!this.#payload) {
        const length = view.getUint32(0, true) - 5;
        // Out of step (the service died in the middle of a frame). Writes
        // arrive whole, so drop this one; the next starts a frame.
        if (length < 0 || length > MAX_GUEST_PAYLOAD) return;
        this.#payload = new Uint8Array(length);
      } else {
        const payload = this.#payload;
        this.#payload = undefined;
        yield { type: String.fromCharCode(this.#header[4]), id: view.getUint32(5, true), payload };
      }
    }
  }
}

/**
 * `name` as a file name for the guest: no directories or control characters, and
 * at most 200 bytes, which leaves room for the suffix a taken name gets.
 */
export function guestFileName(name: string): string {
  const base = name.replace(/^.*[/\\]/s, "").replace(/[\x00-\x1f\x7f]/g, "");
  const encoder = new TextEncoder();
  // By code point, so nothing is cut in half.
  const chars = [...base];
  while (encoder.encode(chars.join("")).length > 200) chars.pop();
  const cut = chars.join("");
  return cut === "" || cut === "." || cut === ".." ? "upload" : cut;
}

export interface Progress {
  name: string;
  done: number;
  total: number;
}

export interface FileChannelOptions {
  /** Sends one frame, at most MAX_FRAME bytes, to the guest's port. */
  send(frame: Uint8Array): void;
  /** Saves a file the guest sent. If it throws, the guest's command fails. */
  onDownload?(name: string, data: Blob): void;
  onDownloadProgress?(progress: Progress): void;
  /** A download ended without being saved. */
  onDownloadFailed?(name: string, why: string): void;
  setTimeout?: (cb: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
}

interface Upload {
  resolve(path: string): void;
  reject(error: Error): void;
  failed?: Error;
}

interface Download {
  name: string;
  total: number;
  done: number;
  chunks: Uint8Array<ArrayBuffer>[];
}

const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder();

/** SHA-256 in hex, or undefined outside a secure context, where there's no Web Crypto. */
async function sha256(data: ArrayBuffer): Promise<string | undefined> {
  if (!globalThis.crypto?.subtle) return undefined;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The page's end of the connection. Feed it what the guest sends through push(). */
export class FileChannel {
  #options: FileChannelOptions;
  #parser = new FrameParser();
  #nonce = 0;
  #helloTimer: unknown;
  #connected = false;
  #connecting: { promise: Promise<boolean>; resolve(ok: boolean): void } | undefined;
  #sent = 0;
  #acked = 0;
  // Frames waiting for room in the window, oldest first.
  #queue: Uint8Array[] = [];
  #drained: (() => void)[] = [];
  #nextId = 1;
  #uploads = new Map<number, Upload>();
  #downloads = new Map<number, Download>();

  constructor(options: FileChannelOptions) {
    this.#options = options;
  }

  /** Whether the guest's service has answered. */
  get connected() {
    return this.#connected;
  }

  /**
   * Says hello until strata-files answers, and resolves to whether it did. Only
   * call this if the guest has booted (a restored state): until the driver is
   * up, v86 would read its queues from memory that isn't one. On a cold boot,
   * wait for the service to announce itself, which connects by itself.
   */
  connect({ retryMs = 1000, attempts = 10 } = {}): Promise<boolean> {
    const {
      setTimeout: set = (cb: () => void, ms: number) => globalThis.setTimeout(cb, ms),
      clearTimeout: clear = (handle: unknown) => globalThis.clearTimeout(handle as number),
    } = this.#options;
    if (this.#helloTimer !== undefined) clear(this.#helloTimer);
    this.#connecting?.resolve(false);
    this.#reset("the connection to the guest was restarted");
    this.#nonce = (Math.floor(Math.random() * 0xffffffff) || 1) >>> 0;
    const payload = new Uint8Array(4);
    new DataView(payload.buffer).setUint32(0, this.#nonce, true);

    let resolve!: (ok: boolean) => void;
    const promise = new Promise<boolean>((r) => (resolve = r));
    const finish = (ok: boolean) => {
      if (this.#helloTimer !== undefined) clear(this.#helloTimer);
      this.#helloTimer = undefined;
      this.#connecting = undefined;
      resolve(ok);
    };
    this.#connecting = { promise, resolve: finish };
    let left = attempts;
    const hello = () => {
      if (left-- === 0) return finish(false);
      this.#helloTimer = set(hello, retryMs);
      this.#options.send(encodeFrame("H", 0, payload));
    };
    hello();
    return promise;
  }

  /** Takes bytes from the guest's port. */
  push(bytes: Uint8Array) {
    for (const frame of this.#parser.push(bytes)) this.#handle(frame);
  }

  /** Sends a file to the guest's ~/work and resolves to the path it was stored at. */
  async upload(file: Blob & { name: string }, onProgress?: (progress: Progress) => void): Promise<string> {
    if (!this.#connected) throw new Error("the guest isn't ready for files");
    if (file.size > MAX_UPLOAD_BYTES) throw new Error(`it's larger than ${MAX_UPLOAD_BYTES / 2 ** 20} MiB`);
    const data = await file.arrayBuffer();
    const hash = (await sha256(data)) ?? "";
    if (!this.#connected) throw new Error("the guest isn't ready for files");

    const id = this.#nextId++;
    const name = guestFileName(file.name);
    let upload!: Upload;
    const done = new Promise<string>((resolve, reject) => (upload = { resolve, reject }));
    // It can fail while this is still sending; that's reported below.
    done.catch(() => {});
    this.#uploads.set(id, upload);
    this.#enqueue(encodeFrame("P", id, utf8.encode(`${data.byteLength}\0${name}`)));
    for (let offset = 0; offset < data.byteLength; offset += MAX_DATA) {
      await this.#room();
      if (upload.failed) throw upload.failed;
      const chunk = new Uint8Array(data, offset, Math.min(MAX_DATA, data.byteLength - offset));
      this.#enqueue(encodeFrame("D", id, chunk));
      onProgress?.({ name, done: offset + chunk.length, total: data.byteLength });
    }
    this.#enqueue(encodeFrame("E", id, utf8.encode(hash)));
    return done;
  }

  #handle({ type, id, payload }: Frame) {
    switch (type) {
      case "R": {
        const nonce = payload.length === 4 ? new DataView(payload.buffer).getUint32(0, true) : 0;
        // The service has just started: introduce ourselves, again if need be.
        if (nonce === 0) void this.connect();
        else if (nonce === this.#nonce && this.#connecting) {
          this.#connected = true;
          this.#connecting.resolve(true);
        }
        return;
      }
      case "A":
        if (!this.#connected || payload.length !== 4) return;
        this.#acked = new DataView(payload.buffer).getUint32(0, true);
        this.#pump();
        return;
      case "O":
        this.#uploads.get(id)?.resolve(fromUtf8.decode(payload));
        this.#uploads.delete(id);
        return;
      case "F": {
        const why = fromUtf8.decode(payload);
        if (id < GUEST_ID) this.#failUpload(id, why);
        else this.#dropDownload(id, why);
        return;
      }
      case "S":
        return this.#startDownload(id, payload);
      case "D":
        return this.#downloadData(id, payload);
      case "E":
        void this.#endDownload(id, fromUtf8.decode(payload));
        return;
    }
  }

  #startDownload(id: number, payload: Uint8Array) {
    if (!this.#connected) return;
    const [size, ...rest] = fromUtf8.decode(payload).split("\0");
    const name = guestFileName(rest.join("_"));
    const total = Number(size);
    this.#downloads.set(id, { name, total, done: 0, chunks: [] });
    if (!(total <= MAX_DOWNLOAD_BYTES)) {
      this.#refuse(id, `it's larger than ${MAX_DOWNLOAD_BYTES / 2 ** 20} MiB`);
      return;
    }
    this.#options.onDownloadProgress?.({ name, done: 0, total });
  }

  #downloadData(id: number, payload: Uint8Array<ArrayBuffer>) {
    const download = this.#downloads.get(id);
    if (!download) return;
    download.chunks.push(payload);
    download.done += payload.length;
    if (download.done > download.total) return this.#refuse(id, "more data than it said");
    this.#options.onDownloadProgress?.(download);
  }

  async #endDownload(id: number, want: string) {
    const download = this.#downloads.get(id);
    if (!download) return;
    const blob = new Blob(download.chunks, { type: "application/octet-stream" });
    try {
      if (download.done !== download.total) throw new Error(`got ${download.done} bytes of ${download.total}`);
      const got = await sha256(await blob.arrayBuffer());
      // Cancelled, or the guest started over, while this was hashing.
      if (this.#downloads.get(id) !== download) return;
      if (got !== undefined && got !== want) throw new Error("the checksum does not match");
      this.#options.onDownload?.(download.name, blob);
    } catch (error) {
      if (this.#downloads.get(id) === download) this.#refuse(id, error instanceof Error ? error.message : String(error));
      return;
    }
    this.#downloads.delete(id);
    this.#enqueue(encodeFrame("K", id));
  }

  /** Gives up on a download and tells the guest why. */
  #refuse(id: number, why: string) {
    this.#enqueue(encodeFrame("X", id, utf8.encode(why)));
    this.#dropDownload(id, why);
  }

  #dropDownload(id: number, why: string) {
    const download = this.#downloads.get(id);
    if (!download) return;
    this.#downloads.delete(id);
    this.#options.onDownloadFailed?.(download.name, why);
  }

  #failUpload(id: number, why: string) {
    const upload = this.#uploads.get(id);
    if (!upload) return;
    this.#uploads.delete(id);
    upload.failed = new Error(why);
    upload.reject(upload.failed);
  }

  /** Forgets everything in flight, as the guest does on a hello. */
  #reset(why: string) {
    this.#connected = false;
    this.#sent = 0;
    this.#acked = 0;
    this.#queue = [];
    for (const id of [...this.#uploads.keys()]) this.#failUpload(id, why);
    for (const id of [...this.#downloads.keys()]) this.#dropDownload(id, why);
    // Uploads waiting for room see that they've failed.
    for (const wake of this.#drained.splice(0)) wake();
  }

  #enqueue(frame: Uint8Array) {
    this.#queue.push(frame);
    this.#pump();
  }

  #pump() {
    // The guest counts modulo 2^32, as does this.
    while (this.#queue.length > 0 && ((this.#sent - this.#acked) >>> 0) < WINDOW) {
      this.#sent = (this.#sent + 1) >>> 0;
      this.#options.send(this.#queue.shift()!);
    }
    if (this.#queue.length === 0) for (const wake of this.#drained.splice(0)) wake();
  }

  /** Resolves once nothing is queued, so an upload is framed only as fast as it's sent. */
  #room(): Promise<void> {
    if (this.#queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.#drained.push(resolve));
  }
}
