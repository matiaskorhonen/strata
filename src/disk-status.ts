// The persistent disk's line in the VM page's top bar: whether ~/work is kept,
// how much it holds, why not if it isn't, and a button to wipe it.
import { type AttachedDisk, deleteDiskDatabase, type FlushResult } from "./disk";

const MOUNT = "~/work";

function mib(bytes: number): string {
  const value = bytes / 2 ** 20;
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} MiB`;
}

function errorName(error: unknown): string {
  return error && typeof error === "object" && "name" in error ? String((error as { name: unknown }).name) : String(error);
}

export type DiskStatusState = "starting" | "mounting" | "ok" | "failed";

export interface DiskStatus {
  /** The guest has been asked to mount the disk. */
  mounting(): void;
  /** The guest answered `disk up`. */
  mounted(ok: boolean): void;
  /** For the tests and the console. */
  readonly state: DiskStatusState;
  readonly text: string;
}

/**
 * Shows `attached`'s state in `root` (#disk in src/pages/vm/index.astro, with
 * #disk-status and #disk-reset inside) and keeps it up to date as the disk
 * flushes or loses its store.
 */
export function showDisk(root: HTMLElement, attached: AttachedDisk): DiskStatus {
  const { disk } = attached;
  const status = root.querySelector<HTMLElement>("#disk-status")!;
  const reset = root.querySelector<HTMLButtonElement>("#disk-reset")!;
  let state: DiskStatusState = "starting";
  let reason = attached.reason;
  let flushError: string | undefined;
  let askedToPersist = false;

  const render = () => {
    let text: string;
    if (state === "failed") text = `${MOUNT} couldn't be mounted`;
    else if (!disk.persistent) text = `${MOUNT} won't be kept: ${reason ?? "it's stored only in memory"}`;
    else if (state !== "ok") text = `${MOUNT}: mounting…`;
    else if (flushError) text = `${MOUNT}: couldn't save (${flushError}); retrying`;
    else text = `${MOUNT} is kept in this browser · ${mib(disk.storedBytes)}`;
    status.textContent = text;
    root.hidden = false;
  };

  const updateTitle = async () => {
    let title = `Files in ${MOUNT} are stored only in this browser, for this site. Clearing the site's data erases them.`;
    try {
      const estimate = await navigator.storage?.estimate?.();
      if (estimate?.usage !== undefined && estimate.quota !== undefined) {
        title += ` This site uses ${mib(estimate.usage)} of the ${mib(estimate.quota)} the browser allows it.`;
      }
    } catch {
      // No estimate; the title is still right.
    }
    root.title = title;
  };

  disk.onflush = (result: FlushResult) => {
    flushError = result.ok ? undefined : errorName(result.error);
    if (result.ok && result.blocks > 0) {
      void updateTitle();
      // Ask once, after something is actually stored, so the browser doesn't
      // evict it under storage pressure. Firefox asks the user.
      if (!askedToPersist) {
        askedToPersist = true;
        void navigator.storage
          ?.persisted?.()
          .then((persisted) => persisted || navigator.storage.persist())
          .then((granted) => console.info(`strata: persistent storage ${granted ? "granted" : "not granted"}`))
          .catch(() => {});
      }
    }
    render();
  };
  disk.onstorelost = (why) => {
    console.warn(`strata: ${MOUNT} is no longer being saved (${why})`);
    reason = `${why}; reload to use it again`;
    render();
  };

  reset.hidden = !attached.canReset;
  reset.addEventListener("click", async () => {
    if (!confirm(`Erase everything in ${MOUNT}? It's stored only in this browser, so it can't be undone.`)) return;
    reset.disabled = true;
    status.textContent = `${MOUNT}: erasing…`;
    // Stop writing first, so a last flush can't recreate what's deleted.
    disk.detach();
    try {
      await deleteDiskDatabase();
    } catch (error) {
      console.warn(`strata: couldn't erase ${MOUNT} (${errorName(error)})`);
      status.textContent = `${MOUNT}: couldn't erase it (${errorName(error)})`;
      return;
    }
    location.reload();
  });

  void updateTitle();
  render();
  return {
    mounting() {
      state = "mounting";
      render();
    },
    mounted(ok) {
      state = ok ? "ok" : "failed";
      render();
    },
    get state() {
      return state;
    },
    get text() {
      return status.textContent ?? "";
    },
  };
}
