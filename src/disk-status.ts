// The persistent disk's button in the VM page's top bar: whether ~/work is kept
// and how much it holds. It opens a popover with the details, how to move files
// in and out, and a button to wipe the disk. A problem also gets a note.
import { type AttachedDisk, deleteDiskDatabase, type FlushResult } from "./disk";
import { ext4Usage } from "./ext4";

const MOUNT = "~/work";

/** How long a problem's note stays. */
const PROBLEM_MS = 20_000;

/** How full the disk is when its bar turns yellow, and red. */
const HIGH = 0.8;
const CRITICAL = 0.9;

/** What the icons show: #disk's data-kind, which DiskStatus.astro's styles go by. */
type Kind = "kept" | "busy" | "retrying" | "lost" | "failed";

/** In MiB, without the unit. */
function mib(bytes: number): string {
  const value = bytes / 2 ** 20;
  return value < 9.95 ? String(Number(value.toFixed(1))) : String(Math.round(value));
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

export interface DiskElements {
  /** #disk in src/components/DiskStatus.astro, the popover's <details>. */
  root: HTMLDetailsElement;
  /** #disk-status, the note. */
  status: HTMLElement;
  /** Puts the focus back on the terminal. */
  focus(): void;
}

/** Shows `attached`'s state and keeps it up to date as the disk flushes or loses its store. */
export function showDisk({ root, status, focus }: DiskElements, attached: AttachedDisk): DiskStatus {
  const { disk } = attached;
  const toggle = root.querySelector<HTMLElement>("#disk-toggle")!;
  const size = root.querySelector<HTMLElement>("#disk-size")!;
  const summary = root.querySelector<HTMLElement>("#disk-summary")!;
  const usageBox = root.querySelector<HTMLElement>("#disk-usage")!;
  const bar = root.querySelector<HTMLElement>("#disk-bar")!;
  const numbers = root.querySelector<HTMLElement>("#disk-numbers")!;
  const reset = root.querySelector<HTMLButtonElement>("#disk-reset")!;
  let state: DiskStatusState = "starting";
  let reason = attached.reason;
  let flushError: string | undefined;
  let askedToPersist = false;

  let erasing = false;
  let eraseError: string | undefined;

  // Hidden, the note is only visually so: it's still announced.
  let noteTimer: ReturnType<typeof setTimeout> | undefined;
  const showNote = (show: boolean) => {
    clearTimeout(noteTimer);
    status.classList.toggle("visually-hidden", !show);
    if (show) noteTimer = setTimeout(() => showNote(false), PROBLEM_MS);
  };
  // The popover says the same.
  root.addEventListener("toggle", () => {
    if (root.open) showNote(false);
  });
  // WebTUI's backdrop is part of the toggle, so a click anywhere else closes
  // the popover. With a pointer (detail is 0 for a key), go back to the terminal.
  toggle.addEventListener("click", (event) => {
    if (root.open && event.detail > 0) focus();
  });
  // Capturing, since the terminal has listeners of its own.
  addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Escape" || !root.open) return;
      event.preventDefault();
      event.stopPropagation();
      root.open = false;
      toggle.focus();
    },
    true,
  );

  const describe = (): [Kind, string] => {
    if (eraseError) return ["failed", `${MOUNT}: couldn't erase it (${eraseError})`];
    if (erasing) return ["busy", `${MOUNT}: erasing…`];
    if (state === "failed") return ["failed", `${MOUNT} couldn't be mounted`];
    if (!disk.persistent) return ["lost", `${MOUNT} won't be kept: ${reason ?? "it's stored only in memory"}`];
    if (state !== "ok") return ["busy", `${MOUNT}: mounting…`];
    if (flushError) return ["retrying", `${MOUNT}: couldn't save (${flushError}); retrying`];
    return ["kept", `${MOUNT} is kept in this browser`];
  };
  const render = () => {
    const [kind, text] = describe();
    const changed = root.dataset.kind !== kind || status.textContent !== text;
    root.dataset.kind = kind;
    const usage = kind === "kept" || kind === "retrying" ? ext4Usage((start, len) => disk.read(start, len)) : undefined;
    size.textContent = usage ? `${mib(usage.used)} MiB` : "";
    usageBox.hidden = !usage;
    if (usage) {
      numbers.textContent = `${mib(usage.used)}/${mib(usage.capacity)} MiB`;
      const full = usage.used / usage.capacity;
      bar.dataset.level = full >= CRITICAL ? "critical" : full >= HIGH ? "high" : "normal";
      bar.style.setProperty("--progress-value", String(usage.used));
      bar.style.setProperty("--progress-max", String(usage.capacity));
      bar.setAttribute("aria-valuenow", String(usage.used));
      bar.setAttribute("aria-valuemax", String(usage.capacity));
      bar.setAttribute("aria-valuetext", numbers.textContent);
    }
    root.hidden = false;
    // Only when it's different, so a screen reader isn't told twice.
    if (!changed) return;
    status.textContent = text;
    summary.textContent = text;
    showNote(!root.open && (kind === "retrying" || kind === "lost" || kind === "failed"));
  };

  disk.onflush = (result: FlushResult) => {
    flushError = result.ok ? undefined : errorName(result.error);
    if (result.ok && result.blocks > 0) {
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
    erasing = true;
    render();
    // Stop writing first, so a last flush can't recreate what's deleted.
    disk.detach();
    try {
      await deleteDiskDatabase();
    } catch (error) {
      console.warn(`strata: couldn't erase ${MOUNT} (${errorName(error)})`);
      eraseError = errorName(error);
      render();
      return;
    }
    location.reload();
  });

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
