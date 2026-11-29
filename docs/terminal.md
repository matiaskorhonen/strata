# The terminal

## Its size

The terminal fills the window, less the home page's margins, and ghostty-web's `FitAddon` refits its grid whenever the window changes size. The guest's shell is on a serial port, though, which has no way to learn that size: left alone, `/dev/ttyS0` has no window size set and programs wrap at a width that has nothing to do with the window. So the page also sends `size <cols> <rows>` (`sizeLine()` in `src/guest.ts`) to [`strata-control`](control-service.md) on the control port, which runs `stty -F /dev/ttyS0 cols <cols> rows <rows>`. That sets the console's window size and sends `SIGWINCH` to whatever is in the foreground, so readline and full-screen programs redraw for it. The service doesn't answer, and ignores anything but two whole numbers from 1 to 999.

The page sends it once the clock is set (so the service is known to be listening, and before `net up`, which can hold the port for up to 30 s), then 100 ms after each refit, skipping a size it has already sent. Lines already on the screen aren't rewrapped when the window narrows.

## Typing straight after Enter

Readline turns off the tty's echo while it edits a line, so keystrokes that arrive before the line is accepted reach the next program unseen, and a Ctrl-D among them is passed through as a byte instead of ending input. Echo is back within a few milliseconds of Enter, far quicker than anyone types, so the page doesn't work around it. Playwright is quicker, so the e2e tests wait for readline to accept each line before typing more (`typeLine` in `tests/e2e/terminal.ts`). Measured in Chromium on an Apple Silicon Mac, from the saved state, echo is back 2.5 to 4 ms after Enter, so only a keystroke sent in the same task as the Enter is lost.

## Keys the browser keeps

Some keys never reach the guest from the keyboard:

- Browsers keep a few shortcuts for themselves, and a page can't take them over: on Windows and Linux, Ctrl+W, Ctrl+N and Ctrl+T among them (on a Mac those are Cmd, and Ctrl gets through).
- ghostty-web 0.4.0 leaves Ctrl+V to paste, drops Alt (Alt+F sends `f`), and sends Ctrl+[, Ctrl+I and Ctrl+M as `CSI u` sequences, which the guest's programs don't ask for. It's the same in Chromium, Firefox and WebKit (measured with Playwright, which bypasses the browser's own shortcuts). It sends the other Ctrl+letter keys as it should.
- Touch keyboards have no Esc, Tab, Ctrl, Alt or arrows.

So there's a bar of keys floating in the strip below the terminal (`src/components/KeysBar.astro` and `src/keys.ts`), opened with the button at the bottom right. Whether it's open is remembered; on touch screens it starts out open, with more keys. Its buttons send their bytes the way typing does. **Ctrl** and **Alt** stay down for the next key, from the keyboard or the bar, so any combination can be sent: Ctrl then `[`, or Alt then `f`. They don't apply to pastes, or to what the terminal answers when a program queries it.

Pressing a button leaves the focus in the terminal (or puts it back). The terminal takes Tab, so **Shift+F6** is how to get to the bar without a mouse; from there, the arrow keys move along it, and Esc or Shift+F6 goes back.

On-screen keyboards shrink the visual viewport but not the layout viewport that fixed elements are in, so the page keeps the covered height in `--keyboard`, and the bar and the terminal's bottom stay above it.

The bar is ported from [unkernel](https://github.com/pithings/unkernel)'s (MIT; its notice is in `src/keys.ts`).

## The welcome

Above the first prompt, the page prints a short welcome (built in `src/rubies.ts`): the Rubies with their release dates, a one-liner to try with the newest, where the sample scripts are, whether `~/work` will be kept, how to get files in and out, and where the clock and zone come from. The page writes it to the terminal itself, then sends readline `M-1 C-l`, which redraws the prompt on the next line without clearing the screen. It waits until the guest has set its clock and zone (see [The guest's clock](clock.md)): after a restore, that's as soon as the state is loaded; on a cold boot, once the first prompt arrives.
