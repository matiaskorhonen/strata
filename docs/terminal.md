# The terminal

## Its size

The terminal fills the window, less the home page's margins, and ghostty-web's `FitAddon` refits its grid whenever the window changes size. The guest's shell is on a serial port, though, which has no way to learn that size: left alone, `/dev/ttyS0` has no window size set and programs wrap at a width that has nothing to do with the window. So the page also sends `size <cols> <rows>` (`sizeLine()` in `src/guest.ts`) to [`strata-control`](control-service.md) on the control port, which runs `stty -F /dev/ttyS0 cols <cols> rows <rows>`. That sets the console's window size and sends `SIGWINCH` to whatever is in the foreground, so readline and full-screen programs redraw for it. The service doesn't answer, and ignores anything but two whole numbers from 1 to 999.

The page sends it once the clock is set (so the service is known to be listening, and before `net up`, which can hold the port for up to 30 s), then 100 ms after each refit, skipping a size it has already sent. Lines already on the screen aren't rewrapped when the window narrows.

## Typing straight after Enter

Readline turns off the tty's echo while it edits a line, so keystrokes that arrive before the line is accepted reach the next program unseen, and a Ctrl-D among them is passed through as a byte instead of ending input. Echo is back within a few milliseconds of Enter, far quicker than anyone types, so the page doesn't work around it. Playwright is quicker, so the e2e tests wait for readline to accept each line before typing more (`typeLine` in `tests/e2e/terminal.ts`). Measured in Chromium on an Apple Silicon Mac, from the saved state, echo is back 2.5 to 4 ms after Enter, so only a keystroke sent in the same task as the Enter is lost.

## The welcome

Above the first prompt, the page prints a short welcome (built in `src/rubies.ts`): the Rubies with their release dates, a one-liner to try with the newest, where the sample scripts are, whether `~/work` will be kept, how to get files in and out, and where the clock and zone come from. The page writes it to the terminal itself, then sends readline `M-1 C-l`, which redraws the prompt on the next line without clearing the screen. It waits until the guest has set its clock and zone (see [The guest's clock](clock.md)): after a restore, that's as soon as the state is loaded; on a cold boot, once the first prompt arrives.
