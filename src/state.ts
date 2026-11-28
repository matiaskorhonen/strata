// The saved emulator state (`state.bin.zst`) is a snapshot of a booted guest,
// and only restores correctly against the exact image and machine it was saved
// from. `scripts/build-state.mjs` writes `state.json` next to it describing
// both; the page checks it before using the state and cold boots otherwise.
//
// The Node build script loads this module directly, so it imports nothing but
// packages (no path aliases or Vite-only modules).
import * as v from "valibot";

export const STATE_MANIFEST_VERSION = 3;

const StateManifest = v.object({
  version: v.literal(STATE_MANIFEST_VERSION),
  /** SHA-256 (hex) of the guest's 9p index, `fs.json`, the state was saved against. */
  fsJsonSha256: v.string(),
  /** v86 npm version that saved the state. */
  v86Version: v.string(),
  memoryMiB: v.number(),
  /** Size of the persistent disk (`hda`) attached when the state was saved, in bytes. */
  diskBytes: v.number(),
  cmdline: v.string(),
  /** Size of `state.bin.zst` in bytes. */
  stateBytes: v.pipe(v.number(), v.safeInteger()),
  /** SHA-256 (hex) of `state.bin.zst`, so a missing or damaged file is caught before v86 sees it. */
  stateSha256: v.string(),
  builtAt: v.string(),
});
export type StateManifest = v.InferOutput<typeof StateManifest>;

/** What the page is about to boot, to compare against the manifest. */
export type StateExpectation = Pick<
  StateManifest,
  "fsJsonSha256" | "v86Version" | "memoryMiB" | "diskBytes" | "cmdline"
>;

export type StateCheck = { ok: true; manifest: StateManifest } | { ok: false; reason: string };

/**
 * Decides whether a saved state can be restored for `expected`. `manifest` is
 * the parsed `state.json`, or anything else if it was missing or malformed.
 */
export function checkStateManifest(manifest: unknown, expected: StateExpectation): StateCheck {
  if (!v.is(v.looseObject({}), manifest)) {
    return { ok: false, reason: "no state manifest" };
  }
  // The specific reasons first, then the shape of the rest.
  const m: Record<string, unknown> = manifest;
  if (m.version !== STATE_MANIFEST_VERSION) {
    return { ok: false, reason: `unsupported manifest version ${JSON.stringify(m.version)}` };
  }
  const fields = ["fsJsonSha256", "v86Version", "memoryMiB", "diskBytes", "cmdline"] as const;
  for (const field of fields) {
    if (m[field] !== expected[field]) {
      return {
        ok: false,
        reason: `${field} mismatch (state: ${JSON.stringify(m[field])}, page: ${JSON.stringify(expected[field])})`,
      };
    }
  }
  const parsed = v.safeParse(StateManifest, manifest);
  if (!parsed.success) return { ok: false, reason: "manifest does not describe the state file" };
  return { ok: true, manifest: parsed.output };
}

/**
 * The largest file Cloudflare Workers will serve as a static asset: 25 MiB
 * per file, on every plan
 * (https://developers.cloudflare.com/workers/platform/limits/#static-assets).
 * `wrangler deploy` refuses a larger one, so `scripts/build-state.mjs` fails
 * rather than write a state that can't be deployed.
 */
export const MAX_ASSET_BYTES = 25 * 1024 * 1024;

/** Undefined if a compressed state of `bytes` can be deployed, or why not. */
export function stateSizeProblem(bytes: number): string | undefined {
  if (bytes <= MAX_ASSET_BYTES) return undefined;
  const mib = (n: number) => `${(n / 2 ** 20).toFixed(1)} MiB`;
  return `state.bin.zst is ${mib(bytes)} (${bytes} bytes), over Cloudflare Workers' ${mib(MAX_ASSET_BYTES)} limit per static asset`;
}

/**
 * Checks the downloaded `state.bin.zst` against its manifest. v86 can't
 * recover from a bad state once it starts restoring it, so the page checks
 * first and cold boots on any mismatch.
 */
export async function checkStateFile(
  state: ArrayBuffer | undefined,
  manifest: Pick<StateManifest, "stateBytes" | "stateSha256">,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!state) return { ok: false, reason: "could not fetch the state file" };
  if (state.byteLength !== manifest.stateBytes) {
    return {
      ok: false,
      reason: `state file is ${state.byteLength} bytes, manifest says ${manifest.stateBytes}`,
    };
  }
  if ((await sha256Hex(state)) !== manifest.stateSha256) {
    return { ok: false, reason: "state file SHA-256 does not match the manifest" };
  }
  return { ok: true };
}

/** Lowercase hex SHA-256, using Web Crypto (browsers in a secure context, and Node). */
export async function sha256Hex(data: BufferSource): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
