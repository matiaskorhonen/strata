// The VM page's network notice: Turnstile's widget, if it needs a click, and
// what's wrong with the network session, shown only when there's something
// the visitor should know.
import { find } from "./elements";
import type { SessionState } from "./network";

export interface NetworkStatus {
  /** Where Turnstile draws its widget. */
  readonly widget: HTMLElement;
  /** Turnstile needs the visitor to click its widget, or no longer does. */
  interactive(visible: boolean): void;
  /** The session's state changed. */
  session(state: SessionState): void;
}

/** `root` is #network in src/components/NetworkNotice.astro. */
export function showNetwork(root: HTMLElement): NetworkStatus {
  const status = find(root, "#network-status");
  let widgetVisible = false;
  const show = (message?: string) => {
    status.textContent = message ?? "";
    root.hidden = !message && !widgetVisible;
  };
  return {
    widget: find(root, "#turnstile-widget"),
    interactive(visible) {
      widgetVisible = visible;
      show(visible ? "Confirm you're human to turn on the guest's network:" : undefined);
    },
    session(state) {
      if (state === "ok") show();
      else if (state === "failed") {
        show("Networking is unavailable: the check didn't pass. Reload the page to try again.");
      } else if (state === "expired") show("The network session expired; renewing it…");
    },
  };
}
