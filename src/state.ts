// The saved emulator state (`state.bin.zst`) is a snapshot of a booted guest,
// and only restores correctly against the exact image and machine it was saved
// from. `scripts/build-state.mjs` writes `state.json` next to it describing
// both; the page checks it before using the state and cold boots otherwise.
//
// This module has no imports so the Node build script can load it directly.

export const STATE_MANIFEST_VERSION = 1;

export interface StateManifest {
  version: typeof STATE_MANIFEST_VERSION;
  /** SHA-256 (hex) of the guest's 9p index, `fs.json`, the state was saved against. */
  fsJsonSha256: string;
  /** v86 npm version that saved the state. */
  v86Version: string;
  memoryMiB: number;
  cmdline: string;
  /** Size of `state.bin.zst` in bytes. */
  stateBytes: number;
  builtAt: string;
}

/** What the page is about to boot, to compare against the manifest. */
export type StateExpectation = Pick<
  StateManifest,
  "fsJsonSha256" | "v86Version" | "memoryMiB" | "cmdline"
>;

export type StateCheck = { ok: true; manifest: StateManifest } | { ok: false; reason: string };

/**
 * Decides whether a saved state can be restored for `expected`. `manifest` is
 * the parsed `state.json`, or anything else if it was missing or malformed.
 */
export function checkStateManifest(manifest: unknown, expected: StateExpectation): StateCheck {
  if (typeof manifest !== "object" || manifest === null) {
    return { ok: false, reason: "no state manifest" };
  }
  const m = manifest as Partial<StateManifest>;
  if (m.version !== STATE_MANIFEST_VERSION) {
    return { ok: false, reason: `unsupported manifest version ${JSON.stringify(m.version)}` };
  }
  const fields = ["fsJsonSha256", "v86Version", "memoryMiB", "cmdline"] as const;
  for (const field of fields) {
    if (m[field] !== expected[field]) {
      return {
        ok: false,
        reason: `${field} mismatch (state: ${JSON.stringify(m[field])}, page: ${JSON.stringify(expected[field])})`,
      };
    }
  }
  return { ok: true, manifest: m as StateManifest };
}

/** Lowercase hex SHA-256, using Web Crypto (browsers in a secure context, and Node). */
export async function sha256Hex(data: BufferSource): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
