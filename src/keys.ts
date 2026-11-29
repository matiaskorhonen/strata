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

import { find } from "./elements";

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

/**
 * Whether a keydown on a Mac types a character with Option, which layouts need
 * for the likes of "[", "|" and "@". Option is also reported as Alt, so the
 * character isn't a Meta key. A plain letter or digit is: Option makes other
 * characters of those.
 */
export function typedWithOption(event: Pick<KeyboardEvent, "key" | "altKey" | "ctrlKey" | "metaKey">): boolean {
  const { key, altKey, ctrlKey, metaKey } = event;
  return altKey && !ctrlKey && !metaKey && [...key].length === 1 && !/^[a-z0-9]$/i.test(key);
}

export interface Key {
  /** Its button's data-key. */
  id: string;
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

/** The keys on the bar, in groups. KeysBar.astro renders them. */
export const KEYS: Key[][] = [
  [
    { id: "esc", label: "Esc", data: "\x1b", name: "Escape" },
    { id: "tab", label: "Tab", data: "\t" },
    { id: "ctrl", label: "Ctrl", modifier: "ctrl", name: "Ctrl, for the next key" },
    { id: "alt", label: "Alt", modifier: "alt", name: "Alt (Meta), for the next key" },
  ],
  [
    // Tab and window shortcuts the browser doesn't give up...
    { id: "ctrl-w", label: "^W", data: "\x17", name: "Ctrl+W" },
    { id: "ctrl-n", label: "^N", data: "\x0e", name: "Ctrl+N" },
    { id: "ctrl-t", label: "^T", data: "\x14", name: "Ctrl+T" },
    // ... and wterm leaves this one to paste.
    { id: "ctrl-v", label: "^V", data: "\x16", name: "Ctrl+V" },
    { id: "ctrl-c", label: "^C", data: "\x03", name: "Ctrl+C", touch: true },
  ],
  [
    { id: "left", label: "←", cursor: "D", name: "Left", touch: true },
    { id: "up", label: "↑", cursor: "A", name: "Up", touch: true },
    { id: "down", label: "↓", cursor: "B", name: "Down", touch: true },
    { id: "right", label: "→", cursor: "C", name: "Right", touch: true },
  ],
  ["|", "/", "-", "~"].map((label) => ({ id: label, label, data: label, touch: true })),
];

export interface KeysElements {
  /** #keys in src/components/KeysBar.astro. */
  root: HTMLElement;
  terminal: HTMLElement;
  /** Puts the focus on the terminal. */
  focus(): void;
  /** Sends input to the guest. */
  send(data: string): void;
  /** Whether the guest has asked for application cursor keys (DECCKM). */
  applicationCursor(): boolean;
}

export interface KeysBar {
  /** What to send for what was typed into the terminal, given Ctrl and Alt on the bar. */
  typed(data: string): string;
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

export function showKeys({ root, terminal, focus, send, applicationCursor }: KeysElements): KeysBar {
  const toggle = find<HTMLButtonElement>(root, "#keys-toggle");
  const bar = find(root, "#keys-bar");
  const held: Modifiers = { ctrl: false, alt: false };
  const actions = new Map<HTMLButtonElement, Key>();

  const keys = new Map(KEYS.flat().map((key) => [key.id, key]));
  for (const button of bar.querySelectorAll<HTMLButtonElement>("button")) {
    const key = keys.get(button.dataset.key ?? "");
    if (!key) throw new Error(`the keys bar has no key "${button.dataset.key}"`);
    actions.set(button, key);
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

  // Before the terminal's own handler, which would send Shift+F6 to the guest.
  terminal.addEventListener(
    "keydown",
    (event) => {
      if (!isShortcut(event)) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(true);
      go(buttons[0]);
    },
    { capture: true },
  );

  setOpen(startsOpen());
  root.hidden = false;
  return { typed };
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
