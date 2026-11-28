import { describe, expect, it } from "vitest";
import { checkStateFile, checkStateManifest, MAX_ASSET_BYTES, sha256Hex, stateSizeProblem, type StateExpectation, type StateManifest } from "../../src/state";

const expected: StateExpectation = {
  fsJsonSha256: "a".repeat(64),
  v86Version: "0.5.476+g9457e7a",
  memoryMiB: 128,
  diskBytes: 256 * 1024 * 1024,
  cmdline: "rw root=host9p console=ttyS0",
};

const manifest: StateManifest = {
  version: 3,
  ...expected,
  stateBytes: 17_000_000,
  stateSha256: "c".repeat(64),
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
    ["diskBytes", 128 * 1024 * 1024],
    ["cmdline", "rw root=host9p console=ttyS0 quiet"],
  ] as const)("rejects a %s mismatch", (field, value) => {
    const check = checkStateManifest(manifest, { ...expected, [field]: value });
    expect(check.ok).toBe(false);
    expect(!check.ok && check.reason).toContain(`${field} mismatch`);
  });

  it("rejects a state saved before the machine had a disk", () => {
    const { diskBytes: _, ...withoutDisk } = manifest;
    const check = checkStateManifest(withoutDisk, expected);
    expect(!check.ok && check.reason).toBe("diskBytes mismatch (state: undefined, page: 268435456)");
  });

  it.each([
    ["a missing manifest", undefined],
    ["null", null],
    ["a non-object", "state.bin.zst"],
    ["an older version without the state hash", { ...manifest, version: 1, stateSha256: undefined }],
    ["an unknown version", { ...manifest, version: 99 }],
    ["a manifest without the index hash", { ...manifest, fsJsonSha256: undefined }],
    ["a manifest without the state hash", { ...manifest, stateSha256: undefined }],
    ["a manifest without the state size", { ...manifest, stateBytes: "17000000" }],
  ])("rejects %s", (_, value) => {
    expect(checkStateManifest(value, expected).ok).toBe(false);
  });
});

describe("checkStateFile", () => {
  const state = new TextEncoder().encode("abc").buffer as ArrayBuffer;
  const abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

  it("accepts the file the manifest describes", async () => {
    expect(await checkStateFile(state, { stateBytes: 3, stateSha256: abc })).toEqual({ ok: true });
  });

  it("rejects a missing file", async () => {
    expect(await checkStateFile(undefined, { stateBytes: 3, stateSha256: abc })).toEqual({
      ok: false,
      reason: "could not fetch the state file",
    });
  });

  it("rejects a truncated file", async () => {
    const check = await checkStateFile(state.slice(0, 2), { stateBytes: 3, stateSha256: abc });
    expect(!check.ok && check.reason).toBe("state file is 2 bytes, manifest says 3");
  });

  it("rejects a file of the right size with different contents", async () => {
    const check = await checkStateFile(new TextEncoder().encode("abd").buffer as ArrayBuffer, {
      stateBytes: 3,
      stateSha256: abc,
    });
    expect(!check.ok && check.reason).toMatch(/SHA-256/);
  });
});

describe("sha256Hex", () => {
  it("returns the lowercase hex digest", async () => {
    expect(await sha256Hex(new TextEncoder().encode("abc"))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});

describe("stateSizeProblem", () => {
  it("allows a state up to Cloudflare's 25 MiB per-asset limit", () => {
    expect(MAX_ASSET_BYTES).toBe(26_214_400);
    expect(stateSizeProblem(20_681_430)).toBeUndefined();
    expect(stateSizeProblem(MAX_ASSET_BYTES)).toBeUndefined();
  });

  it("refuses one a byte over", () => {
    expect(stateSizeProblem(MAX_ASSET_BYTES + 1)).toBe(
      "state.bin.zst is 25.0 MiB (26214401 bytes), over Cloudflare Workers' 25.0 MiB limit per static asset",
    );
  });
});
