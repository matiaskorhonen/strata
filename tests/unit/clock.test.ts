import { describe, expect, it } from "vitest";
import { syncClock } from "../../src/guest";

function setup(attempts?: number, timezone?: string, utcOffsetMinutes?: number, maxLagMs?: number) {
  const sent: string[] = [];
  const timers: Array<{ cb: () => void; ms: number; cleared: boolean }> = [];
  let now = 1_700_000_000_000;
  const clock = syncClock({
    send: (line) => sent.push(line),
    now: () => now,
    retryMs: 1000,
    attempts,
    timezone,
    utcOffsetMinutes,
    maxLagMs,
    setTimeout: (cb, ms) => timers.push({ cb, ms, cleared: false }) - 1,
    clearTimeout: (i) => (timers[i as number].cleared = true),
  });
  const fire = () => {
    now += 1000;
    const t = timers.at(-1)!;
    if (!t.cleared) t.cb();
  };
  const wait = (ms: number) => (now += ms);
  const reply = (text: string) => [...new TextEncoder().encode(text)].forEach((b) => clock.push(b));
  let result: boolean | undefined;
  clock.done.then((r) => (result = r));
  const settled = async () => {
    await Promise.resolve();
    return result;
  };
  return { clock, sent, timers, fire, wait, reply, settled };
}

describe("syncClock", () => {
  it("sends the current time straight away", () => {
    const { sent } = setup();
    expect(sent).toEqual(["1700000000.000\n"]);
  });

  it("resolves true on the guest's ok, and stops resending", async () => {
    const { sent, timers, fire, reply, settled } = setup();
    reply("ok 1700000000.000\r\n");
    expect(await settled()).toBe(true);
    expect(timers.at(-1)!.cleared).toBe(true);
    fire();
    expect(sent).toHaveLength(1);
  });

  it("resends a fresh time until acknowledged", async () => {
    const { sent, fire, reply, settled } = setup();
    fire();
    fire();
    expect(sent).toEqual(["1700000000.000\n", "1700000001.000\n", "1700000002.000\n"]);
    expect(await settled()).toBeUndefined();
    // Older lines' answers: the last line is still to be applied.
    reply("ok 1700000000.000\nok 1700000001.000\n");
    expect(await settled()).toBeUndefined();
    reply("ok 1700000002.000\n");
    expect(await settled()).toBe(true);
  });

  it("stops resending on a timer once the guest has answered an earlier line", async () => {
    const { sent, timers, fire, reply, settled } = setup();
    fire();
    reply("ok 1700000000.000\n");
    // Only the timeout for the last line's answer is left.
    expect(timers.at(-1)!.ms).toBe(10_000);
    expect(sent).toHaveLength(2);
    reply("ok 1700000001.000\n");
    expect(await settled()).toBe(true);
  });

  it("settles for an earlier answer if the last line's never comes", async () => {
    const { timers, fire, reply, settled } = setup();
    fire();
    reply("ok 1700000000.000\n");
    timers.at(-1)!.cb();
    expect(await settled()).toBe(true);
  });

  it("resends the time alone, at once, when the answer is later than maxLagMs", async () => {
    const { sent, timers, wait, reply, settled } = setup(undefined, "UTC", undefined, 1000);
    wait(800);
    expect(sent).toEqual(["tz UTC\n", "1700000000.000\n"]);
    wait(2000);
    reply("tz ok UTC\nok 1700000000.000\n");
    expect(await settled()).toBeUndefined();
    expect(sent).toEqual(["tz UTC\n", "1700000000.000\n", "1700000002.800\n"]);
    expect(timers[0].cleared).toBe(true);
    wait(300);
    reply("ok 1700000002.800\n");
    expect(await settled()).toBe(true);
  });

  it("takes a late answer once the attempts run out", async () => {
    const { sent, wait, reply, settled } = setup(2, undefined, undefined, 1000);
    wait(5000);
    reply("ok 1700000000.000\n");
    wait(5000);
    expect(await settled()).toBeUndefined();
    reply("ok 1700000005.000\n");
    expect(sent).toHaveLength(2);
    expect(await settled()).toBe(true);
  });

  it("ignores other lines and partial acks", async () => {
    const { reply, settled } = setup();
    reply("okay\nnot ok\nok");
    expect(await settled()).toBeUndefined();
    reply("\n");
    expect(await settled()).toBe(true);
  });

  it("sends the zone before the time on every attempt", async () => {
    const { sent, fire, reply, settled } = setup(undefined, "Asia/Kolkata");
    fire();
    expect(sent).toEqual([
      "tz Asia/Kolkata\n",
      "1700000000.000\n",
      "tz Asia/Kolkata\n",
      "1700000001.000\n",
    ]);
    // The zone's own answer isn't the time's acknowledgement.
    reply("tz ok Asia/Kolkata\n");
    expect(await settled()).toBeUndefined();
    reply("ok 1700000001.000\n");
    expect(await settled()).toBe(true);
  });

  it("sends UTC for a zone that can't be a zone name", () => {
    const { sent } = setup(undefined, "../../etc/passwd");
    expect(sent).toEqual(["tz UTC\n", "1700000000.000\n"]);
  });

  it("sends the offset with the zone, or on its own when there's no zone", () => {
    expect(setup(undefined, "Asia/Kolkata", 330).sent[0]).toBe("tz Asia/Kolkata +0530\n");
    expect(setup(undefined, undefined, 240).sent).toEqual(["tz - +0400\n", "1700000000.000\n"]);
  });

  it("gives up after the last attempt", async () => {
    const { sent, fire, settled } = setup(3);
    fire();
    fire();
    expect(await settled()).toBeUndefined();
    fire();
    expect(sent).toHaveLength(3);
    expect(await settled()).toBe(false);
  });
});
