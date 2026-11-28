import { describe, expect, it } from "vitest";
import { encodeFrame, FileChannel, type FileChannelOptions, type Frame, FrameParser, guestFileName, MAX_FRAME, plainConsolePorts, WINDOW } from "../../src/files";
import { sha256Hex } from "../../src/state";

const text = (s: string) => new TextEncoder().encode(s);
const u32 = (n: number) => {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, n, true);
  return bytes;
};
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A channel, and the frames it has sent, with a guest that does nothing by itself. */
function setup(options: Omit<FileChannelOptions, "send"> = {}) {
  const sent: Frame[] = [];
  const parser = new FrameParser();
  let largest = 0;
  const channel = new FileChannel({
    ...options,
    send(frame) {
      largest = Math.max(largest, frame.length);
      sent.push(...parser.push(frame));
    },
  });
  const guest = (type: string, id: number, payload?: Uint8Array) => channel.push(encodeFrame(type, id, payload));
  const connect = async () => {
    const done = channel.connect();
    guest("R", 0, sent.at(-1)!.payload);
    expect(await done).toBe(true);
    sent.length = 0;
  };
  return { channel, sent, guest, connect, largest: () => largest };
}

describe("FrameParser", () => {
  it("puts frames back together from pieces of any size", () => {
    const bytes = new Uint8Array([
      ...encodeFrame("A", 0, u32(7)),
      ...encodeFrame("K", 5),
      ...encodeFrame("D", 0x80000001, text("hello")),
    ]);
    for (const piece of [1, 2, 3, 8, 9, 10, bytes.length]) {
      const parser = new FrameParser();
      const frames: Frame[] = [];
      for (let i = 0; i < bytes.length; i += piece) frames.push(...parser.push(bytes.subarray(i, i + piece)));
      expect(frames.map((f) => [f.type, f.id, f.payload.length])).toEqual([["A", 0, 4], ["K", 5, 0], ["D", 0x80000001, 5]]);
    }
  });

  it("drops bytes that can't be a frame", () => {
    const parser = new FrameParser();
    expect([...parser.push(text("not a frame, but long enough"))]).toEqual([]);
    expect([...parser.push(encodeFrame("K", 1))]).toHaveLength(1);
  });
});

describe("guestFileName", () => {
  it("keeps the last part, without control characters", () => {
    expect(guestFileName("a b.rb")).toBe("a b.rb");
    expect(guestFileName("../../etc/passwd")).toBe("passwd");
    expect(guestFileName("C:\\x\\y.txt")).toBe("y.txt");
    expect(guestFileName("a\nb\x1b[m\0.txt")).toBe("ab[m.txt");
    for (const name of ["", ".", "..", "x/", "\n"]) expect(guestFileName(name)).toBe("upload");
  });

  it("cuts long names between characters", () => {
    expect(guestFileName("ä".repeat(300))).toBe("ä".repeat(100));
    expect(guestFileName("😀".repeat(300))).toBe("😀".repeat(50));
  });
});

describe("plainConsolePorts", () => {
  it("leaves only port 0 a console", () => {
    const events: number[][] = [];
    const virtio_console = { SendEvent: (...args: number[]) => void events.push(args) };
    expect(plainConsolePorts({ v86: { cpu: { devices: { virtio_console } } } })).toBe(true);
    for (const port of [0, 1]) for (const event of [4, 6]) virtio_console.SendEvent(port, event, 1);
    expect(events).toEqual([[0, 4, 1], [0, 6, 1], [1, 6, 1]]);
  });

  it("says so when v86 isn't as expected", () => {
    expect(plainConsolePorts({ v86: { cpu: { devices: {} } } })).toBe(false);
  });
});

describe("FileChannel", () => {
  it("says hello until it's answered, and gives up in the end", async () => {
    const timers: (() => void)[] = [];
    const { channel, sent } = setup({ setTimeout: (cb) => timers.push(cb), clearTimeout: () => {} });
    const done = channel.connect({ attempts: 3 });
    while (timers.length) timers.shift()!();
    expect(await done).toBe(false);
    expect(sent.map((f) => f.type)).toEqual(["H", "H", "H"]);
    expect(channel.connected).toBe(false);
  });

  it("ignores an answer to another hello", async () => {
    const { channel, sent, guest } = setup();
    const done = channel.connect();
    guest("R", 0, u32(new DataView(sent[0].payload.buffer).getUint32(0, true) ^ 1));
    expect(channel.connected).toBe(false);
    guest("R", 0, sent[0].payload);
    expect(await done).toBe(true);
  });

  it("sends nothing until the service announces itself, then connects", async () => {
    const { channel, sent, guest } = setup();
    expect(sent).toEqual([]);
    guest("R", 0, u32(0));
    expect(sent.map((f) => f.type)).toEqual(["H"]);
    guest("R", 0, sent[0].payload);
    expect(channel.connected).toBe(true);
  });

  it("keeps no more than a window of frames unacknowledged, none over 4 KiB", async () => {
    const { channel, sent, guest, connect, largest } = setup();
    await connect();
    const data = crypto.getRandomValues(new Uint8Array(60_000)).map((b) => b);
    const done = channel.upload(new File([data], "x.bin"));
    let acked = 0;
    for (let round = 0; round < 200 && sent.at(-1)?.type !== "E"; round++) {
      for (let i = 0; i < 4; i++) await tick();
      expect(sent.length - acked).toBeLessThanOrEqual(WINDOW);
      // One at a time, so the window is never simply reopened.
      if (acked < sent.length) guest("A", 0, u32(++acked));
    }
    expect(largest()).toBeLessThanOrEqual(MAX_FRAME);
    expect(new TextDecoder().decode(sent[0].payload)).toBe("60000\0x.bin");
    const got = sent.filter((f) => f.type === "D").flatMap((f) => [...f.payload]);
    expect(got).toEqual([...data]);
    expect(new TextDecoder().decode(sent.at(-1)!.payload)).toBe(await sha256Hex(data));
    guest("O", sent[0].id, text("/root/work/x.bin"));
    expect(await done).toBe("/root/work/x.bin");
  });

  it("stops an upload the guest fails", async () => {
    const { channel, sent, guest, connect } = setup();
    await connect();
    const done = channel.upload(new File([new Uint8Array(500_000)], "big"));
    const failed = expect(done).rejects.toThrow("No space left on device");
    await expect.poll(() => sent.length).toBe(WINDOW);
    guest("F", sent[0].id, text("No space left on device"));
    guest("A", 0, u32(WINDOW));
    await failed;
    expect(sent.some((f) => f.type === "E")).toBe(false);
  });

  it("fails what's in flight when the service restarts, and works again after", async () => {
    const { channel, sent, guest, connect } = setup();
    await connect();
    const done = channel.upload(new File([new Uint8Array(500_000)], "big"));
    const failed = expect(done).rejects.toThrow("restarted");
    await expect.poll(() => sent.length).toBe(WINDOW);
    guest("R", 0, u32(0));
    await failed;
    expect(sent.at(-1)!.type).toBe("H");
    guest("R", 0, sent.at(-1)!.payload);
    sent.length = 0;
    const again = channel.upload(new File(["hi"], "small"));
    await expect.poll(() => sent.map((f) => f.type)).toEqual(["P", "D", "E"]);
    guest("O", sent[0].id, text("/root/work/small"));
    expect(await again).toBe("/root/work/small");
  });

  it("refuses uploads before it's connected", async () => {
    await expect(setup().channel.upload(new File(["x"], "x"))).rejects.toThrow("isn't ready");
  });

  it("saves a download whose checksum matches and tells the guest", async () => {
    const saved: [string, string][] = [];
    const { sent, guest, connect } = setup({ onDownload: async (name, data) => void saved.push([name, await data.text()]) });
    await connect();
    guest("S", 0x80000001, text("5\0../a.txt"));
    guest("D", 0x80000001, text("hel"));
    guest("D", 0x80000001, text("lo"));
    guest("E", 0x80000001, text(await sha256Hex(text("hello"))));
    await expect.poll(() => sent.map((f) => f.type)).toEqual(["K"]);
    expect(sent[0].id).toBe(0x80000001);
    await expect.poll(() => saved).toEqual([["a.txt", "hello"]]);
  });

  it.each([
    ["a wrong checksum", "5", "hello", "0".repeat(64), "the checksum does not match"],
    ["too little data", "6", "hello", "", "got 5 bytes of 6"],
    ["too much data", "4", "hello", "", "more data than it said"],
    ["a file that's too large", "999999999999", "", "", "it's larger than 512 MiB"],
    ["a size that isn't one", "x", "", "", "it's larger than 512 MiB"],
  ])("refuses a download with %s", async (_, size, data, sum, why) => {
    const saved: string[] = [];
    const failed: string[] = [];
    const { sent, guest, connect } = setup({
      onDownload: (name) => void saved.push(name),
      onDownloadFailed: (_name, reason) => void failed.push(reason),
    });
    await connect();
    guest("S", 0x80000001, text(`${size}\0f`));
    guest("D", 0x80000001, text(data));
    guest("E", 0x80000001, text(sum));
    await expect.poll(() => sent.map((f) => [f.type, new TextDecoder().decode(f.payload)])).toEqual([["X", why]]);
    expect(failed).toEqual([why]);
    expect(saved).toEqual([]);
  });
});
