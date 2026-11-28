// Runs the guest's strata-files service and download command
// (images/debian/files/) on the host, against the page's own FileChannel.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { encodeFrame, FileChannel, type Frame, FrameParser } from "../../src/files";

const dir = join(import.meta.dirname, "../../images/debian/files");
let root: string;
let env: Record<string, string>;
let service: ChildProcess;
let channel: FileChannel;
let saved: { name: string; data: Uint8Array }[];
let stderr: string;

const work = (...path: string[]) => join(root, "work", ...path);

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "strata-files-"));
  mkdirSync(work());
  env = {
    PATH: process.env.PATH!,
    STRATA_FILES_STDIO: "1",
    STRATA_FILES_DIR: work(),
    STRATA_FILES_SOCKET: join(root, "sock"),
    STRATA_FILES_SHA256: "shasum -a 256",
  };
  saved = [];
  stderr = "";
  service = spawn("perl", [join(dir, "strata-files")], { env, stdio: "pipe" });
  service.stderr!.on("data", (data) => (stderr += data));
  channel = new FileChannel({
    send: (frame) => void service.stdin!.write(frame),
    onDownload: async (name, blob) => void saved.push({ name, data: new Uint8Array(await blob.arrayBuffer()) }),
  });
  service.stdout!.on("data", (data: Buffer) => channel.push(data));
  await expect.poll(() => channel.connected, { timeout: 5000 }).toBe(true);
});

afterEach(() => {
  service.kill("SIGKILL");
  rmSync(root, { recursive: true, force: true });
  expect(stderr).toBe("");
});

function random(length: number) {
  const data = new Uint8Array(length);
  for (let i = 0; i < length; i += 65536) crypto.getRandomValues(data.subarray(i, i + 65536));
  return data;
}

function download(...args: string[]) {
  const child = spawn("perl", [join(dir, "download"), ...args], { env, cwd: root, stdio: "pipe" });
  let out = "";
  child.stdout.on("data", (data) => (out += data));
  child.stderr.on("data", (data) => (out += data));
  const done = new Promise<{ code: number | null; out: string }>((resolve) =>
    child.on("close", (code) => resolve({ code, out })),
  );
  return { child, done };
}

it.each([0, 1, 4087, 4088, 3_000_000])("stores an upload of %i bytes as it was", async (length) => {
  const data = random(length);
  expect(await channel.upload(new File([data], "a b ä.bin"))).toBe(work("a b ä.bin"));
  expect(readFileSync(work("a b ä.bin")).equals(data)).toBe(true);
  expect(readdirSync(work())).toHaveLength(1);
});

it("keeps a file that's already there", async () => {
  const put = (name: string, text: string) => channel.upload(new File([text], name));
  expect(await put("a.tar.gz", "1")).toBe(work("a.tar.gz"));
  expect(await put("a.tar.gz", "2")).toBe(work("a-1.tar.gz"));
  expect(await put("a.tar.gz", "3")).toBe(work("a-2.tar.gz"));
  await put("Makefile", "1");
  expect(await put("Makefile", "2")).toBe(work("Makefile-1"));
  await put(".bashrc", "1");
  expect(await put(".bashrc", "2")).toBe(work(".bashrc-1"));
  expect(readFileSync(work("a.tar.gz"), "utf8")).toBe("1");
});

it("runs uploads side by side", async () => {
  const files = [random(200_000), random(300_000), random(5)];
  await Promise.all(files.map((data, i) => channel.upload(new File([data], `f${i}`))));
  files.forEach((data, i) => expect(readFileSync(work(`f${i}`)).equals(data)).toBe(true));
});

it("clears up after an upload that never finished", async () => {
  writeFileSync(work(".strata-upload-9"), "half");
  await channel.upload(new File(["x"], "x"));
  expect(readdirSync(work())).toEqual(["x"]);
});

it("says why it can't store an upload", async () => {
  rmSync(work(), { recursive: true });
  await expect(channel.upload(new File(["x"], "x"))).rejects.toThrow("No such file or directory");
  mkdirSync(work());
  expect(await channel.upload(new File(["x"], "x"))).toBe(work("x"));
});

it("rejects bad checksums, sizes and names, and acknowledges every frame", async () => {
  const frames: Frame[] = [];
  const parser = new FrameParser();
  service.stdout!.removeAllListeners("data");
  service.stdout!.on("data", (data: Buffer) => frames.push(...parser.push(data)));
  const text = (s: string) => new TextEncoder().encode(s);
  const send = (type: string, id: number, payload: string) => service.stdin!.write(encodeFrame(type, id, text(payload)));
  service.stdin!.write(encodeFrame("H", 0, text("abcd")));
  send("P", 1, "2\0sum");
  send("D", 1, "hi");
  send("E", 1, "0".repeat(64));
  send("P", 2, "3\0short");
  send("D", 2, "hi");
  send("E", 2, "");
  send("P", 3, "1\0long");
  send("D", 3, "hi");
  for (const [i, name] of ["../x", "..", ".", "a/b"].entries()) send("P", 4 + i, `1\0${name}`);
  send("P", 8, "no size");
  send("P", 9, "2\0unchecked");
  send("D", 9, "hi");
  send("E", 9, "");
  send("?", 0, "");
  await expect.poll(() => frames.filter((f) => f.type === "A").length).toBe(17);
  const failed = frames.filter((f) => f.type === "F").map((f) => [f.id, new TextDecoder().decode(f.payload)]);
  expect(failed).toEqual([
    [1, "the checksum does not match"],
    [2, "got 2 bytes of 3"],
    [3, "more data than it said"],
    ...[4, 5, 6, 7].map((id) => [id, "bad file name"]),
    [8, "bad request"],
  ]);
  expect(readdirSync(work())).toEqual(["unchecked"]);
});

it.each([0, 1, 16384, 3_000_000])("downloads a file of %i bytes", async (length) => {
  const data = random(length);
  writeFileSync(join(root, "a b.bin"), data);
  expect(await download("a b.bin").done).toEqual({ code: 0, out: "a b.bin: sent to your browser\n" });
  await expect.poll(() => saved).toHaveLength(1);
  expect(saved[0].name).toBe("a b.bin");
  expect(Buffer.from(saved[0].data).equals(data)).toBe(true);
});

it("downloads several, and fails for those it can't", async () => {
  writeFileSync(join(root, "one"), "1");
  writeFileSync(join(root, "two"), "2");
  const { code, out } = await download("one", "missing", "work", join(root, "two")).done;
  expect(code).toBe(1);
  expect(out).toContain("one: sent to your browser\n");
  expect(out).toContain("download: missing: No such file or directory\n");
  expect(out).toContain("download: work: is a directory (make a tar of it first)\n");
  await expect.poll(() => saved.map((f) => f.name)).toEqual(["one", "two"]);
});

it("uploads while a download waits for the page, and cancels it if it's interrupted", async () => {
  const frames: Frame[] = [];
  const parser = new FrameParser();
  // The page never sees the download, so never answers it.
  service.stdout!.removeAllListeners("data");
  service.stdout!.on("data", (data: Buffer) => {
    for (const frame of parser.push(data)) {
      frames.push(frame);
      if (frame.id < 0x80000000) channel.push(encodeFrame(frame.type, frame.id, frame.payload));
    }
  });
  writeFileSync(join(root, "f"), "data");
  const { child, done } = download("f");
  await expect.poll(() => frames.map((f) => f.type)).toContain("E");
  expect(await channel.upload(new File(["x"], "x"))).toBe(work("x"));
  child.kill("SIGINT");
  await done;
  await expect.poll(() => frames.at(-1)?.type).toBe("F");
  expect(new TextDecoder().decode(frames.at(-1)!.payload)).toBe("cancelled");
});

it("tells a waiting download when the page starts over", async () => {
  const onData = service.stdout!.listeners("data")[0] as (data: Buffer) => void;
  service.stdout!.removeAllListeners("data");
  service.stdout!.resume();
  writeFileSync(join(root, "f"), "data");
  const { done } = download("f");
  await new Promise((resolve) => setTimeout(resolve, 500));
  service.stdout!.on("data", onData);
  await channel.connect();
  expect(await done).toEqual({ code: 1, out: "download: f: the page was reloaded\n" });
});

it("stops on a frame that makes no sense, for systemd to start it again", async () => {
  const closed = new Promise((resolve) => service.on("close", resolve));
  service.stdin!.write(new Uint8Array(64).fill(0xff));
  expect(await closed).not.toBe(0);
  expect(stderr).toBe("bad frame\n");
  stderr = "";
  expect(existsSync(env.STRATA_FILES_SOCKET)).toBe(true);
});

it("download explains itself, and says when the service isn't there", async () => {
  expect((await download().done).code).toBe(2);
  expect((await download("--help").done).out).toContain("usage: download FILE...");
  service.kill("SIGKILL");
  await new Promise((resolve) => service.on("close", resolve));
  writeFileSync(join(root, "f"), "data");
  expect((await download("f").done).out).toContain("can't reach strata-files");
});
