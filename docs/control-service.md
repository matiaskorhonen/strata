# The control service

The page talks to the guest over a second serial port: `uart1` in `v86MachineOptions` (`src/guest.ts`), `/dev/ttyS1` in the guest. Nothing is typed into the shell. In the guest, a systemd service, `strata-control` (`images/debian/control/`), reads one request per line from the port, with echo off, and answers on the same port. It handles lines in order, and ignores anything it doesn't recognise, so a bad line never stops the ones after it from being applied.

| Request | What it does | Answer |
| --- | --- | --- |
| `tz <zone> <offset>` | Points `/etc/localtime` at the browser's zone, or a fixed-offset zone if the guest doesn't have it. See [The guest's clock](clock.md). | `tz ok <zone>` or `tz unknown` |
| `<seconds>` | Sets the clock to that Unix time, e.g. `1700000000.123`. See [The guest's clock](clock.md). | `ok <seconds>` |
| `size <cols> <rows>` | Sets the serial console's window size with `stty`. See [The terminal](terminal.md#its-size). | None |
| `disk up` | Mounts the persistent disk at `/root/work`, formatting a blank one first. See [The persistent disk](persistent-disk.md#mounting-it). | `disk ok` or `disk failed` |
| `net up` | Starts `systemd-networkd` and waits up to 30 s for a DHCP lease. See [Networking](networking.md#in-the-guest). | `net ok <address>` or `net failed` |

The page sends them in that order: the zone and time first, resending until the guest answers, and holding the welcome, the prompt and anything typed until it does (`syncClock()` in `src/guest.ts`). Once the clock is set, the service is known to be listening, so the page sends the terminal size, then `disk up`, then `net up`, and the size again whenever the terminal is refitted.

The service has to be waiting on the port when the state is saved, so `pnpm build:state` checks that it answers before saving (see [The guest's clock](clock.md)). `tests/unit/strata-control.test.ts` runs the script on the host against stub tools.
