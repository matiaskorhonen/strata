import { describe, expect, it } from "vitest";
import { SerialBatcher } from "../../src/serial-batcher";

function setup(initialCapacity?: number) {
  const chunks: Uint8Array[] = [];
  const queue: Array<() => void> = [];
  const batcher = new SerialBatcher(
    (chunk) => chunks.push(chunk),
    (cb) => queue.push(cb),
    initialCapacity,
  );
  const tick = () => queue.splice(0).forEach((cb) => cb());
  return { batcher, chunks, queue, tick };
}

const bytes = (s: string) => [...new TextEncoder().encode(s)];

describe("SerialBatcher", () => {
  it("writes nothing until the scheduled flush runs", () => {
    const { batcher, chunks } = setup();
    bytes("hello").forEach((b) => batcher.push(b));
    expect(chunks).toEqual([]);
    expect(batcher.pending).toBe(5);
  });

  it("schedules one flush per batch and delivers bytes in order", () => {
    const { batcher, chunks, queue, tick } = setup();
    bytes("root@strata:~# ").forEach((b) => batcher.push(b));
    expect(queue).toHaveLength(1);
    tick();
    expect(chunks).toHaveLength(1);
    expect(new TextDecoder().decode(chunks[0])).toBe("root@strata:~# ");
    expect(batcher.pending).toBe(0);
  });

  it("starts a new batch after a flush", () => {
    const { batcher, chunks, queue, tick } = setup();
    batcher.push(0x61);
    tick();
    batcher.push(0x62);
    batcher.push(0x63);
    expect(queue).toHaveLength(1);
    tick();
    expect(chunks.map((c) => [...c])).toEqual([[0x61], [0x62, 0x63]]);
  });

  it("does not call the sink for an empty flush", () => {
    const { batcher, chunks } = setup();
    batcher.flush();
    expect(chunks).toEqual([]);
  });

  it("grows past its initial capacity without losing bytes", () => {
    const { batcher, chunks, tick } = setup(2);
    const input = Array.from({ length: 1000 }, (_, i) => i % 256);
    input.forEach((b) => batcher.push(b));
    tick();
    expect([...chunks[0]]).toEqual(input);
  });

  it("hands out chunks that later pushes do not modify", () => {
    const { batcher, chunks, tick } = setup(4);
    batcher.push(1);
    tick();
    batcher.push(2);
    tick();
    expect([...chunks[0]]).toEqual([1]);
  });

  it("passes multi-byte UTF-8 through untouched", () => {
    const { batcher, chunks, tick } = setup();
    const input = bytes("ä → 🙂");
    input.forEach((b) => batcher.push(b));
    tick();
    expect(new TextDecoder().decode(chunks[0])).toBe("ä → 🙂");
  });
});
