// The keys bar: a floating toolbar over the bottom of the terminal, with keys
// the browser keeps for itself or a touch keyboard doesn't have (see
// docs/terminal.md).
//
// Ported to plain TypeScript, with changes, from unkernel's extra-keys bar
// (its components/Keys.tsx, and applyCtrl() and pressKey() in ui.ts):
//   https://github.com/pithings/unkernel
//   https://github.com/pithings/unkernel/blob/b9db51200e83e0d045ade63ec8f1a6aebdf36189/web/src/components/Keys.tsx
//   https://github.com/pithings/unkernel/blob/b9db51200e83e0d045ade63ec8f1a6aebdf36189/web/src/ui.ts
// which are under the MIT license (its LICENSE-MIT; SPDX-License-Identifier: MIT):
//
//   Copyright (c) 2026 Pooya Parsa <pooya@pi0.io>
//
//   Permission is hereby granted, free of charge, to any person obtaining a copy
//   of this software and associated documentation files (the "Software"), to deal
//   in the Software without restriction, including without limitation the rights
//   to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
//   copies of the Software, and to permit persons to whom the Software is
//   furnished to do so, subject to the following conditions:
//
//   The above copyright notice and this permission notice shall be included in all
//   copies or substantial portions of the Software.
//
//   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
//   IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
//   FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
//   AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
//   LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
//   OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
//   SOFTWARE.

export interface Modifiers {
  ctrl: boolean;
  alt: boolean;
}

/** Ctrl with a key that isn't a letter, as terminals have it. */
const CTRL: Record<string, number> = {
  "@": 0, " ": 0, "2": 0, "[": 27, "3": 27, "\\": 28, "4": 28, "]": 29, "5": 29, "^": 30, "6": 30, "~": 30,
  "_": 31, "-": 31, "/": 31, "7": 31, "?": 127, "8": 127,
};

/**
 * What typing `data` sends with the modifiers held, or undefined if it isn't a
 * single key they can apply to: a paste, or the terminal answering a query.
 * A key that Ctrl makes nothing of (Enter, "ä") is sent as it is.
 */
export function modifyKey(data: string, { ctrl, alt }: Modifiers): string | undefined {
  const cursor = /^\x1b[[O]([ABCDHF])$/.exec(data);
  if (cursor) return ctrl || alt ? `\x1b[1;${1 + (alt ? 2 : 0) + (ctrl ? 4 : 0)}${cursor[1]}` : data;
  if ([...data].length !== 1) return undefined;
  let key = data;
  if (ctrl && /^[a-z]$/i.test(key)) key = String.fromCharCode(key.charCodeAt(0) & 31);
  else if (ctrl && key in CTRL) key = String.fromCharCode(CTRL[key]);
  return alt ? `\x1b${key}` : key;
}

interface Key {
  label: string;
  /** What it sends. */
  data?: string;
  /** A cursor key's final letter: what it sends depends on the terminal's mode. */
  cursor?: string;
  /** A modifier for the next key. */
  modifier?: keyof Modifiers;
  /** Its name, where the label isn't enough. */
  name?: string;
  /** Only where there's no keyboard that has it. */
  touch?: boolean;
}

const KEYS: Key[][] = [
  [
    { label: "Esc", data: "\x1b", name: "Escape" },
    { label: "Tab", data: "\t" },
    { label: "Ctrl", modifier: "ctrl", name: "Ctrl, for the next key" },
    { label: "Alt", modifier: "alt", name: "Alt (Meta), for the next key" },
  ],
  [
    // Tab and window shortcuts the browser doesn't give up...
    { label: "^W", data: "\x17", name: "Ctrl+W" },
    { label: "^N", data: "\x0e", name: "Ctrl+N" },
    { label: "^T", data: "\x14", name: "Ctrl+T" },
    // ... and ghostty-web leaves this one to paste.
    { label: "^V", data: "\x16", name: "Ctrl+V" },
    { label: "^C", data: "\x03", name: "Ctrl+C", touch: true },
  ],
  [
    { label: "←", cursor: "D", name: "Left", touch: true },
    { label: "↑", cursor: "A", name: "Up", touch: true },
    { label: "↓", cursor: "B", name: "Down", touch: true },
    { label: "→", cursor: "C", name: "Right", touch: true },
  ],
  ["|", "/", "-", "~"].map((label) => ({ label, data: label, touch: true })),
];

export interface KeysElements {
  /** #keys, #keys-toggle and #keys-bar in src/components/KeysBar.astro. */
  root: HTMLElement;
  toggle: HTMLButtonElement;
  bar: HTMLElement;
  terminal: HTMLElement;
  /** Sends input to the guest. */
  send(data: string): void;
  /** Whether the guest has asked for application cursor keys (DECCKM). */
  applicationCursor(): boolean;
}

export interface KeysBar {
  /** What to send for what was typed into the terminal, given Ctrl and Alt on the bar. */
  typed(data: string): string;
  /** Handles the terminal's keydown; true if it was the shortcut to the bar. */
  shortcut(event: KeyboardEvent): boolean;
}

const STORED = "strata:keys";

/** Whether the bar was left open; on a touch screen it starts out open. */
function startsOpen(): boolean {
  try {
    const stored = localStorage.getItem(STORED);
    if (stored) return stored === "open";
  } catch {
    // Storage is blocked.
  }
  return matchMedia("(pointer: coarse)").matches;
}

export function showKeys({ root, toggle, bar, terminal, send, applicationCursor }: KeysElements): KeysBar {
  // Not the Terminal's focus(), which does it again a moment later and can take
  // the focus back from the bar.
  const focus = () => terminal.focus();
  const held: Modifiers = { ctrl: false, alt: false };
  const actions = new Map<HTMLButtonElement, Key>();

  for (const [i, group] of KEYS.entries()) {
    if (i > 0) {
      const gap = document.createElement("span");
      gap.className = group.every((key) => key.touch) ? "gap touch" : "gap";
      bar.append(gap);
    }
    for (const key of group) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = key.label;
      // One stop in the tab order; the arrow keys move along the bar.
      button.tabIndex = actions.size === 0 ? 0 : -1;
      if (key.touch) button.className = "touch";
      if (key.name) {
        button.setAttribute("aria-label", key.name);
        button.title = key.name;
      }
      if (key.modifier) button.setAttribute("aria-pressed", "false");
      actions.set(button, key);
      bar.append(button);
    }
  }
  const buttons = [...actions.keys()];

  const hold = (change: Partial<Modifiers>) => {
    Object.assign(held, change);
    for (const [button, { modifier }] of actions) {
      if (modifier) button.setAttribute("aria-pressed", String(held[modifier]));
    }
  };
  const typed = (data: string) => {
    if (!held.ctrl && !held.alt) return data;
    const modified = modifyKey(data, held);
    if (modified === undefined) return data;
    hold({ ctrl: false, alt: false });
    return modified;
  };
  const press = (key: Key) => {
    if (key.modifier) hold({ [key.modifier]: !held[key.modifier] });
    else send(typed(key.cursor ? (applicationCursor() ? "\x1bO" : "\x1b[") + key.cursor : key.data!));
  };

  const setOpen = (open: boolean) => {
    bar.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
  };
  const switchOpen = () => {
    setOpen(!!bar.hidden);
    try {
      localStorage.setItem(STORED, bar.hidden ? "closed" : "open");
    } catch {
      // Storage is blocked: not remembered.
    }
  };
  const activate = (button: HTMLButtonElement, touched: boolean) => {
    const key = actions.get(button);
    if (!key) {
      switchOpen();
      return;
    }
    press(key);
    // A tap leaves the focus where it was, so it doesn't bring up the
    // on-screen keyboard, unless a key has to be typed next.
    if ((!touched || key.modifier) && !terminal.contains(document.activeElement)) focus();
  };
  const buttonOf = (event: Event) => (event.target as Element).closest<HTMLButtonElement>("button");

  // Keep the focus (and so the on-screen keyboard) on the terminal: a mouse
  // press is cancelled at mousedown; a tap is handled at touchend, and
  // cancelling that stops its focus change and click. A touch that moved
  // scrolled the bar.
  let start: { x: number; y: number } | undefined;
  root.addEventListener("mousedown", (event) => event.preventDefault());
  root.addEventListener(
    "touchstart",
    ({ touches }) => (start = touches.length === 1 ? { x: touches[0].clientX, y: touches[0].clientY } : undefined),
    { passive: true },
  );
  root.addEventListener("touchend", (event) => {
    const button = buttonOf(event);
    const end = event.changedTouches[0];
    const from = start;
    start = undefined;
    if (!button || !from || Math.abs(end.clientX - from.x) > 10 || Math.abs(end.clientY - from.y) > 10) return;
    if (event.cancelable) event.preventDefault();
    activate(button, true);
  });
  root.addEventListener("click", (event) => {
    const button = buttonOf(event);
    if (button) activate(button, false);
  });

  // Moving along the bar from a keyboard, and back to the terminal.
  const go = (button: HTMLButtonElement) => {
    for (const other of buttons) other.tabIndex = other === button ? 0 : -1;
    button.focus();
  };
  const isShortcut = (event: KeyboardEvent) =>
    event.key === "F6" && event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey;
  root.addEventListener("keydown", (event) => {
    if (event.key === "Escape" || isShortcut(event)) {
      event.preventDefault();
      focus();
      return;
    }
    const shown = buttons.filter((button) => button.getClientRects().length > 0);
    const at = shown.indexOf(event.target as HTMLButtonElement);
    if (at === -1) return;
    const to = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: -1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    go(shown.at(to % shown.length)!);
  });

  setOpen(startsOpen());
  root.hidden = false;
  return {
    typed,
    shortcut(event) {
      if (!isShortcut(event)) return false;
      setOpen(true);
      go(buttons[0]);
      return true;
    },
  };
}

/**
 * Sets --keyboard on the page to how much of its bottom an on-screen keyboard
 * covers. Keyboards shrink the visual viewport but not the one that fixed
 * elements are laid out in, so they would stay behind it.
 */
export function followKeyboard(): void {
  const viewport = window.visualViewport;
  if (!viewport) return;
  const page = document.documentElement;
  const update = () => {
    // Zoomed in, the visual viewport is also smaller, and moves around.
    const bottom =
      Math.abs(viewport.scale - 1) < 0.01 ? viewport.offsetTop + viewport.height : viewport.height * viewport.scale;
    page.style.setProperty("--keyboard", `${Math.max(0, Math.round(page.clientHeight - bottom))}px`);
  };
  viewport.addEventListener("resize", update);
  viewport.addEventListener("scroll", update);
  addEventListener("resize", update);
  update();
}
