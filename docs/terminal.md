# The terminal

The terminal is [wterm](https://wterm.dev): `@wterm/ghostty` runs libghostty (a separate wasm file), and `@wterm/dom` renders its screen as DOM text, so selection, copying and the browser's find work on what's mounted (the screen and the part of the history near it), and assistive technology has something to read. It keeps 10,000 lines of history. Its colours and font are custom properties on `#terminal` in `src/pages/vm/index.astro`: libghostty's palette rather than wterm's own, which the home page's accents match.

Three things wterm does are worked around in `src/main.ts`:

- It sends Shift+Enter as `CSI 13;2u`, which the guest's programs don't ask for, so the page sends Enter.
- It takes Option on a Mac for Meta, and sends `ESC [` for the `[` that many layouts type with Option. The page has the browser type the character instead, so Option isn't Meta on a Mac (the keys bar has Alt).
- Selecting text takes the focus from its textarea, so the page puts it back (and passes on the key) when something is typed.

## Its size

The terminal fills the window, less the home page's margins, and wterm refits its grid whenever the window changes size. The guest's shell is on a serial port, though, which has no way to learn that size: left alone, `/dev/ttyS0` has no window size set and programs wrap at a width that has nothing to do with the window. So the page also sends `size <cols> <rows>` (`sizeLine()` in `src/guest.ts`) to [`strata-control`](control-service.md) on the control port, which runs `stty -F /dev/ttyS0 cols <cols> rows <rows>`. That sets the console's window size and sends `SIGWINCH` to whatever is in the foreground, so readline and full-screen programs redraw for it. The service doesn't answer, and ignores anything but two whole numbers from 1 to 999.

The page sends it once the clock is set (so the service is known to be listening, and before `net up`, which can hold the port for up to 30 s), then 100 ms after each refit, skipping a size it has already sent. Lines already on the screen aren't rewrapped when the window narrows.

The sidebar with the Rubies (the gem in the top bar; `src/components/RubySidebar.astro` and `src/ruby-sidebar.ts`) narrows the terminal where there's room for both, which refits it the same way, and covers part of it on smaller screens. Every version's details are in the page from the start, so looking at one doesn't leave the VM; links to anything else open in a new tab.

## Typing straight after Enter

Readline turns off the tty's echo while it edits a line, so keystrokes that arrive before the line is accepted reach the next program unseen, and a Ctrl-D among them is passed through as a byte instead of ending input. Echo is back within a few milliseconds of Enter, far quicker than anyone types, so the page doesn't work around it. Playwright is quicker, so the e2e tests wait for readline to accept each line before typing more (`typeLine` in `tests/e2e/terminal.ts`). Measured in Chromium on an Apple Silicon Mac, from the saved state, echo is back 2.5 to 4 ms after Enter, so only a keystroke sent in the same task as the Enter is lost.

## Keys the browser keeps

Some keys never reach the guest from the keyboard:

- Browsers keep a few shortcuts for themselves, and a page can't take them over: on Windows and Linux, Ctrl+W, Ctrl+N and Ctrl+T among them (on a Mac those are Cmd, and Ctrl gets through).
- wterm 0.6.1 leaves Ctrl+V to paste, even on a Mac ([vercel-labs/wterm#267](https://github.com/vercel-labs/wterm/issues/267)). On a Mac, Option types characters (see above), so it isn't Meta.
- After Esc, wterm leaves Tab and Shift+Tab to the browser, so that there's a way out of the terminal from the keyboard.
- Touch keyboards have no Esc, Tab, Ctrl, Alt or arrows.

So there's a bar of keys floating in the strip below the terminal (`src/components/KeysBar.astro` and `src/keys.ts`), opened with the button at the bottom right. Whether it's open is remembered; on touch screens it starts out open, with more keys. Its buttons send their bytes the way typing does. **Ctrl** and **Alt** stay down for the next key, from the keyboard or the bar, so any combination can be sent: Ctrl then `[`, or Alt then `f`. They don't apply to pastes, or to what the terminal answers when a program queries it.

Pressing a button leaves the focus in the terminal (or puts it back). The terminal takes Tab (except after Esc), so **Shift+F6** is how to get to the bar without a mouse; from there, the arrow keys move along it, and Esc or Shift+F6 goes back.

On-screen keyboards shrink the visual viewport but not the layout viewport that fixed elements are in, so the page keeps the covered height in `--keyboard`, and the bar and the terminal's bottom stay above it. (wterm refits around the keyboard too, but only counts what's covered of its element, which is then nothing.)

The bar is ported from [unkernel](https://github.com/pithings/unkernel)'s (MIT; its notice is in `src/keys.ts`).

## The welcome

Above the first prompt, the page prints a short welcome (built in `src/rubies.ts`): the Rubies with their release dates, a one-liner to try with the newest, which have an `irb-<version>`, where the sample scripts are, whether `~/work` will be kept, how to get files in and out, and where the clock and zone come from. The page writes it to the terminal itself, then sends readline `M-1 C-l`, which redraws the prompt on the next line without clearing the screen. It waits until the guest has set its clock and zone (see [The guest's clock](clock.md)): after a restore, that's as soon as the state is loaded; on a cold boot, once the first prompt arrives.
