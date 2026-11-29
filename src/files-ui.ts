// The page's side of file transfers: the upload button, dropping files on the
// page, saving what the guest's `download` sends, and a note on how it's going.
import type { FileChannel, FileChannelOptions, Progress } from "./files";

/** How long a finished transfer's note stays, and a failed one's. */
const DONE_MS = 6_000;
const FAILED_MS = 20_000;

export interface FilesUiElements {
  /** #files, the note, in src/components/Notes.astro. */
  root: HTMLElement;
  /** #upload and #upload-input in src/components/UploadButton.astro. */
  button: HTMLButtonElement;
  input: HTMLInputElement;
  /** Puts the focus back on the terminal. */
  focus(): void;
}

export interface FilesUi {
  /** What the FileChannel should do with downloads. */
  downloads: Pick<FileChannelOptions, "onDownload" | "onDownloadProgress" | "onDownloadFailed">;
  /** Lets files be uploaded through `channel`. */
  enable(channel: FileChannel): void;
}

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const [value, unit] = bytes < 2 ** 20 ? [bytes / 1024, "KiB"] : [bytes / 2 ** 20, "MiB"];
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${unit}`;
}

/** Has the browser save `data` as `name`. */
function save(name: string, data: Blob) {
  const url = URL.createObjectURL(data);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  // Not straight away: the browser may not have started reading it.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function showFiles({ root, button, input, focus }: FilesUiElements): FilesUi {
  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  const note = (text: string, hideMs?: number) => {
    clearTimeout(hideTimer);
    root.textContent = text;
    root.hidden = false;
    if (hideMs !== undefined) hideTimer = setTimeout(() => (root.hidden = true), hideMs);
  };
  // In whole percent, so a screen reader isn't told about every 4 KiB.
  const progress = (verb: string, { name, done, total }: Progress) => {
    const percent = total > 0 ? Math.floor((100 * done) / total) : 100;
    const text = `${verb} ${name} (${size(total)}): ${percent}%`;
    if (root.hidden || root.textContent !== text) note(text);
  };

  let channel: FileChannel | undefined;
  // One at a time, in the order they were picked.
  let uploading: Promise<void> = Promise.resolve();
  const upload = (files: File[]) => {
    if (files.length === 0) return;
    uploading = uploading.then(async () => {
      const stored: string[] = [];
      const failed: string[] = [];
      for (const file of files) {
        try {
          if (!channel) throw new Error("the guest isn't ready for files yet");
          note(`Uploading ${file.name} (${size(file.size)})…`);
          stored.push(await channel.upload(file, (p) => progress("Uploading", p)));
        } catch (error) {
          const why = error instanceof Error ? error.message : String(error);
          console.warn(`strata: couldn't upload ${file.name} (${why})`);
          failed.push(`${file.name}: ${why}`);
        }
      }
      const paths = stored.map((path) => path.replace(/^\/root\//, "~/"));
      note(
        [
          ...(paths.length > 0 ? [`Uploaded ${paths.join(", ")}.`] : []),
          ...(failed.length > 0 ? [`Couldn't upload ${failed.join("; ")}.`] : []),
        ].join(" "),
        failed.length > 0 ? FAILED_MS : DONE_MS,
      );
    });
  };

  button.addEventListener("click", () => input.click());
  input.addEventListener("change", () => {
    upload([...(input.files ?? [])]);
    // So picking the same file again is a change.
    input.value = "";
    focus();
  });

  // The browser opens a dropped file in place of the page unless it's stopped,
  // so stop it from the start, before uploads are possible. Capturing, since
  // the terminal has listeners of its own.
  const hasFiles = (event: DragEvent) => !!event.dataTransfer?.types.includes("Files");
  // Shows src/components/DropOverlay.astro.
  const dropping = (on: boolean) => document.body.classList.toggle("dropping", on);
  addEventListener(
    "dragover",
    (event) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      event.dataTransfer!.dropEffect = channel ? "copy" : "none";
      dropping(!!channel);
    },
    true,
  );
  addEventListener("dragleave", (event) => {
    // Out of the window, not from one element to another.
    if (event.relatedTarget === null) dropping(false);
  });
  addEventListener(
    "drop",
    (event) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      event.stopPropagation();
      dropping(false);
      upload([...event.dataTransfer!.files]);
      focus();
    },
    true,
  );

  return {
    downloads: {
      onDownload(name, data) {
        save(name, data);
        note(`Downloaded ${name} (${size(data.size)}).`, DONE_MS);
      },
      onDownloadProgress: (p) => progress("Downloading", p),
      onDownloadFailed(name, why) {
        console.warn(`strata: couldn't download ${name} (${why})`);
        note(`Couldn't download ${name}: ${why}.`, FAILED_MS);
      },
    },
    enable(ready) {
      channel = ready;
      button.hidden = false;
    },
  };
}
