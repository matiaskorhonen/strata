import { diskBytes, type GuestConfig, guestUrls } from "./guest";
import { checkStateFile, checkStateManifest, sha256Hex } from "./state";

export type BootPlan =
  | {
      mode: "state";
      filesystem: { baseurl: string };
      initial_state: { buffer: ArrayBuffer };
    }
  | {
      mode: "cold";
      reason: string;
      /** True when a saved state exists but can't be used for this image. */
      rejected: boolean;
      filesystem: { basefs: string; baseurl: string };
    };

export interface PlanHooks {
  /** Called when the state is valid on paper and its download starts. */
  onStateDownload?: (bytes: number) => void;
}

// `no-cache` revalidates fs.json, state.json and the state on every visit, so
// a repeat visit gets 304s for what hasn't changed instead of downloading the
// state again, and a visit after a deploy gets the new ones (see
// public/_headers).
async function fetchOk(url: string): Promise<Response | undefined> {
  try {
    const res = await fetch(url, { cache: "no-cache" });
    return res.ok ? res : undefined;
  } catch {
    return undefined;
  }
}

async function fetchBuffer(url: string): Promise<ArrayBuffer | undefined> {
  try {
    return await (await fetchOk(url))?.arrayBuffer();
  } catch {
    return undefined;
  }
}

/**
 * Restore the guest from its saved state if `state.json` says it was saved
 * from this exact `fs.json`, v86 version and machine (memory, disk size and
 * kernel command line), and the state file
 * downloads intact; cold boot otherwise.
 */
export async function planBoot(
  guest: GuestConfig,
  base: string,
  v86Version: string,
  hooks: PlanHooks = {},
): Promise<BootPlan> {
  const urls = guestUrls(guest, base);
  const [fsRes, manifestRes] = await Promise.all([fetchOk(urls.basefs), fetchOk(urls.stateManifest)]);

  const cold = (reason: string, basefs = urls.basefs, rejected = true): BootPlan => ({
    mode: "cold",
    reason,
    rejected,
    filesystem: { basefs, baseurl: urls.baseurl },
  });

  // Without the index v86 can't boot either way; let it report the failure.
  if (!fsRes) return cold("could not fetch fs.json", urls.basefs, false);
  const fsJson = await fsRes.arrayBuffer();
  // Hand v86 the bytes already fetched rather than downloading them again.
  const basefs = URL.createObjectURL(new Blob([fsJson], { type: "application/json" }));

  if (!manifestRes) return cold("no saved state", basefs, false);
  if (!globalThis.crypto?.subtle) {
    return cold("Web Crypto is unavailable (page not in a secure context)", basefs);
  }

  let manifest: unknown;
  try {
    manifest = await manifestRes.json();
  } catch {
    manifest = undefined;
  }
  const check = checkStateManifest(manifest, {
    fsJsonSha256: await sha256Hex(fsJson),
    v86Version,
    memoryMiB: guest.memoryMiB,
    diskBytes: diskBytes(guest),
    cmdline: guest.cmdline,
  });
  if (!check.ok) return cold(check.reason, basefs);

  // Download and verify the state here rather than giving v86 its URL: v86
  // has no way back to a cold boot once loading or restoring the state fails.
  hooks.onStateDownload?.(check.manifest.stateBytes);
  const state = await fetchBuffer(urls.state);
  const stateCheck = await checkStateFile(state, check.manifest);
  if (!stateCheck.ok) return cold(stateCheck.reason, basefs);

  URL.revokeObjectURL(basefs);
  // v86 restores the 9p inode table from the state, so it doesn't need basefs.
  return {
    mode: "state",
    filesystem: { baseurl: urls.baseurl },
    initial_state: { buffer: state! },
  };
}
