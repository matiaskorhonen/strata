// The VM page's sidebar with the Rubies, opened from the gem in its top bar.
// It switches between the list and a version's details in place: following a
// link away from the page would end the VM.
import { find } from "./elements";

export interface RubiesElements {
  /** #rubies-toggle in src/components/RubiesButton.astro. */
  toggle: HTMLButtonElement;
  /** #ruby-sidebar in src/components/RubySidebar.astro. */
  root: HTMLElement;
  /** Puts the focus on the terminal. */
  focus(): void;
}

export function showRubies({ toggle, root, focus }: RubiesElements): void {
  const title = find(root, "#ruby-sidebar-title");
  const back = find<HTMLButtonElement>(root, "#ruby-sidebar-back");
  const body = find(root, "#ruby-sidebar-body");
  const list = find(root, "#ruby-sidebar-list");
  const details = [...body.querySelectorAll<HTMLElement>("[data-version]")];

  /** Shows `shown`'s details, or with undefined, the list. */
  const show = (shown: HTMLElement | undefined) => {
    list.hidden = !!shown;
    back.hidden = !shown;
    for (const version of details) version.hidden = version !== shown;
    title.textContent = shown ? `Ruby ${shown.dataset.version}` : "Rubies";
    body.scrollTop = 0;
  };
  const setOpen = (open: boolean) => {
    root.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
    if (open) title.focus();
    else focus();
  };

  toggle.addEventListener("click", () => setOpen(!!root.hidden));
  find(root, "#ruby-sidebar-close").addEventListener("click", () => setOpen(false));
  root.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.isComposing) return;
    event.preventDefault();
    setOpen(false);
  });

  const linked = (link: HTMLAnchorElement) =>
    link.origin === location.origin ? details.find(({ dataset }) => dataset.path === link.pathname) : undefined;
  for (const link of body.querySelectorAll<HTMLAnchorElement>("a[href]")) {
    if (linked(link)) continue;
    link.target = "_blank";
    link.rel = "noopener";
  }
  body.addEventListener("click", (event) => {
    // Left to the browser, which opens a new tab or window for these.
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const link = (event.target as Element).closest<HTMLAnchorElement>("a[href]");
    const version = link && linked(link);
    if (!version) return;
    event.preventDefault();
    show(version);
    title.focus();
    // The anchors on a version's own page, with RubySidebar.astro's prefix.
    if (link.hash) document.getElementById(`ruby-${version.dataset.version}-${link.hash.slice(1)}`)?.scrollIntoView();
  });
  back.addEventListener("click", () => {
    const path = details.find((version) => !version.hidden)?.dataset.path;
    show(undefined);
    [...list.querySelectorAll("a")].find((link) => link.pathname === path)?.focus();
  });
}
