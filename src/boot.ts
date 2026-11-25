import { type GuestConfig, guestUrls } from "./guest";
import { checkStateManifest, sha256Hex } from "./state";

export type BootPlan =
  | {
      mode: "state";
      filesystem: { baseurl: string };
      initial_state: { url: string; size: number };
      stateBytes: number;
    }
  | {
      mode: "cold";
      reason: string;
      /** True when a saved state exists but can't be used for this image. */
      rejected: boolean;
      filesystem: { basefs: string; baseurl: string };
    };

async function fetchOk(url: string): Promise<Response | undefined> {
  try {
    const res = await fetch(url, { cache: "no-cache" });
    return res.ok ? res : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Restore the guest from its saved state if `state.json` says it was saved
 * from this exact `fs.json`, v86 version and machine; cold boot otherwise.
 */
export async function planBoot(guest: GuestConfig, base: string, v86Version: string): Promise<BootPlan> {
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
    cmdline: guest.cmdline,
  });
  if (!check.ok) return cold(check.reason, basefs);

  URL.revokeObjectURL(basefs);
  // v86 restores the 9p inode table from the state, so it doesn't need basefs.
  return {
    mode: "state",
    filesystem: { baseurl: urls.baseurl },
    initial_state: { url: urls.state, size: check.manifest.stateBytes },
    stateBytes: check.manifest.stateBytes,
  };
}
