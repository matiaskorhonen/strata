import { describe, expect, it } from "vitest";
import { checkStateManifest, sha256Hex, type StateExpectation, type StateManifest } from "../../src/state";

const expected: StateExpectation = {
  fsJsonSha256: "a".repeat(64),
  v86Version: "0.5.476+g9457e7a",
  memoryMiB: 128,
  cmdline: "rw root=host9p console=ttyS0",
};

const manifest: StateManifest = {
  version: 1,
  ...expected,
  stateBytes: 17_000_000,
  builtAt: "2026-11-25T12:00:00.000Z",
};

describe("checkStateManifest", () => {
  it("accepts a manifest saved from the same image and machine", () => {
    expect(checkStateManifest(manifest, expected)).toEqual({ ok: true, manifest });
  });

  it("rejects a state saved from a different fs.json", () => {
    const check = checkStateManifest(manifest, { ...expected, fsJsonSha256: "b".repeat(64) });
    expect(check.ok).toBe(false);
    expect(!check.ok && check.reason).toMatch(/^fsJsonSha256 mismatch/);
  });

  it.each([
    ["v86Version", "0.5.500+gdeadbee"],
    ["memoryMiB", 256],
    ["cmdline", "rw root=host9p console=ttyS0 quiet"],
  ] as const)("rejects a %s mismatch", (field, value) => {
    const check = checkStateManifest(manifest, { ...expected, [field]: value });
    expect(check.ok).toBe(false);
    expect(!check.ok && check.reason).toContain(`${field} mismatch`);
  });

  it.each([
    ["a missing manifest", undefined],
    ["null", null],
    ["a non-object", "state.bin.zst"],
    ["an unknown version", { ...manifest, version: 2 }],
    ["a manifest without the hash", { ...manifest, fsJsonSha256: undefined }],
  ])("rejects %s", (_, value) => {
    expect(checkStateManifest(value, expected).ok).toBe(false);
  });
});

describe("sha256Hex", () => {
  it("returns the lowercase hex digest", async () => {
    expect(await sha256Hex(new TextEncoder().encode("abc"))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});
