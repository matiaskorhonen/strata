# Strata

A static web page that boots a 32-bit x86 Debian guest in the browser with
[v86](https://github.com/copy/v86) and shows its serial console in a
[ghostty-web](https://github.com/coder/ghostty-web) terminal, logged in as root.

The guest's root filesystem is served lazily over virtio 9p: the page fetches a
JSON index of the filesystem up front, and individual files only when the guest
reads them. The site is built with [Astro](https://astro.build/): the pages
are prerendered static files, plus a small Cloudflare Worker (Astro's, through
[`@astrojs/cloudflare`](https://docs.astro.build/en/guides/integrations-guide/cloudflare/))
that only exists to give the guest an HTTP proxy (see
[Networking](#networking)); everything else works without it.

Instead of booting Linux on every page load, the page restores a snapshot of
the emulator saved at the shell prompt (`state.bin.zst`, about 20 MiB), so it
reaches a prompt in a few seconds. The snapshot is only valid for the exact
image it was saved from: `state.json` records the SHA-256 of the 9p index
(`fs.json`), the v86 version, the guest memory size, the size of its disk and
the kernel command line, plus the size and SHA-256 of the state file itself. The page downloads
and verifies the state before handing it to v86, and if anything doesn't match
what it is about to boot, or the state file is missing or damaged, it logs a
warning and cold boots instead.

Everything the guest writes to its root filesystem lives in memory and is gone
on reload, except under `~/work`, a disk the page keeps in the browser's
IndexedDB (see [The persistent disk](#the-persistent-disk)).

## Prerequisites

- [Docker](https://docs.docker.com/get-docker/) with support for `linux/386`
  images. On Apple Silicon, Docker Desktop runs these under emulation, so the
  first image build is slow (around 20 minutes; later builds reuse the cache).
- Node.js 24.21.0 (see `.node-version`).
- pnpm 12.4.1 (pinned via `packageManager`; `corepack enable` picks it up).

Python is not needed on the host: the v86 image tools run in a pinned Python
container.

## Building

From a clean checkout, this produces a deployable `dist/`:

```bash
pnpm build:all
```

which runs, in order:

| Script | What it does |
| --- | --- |
| `pnpm install --frozen-lockfile` | Installs the pinned npm dependencies. |
| `pnpm fetch:v86` | Fetches the BIOS images into `public/bios/` and v86's image tools into `build/v86/tools/`, from the pinned v86 commit, verifying SHA-256 checksums (`v86.lock.json`). |
| `pnpm build:image` | Builds every Ruby in `rubies/versions.json` (see [Historic Rubies](#historic-rubies)) and stages their install directories in `build/rubies/`, then builds `images/debian/` with `docker build --platform linux/386` (with `build/rubies/` as the `rubies` build context), exports it, strips container-only files, and converts it with `fs2json.py` (index: `public/images/debian/fs.json`) and `copy-to-sha256.py` (content-addressed store: `public/images/debian/flat/`). The export and conversion are skipped when nothing they depend on has changed: the image ID, `filter-rootfs.py`, the two v86 tools and the Python image are hashed into a key recorded in `build/images/debian/conversion.json` after each conversion. Then runs `pnpm build:state`, so the saved state is always rebuilt with the image. |
| `pnpm build:state` | Boots the built image in v86 under Node, waits for the shell prompt on the serial port, checks that the guest's control service is listening and answering (see [The guest's clock](#the-guests-clock)), and saves the emulator state (`public/images/debian/state.bin.zst`, zstd level 19) with its manifest (`state.json`), failing if it's over Workers' 25 MiB limit per static asset (see [Limits](#limits)). Takes about a minute; set `VERBOSE=1` to watch the console. |
| `pnpm build` | Typechecks (see [Type checking](#type-checking)) and runs `astro build`: the prerendered pages, `public/` and the client bundles (in `_astro/`) go to `dist/client/`, and the Worker with its generated `wrangler.json` to `dist/server/`. |

Everything under `public/images/`, `public/bios/`, `build/` and `dist/` is a
build artefact and is not committed.

`dist/client/` can be served by any static file server, at the root of a
host, with networking off:

```bash
python3 -m http.server --directory dist/client 8080
```

## Running locally

After `pnpm fetch:v86` and `pnpm build:image` (or `pnpm build:all`):

```bash
pnpm dev
```

which runs `astro dev` on `http://localhost:4321/`: the pages, and the
`/session` and `/proxy` endpoints in workerd with the bindings from
`wrangler.jsonc` (networking is off until it has the secrets; see
[Networking](#networking)).

The site has two pages, in `src/pages/`, sharing the `<head>` in
`src/layouts/Base.astro`. The home page (`index.astro`, styled with
[WebTUI](https://webtui.ironclad.sh/) in `src/styles/global.css` to match the
terminal's colours and font) describes the project and links to the VM. Its
ASCII-art header is rendered with figlet at build time by
`src/components/Figlet.astro`, so no figlet ships to the browser;
`RubyList.astro` lists the Rubies in `rubies/versions.json`, and
`BootPrompt.astro` is the prompt that Enter runs.
The VM is at `vm/` (`vm/index.astro`, which loads `src/main.ts`); its assets
(`bios/`, `images/`) are at the site root.

Open the printed URL and follow the link to `vm/`; the page restores the saved
state and shows a root shell within a few seconds (a cold boot, when there is no usable state, takes about
half a minute). In the browser console, `strata.emulator` and `strata.term` are
the v86 and ghostty-web instances, `strata.bootMode` is `"state"` or
`"cold"`, and `strata.disk` is the persistent disk (`GuestDisk` in
`src/disk.ts`).

Above the first prompt, the page prints a short welcome: every Ruby in
`rubies/versions.json` with its release date, a one-liner to try with the
newest (its `checks.oneLiner`), where each release's sample scripts are
(`~/samples/<version>/`, see [Historic Rubies](#historic-rubies)), whether
files in `~/work` will be kept, and a note that the clock and time zone come
from the browser. The page writes it to the terminal itself, then sends
readline `M-1 C-l`, which redraws the prompt on the next line without clearing
the screen. It does this once the guest has set its clock and zone (see
below): after a restore, as soon as the state is loaded; on a cold boot, once
the first prompt arrives.

### The guest's clock

The guest's clock and time zone are set from the browser's:

- On a cold boot, the kernel reads the time from v86's RTC, which starts at
  the host's time.
- After a restore, the RTC and the kernel's clock both hold the time the state
  was saved at, and the kernel only reads the RTC at boot. So the machine has a
  second serial port (`uart1` in `v86MachineOptions`, `/dev/ttyS1` in the
  guest), and the page writes `Date.now()` to it, as Unix seconds on one line.
  A systemd service in the guest, `strata-control` (`images/debian/control/`),
  reads lines from `/dev/ttyS1` with echo off, runs `date -s` with each and
  answers `ok <seconds>` on the same port. Nothing is typed into the shell.
- The image and the saved state are in UTC. Before each time line, the page
  sends the browser's IANA zone (`Intl.DateTimeFormat().resolvedOptions()
  .timeZone`) and its current UTC offset as `tz <zone> <offset>`, e.g.
  `tz Asia/Kolkata +0530` (`timezoneLine()` in `src/guest.ts`). The service points `/etc/localtime` at
  `/usr/share/zoneinfo/<zone>`, writes `/etc/timezone` and answers
  `tz ok <zone>`. `TZ` stays unset, so glibc reads `/etc/localtime`, and
  rechecks it on every `localtime()` call: new processes, the bundled Rubies
  and the shell that was already running at the prompt (bash's
  `printf '%(%z)T'`) all see the new zone straight away, without logging in
  again.

The page does this both after a restore and on a cold boot (once the first
prompt is up, so the service is listening), and holds the welcome, the prompt
and anything typed until the `ok` arrives (`syncClock()` in `src/guest.ts`),
sending the zone and time again every second until it does, and giving up
after ten tries. The service handles lines in order, so the `ok` for the time
also means the zone line before it has been dealt with. Without the wait, the
first command could run before the clock was set: `date` itself may have to
come over 9p, and on a slow network a `date +%s` typed at the prompt could beat
the service's `date -s` to it.

The guest sets its clock to the time on the line when it gets to it, so a late
`ok` means a slow clock: on a slow machine the first `ok` after a restore can
come several seconds after the line was sent, while `ln` and `date` load. And
a slow guest builds up a queue of the page's resends, each one applied in
turn, each further behind. If the page let typing through on the first `ok`,
the lines still queued would then set the clock back. So once the guest has
answered anything, the page stops resending on a timer and waits for the `ok`
to the last line it sent. If that comes more than 2 s after the time on it
(`maxLagMs`), it sends the time again at once (the programs are loaded by
then, so this one is quick), up to the same ten lines in all. If no `ok` comes
for ten seconds, it settles for the last one it got. Under 12x CPU throttling
in Chromium, this keeps the guest within about a second of the browser, where
the first `ok` had left it 8 to 20 s slow.

Zone names are checked at both ends, and anything else on the port is
ignored, so a bad line never stops the ones after it from being applied:

- The page sends `-` instead of the name if the browser reports no zone, or
  one that isn't `/`-separated parts of `[A-Za-z0-9_+-]` (no dots, so no
  `..`, and no leading `/`).
- The service checks the same, and that `/usr/share/zoneinfo/<zone>` is a
  readable file.
- If the zone fails those checks, for example a zone newer than the image's
  `tzdata`, the service falls back to the offset. For a whole number of hours
  it uses the fixed-offset `Etc/GMT` zone, whose sign is the POSIX one, the
  opposite of the offset's: `+0400` becomes `Etc/GMT-4`, and `+0000` becomes
  `Etc/UTC`. These exist from `-1200` to `+1400`, and have no DST, so the
  guest keeps the offset the page loaded with even if the clocks change.
- If there's no Etc zone for the offset (a fraction of an hour, as in India or
  Nepal, or anything malformed), the service sets UTC and answers
  `tz unknown`.

The zone files come from Debian's `tzdata`, without `right/` (a second copy
of every zone, with leap seconds, which nothing here uses). Files are fetched
over 9p only when opened, so a visitor downloads only their own zone file (a
few hundred bytes to a few KiB). The cost is in `fs.json`, which every visit
fetches: the 688 entries under `/usr/share/zoneinfo` take 38 KB of it raw and
about 9 KB with zstd -19 (of 591 KB and 127 KB). `tzdata` was already in the
image as a dependency, with `right/` included (1,307 entries, 73 KB raw,
13 KB zstd), so the Dockerfile now names it and dropping `right/` makes
`fs.json` smaller than before.

The service has to be waiting on the port when the state is saved, so
`build-state.mjs` checks it before saving: it sends 2000-01-01, waits for the
answer and for `date` to say 2000, then sends `tz Asia/Kolkata` with the
current time and checks that both `date +%z` and the running shell's
`printf '%(%z)T'` say `+0530`, then sends `tz UTC` and checks for `+0000`, so
the state is saved in UTC. It drops the page cache before this rather than
after, so `date`, `ln` and the UTC zone file are already in the guest's memory
after a restore.

### The terminal's size

The terminal fills the window, less the home page's margins, and ghostty-web's
`FitAddon` refits its grid whenever the window changes size. The guest's shell
is on a serial port, though, which has no way to learn that size: left alone,
`/dev/ttyS0` has no window size set and programs wrap at a width that has nothing to
do with the window. So the page also sends `size <cols> <rows>` (`sizeLine()`
in `src/guest.ts`) to `strata-control` on the control port, which runs
`stty -F /dev/ttyS0 cols <cols> rows <rows>`. That sets the console's window
size and sends `SIGWINCH` to whatever is in the foreground, so readline and
full-screen programs redraw for it. The service doesn't answer, and ignores
anything but two whole numbers from 1 to 999.

The page sends it once the clock is set (so the service is known to be
listening, and before `net up`, which can hold the port for up to 30 s), then
100 ms after each refit, skipping a size it has already sent. Lines already on
the screen aren't rewrapped when the window narrows.

### The persistent disk

The guest has one disk, v86's `hda` (`/dev/sda` in the guest): 256 MiB, ext4
with no partition table, mounted at `/root/work` (`~/work`). Its contents are
stored in the browser's IndexedDB, in a database called `strata-disk` for this
site only, so files there are still there on the next visit, in this browser.
Nothing leaves the browser: there's no export, and no syncing between
browsers or devices. Clearing the site's data in the browser erases it.

**How it's stored.** `GuestDisk` (`src/disk.ts`) is the buffer v86 reads and
writes. It holds the whole disk in memory as 64 KiB blocks, loaded from the
database when the page opens; blocks that were never written, or are all
zeros again, read as zeros and take no space, so a new disk costs nothing and
formatting it stores about 0.4 MiB. Writes are acknowledged to the guest at
once and written behind: one `readwrite` transaction (with strict durability)
for every block changed in the last second, and again whenever the page is
hidden or closed (`visibilitychange`, `pagehide`). A block only counts as
stored once its transaction has committed; if one fails (out of quota, say),
the page says so in the top bar and tries again five seconds later. A
`meta` record holds the format version, disk size and block size, and a disk
made for different ones is refused rather than reused; reset it to start
again.

**The data-loss window.** v86 doesn't pass the guest's cache flushes to the
buffer (its ATA `FLUSH CACHE` only raises an interrupt), so a guest `sync` or
`fsync` can't wait for IndexedDB. Instead, the guest mounts the disk with
`commit=1` and writes dirty pages back after a second
(`vm.dirty_expire_centisecs` and `dirty_writeback_centisecs` set to 100), and
the page commits a second after that. So something written in the last two
or three seconds before the tab is closed or crashes may be lost; ext4's
journal keeps the filesystem itself consistent, and `e2fsck -p` runs before
every mount.

**One tab at a time.** Two tabs writing to one disk would corrupt it, so the
page takes a Web Lock (`strata-disk`, `ifAvailable`) before it opens the
database, and holds it until the tab closes. A second tab gets a blank disk
that lives only in memory, and says why at the top of the page. So does a page
that can't open IndexedDB at all (some private modes, blocked storage, an
`open()` that hangs for 5 s), or a browser without Web Locks: the guest still
boots, `~/work` works for that visit, and the welcome says the files won't be
kept. Another tab upgrading or deleting the database makes this one let go of
it and say so, rather than block it.

**Resetting it.** The *reset* link at the top right of the VM page asks for
confirmation, deletes the database and reloads, and the guest formats a new
disk. Only the tab holding the disk can reset it.

**Saved states.** The guest kernel only finds disks that were there when it
booted, so `build:state` attaches a blank, memory-only disk of the same size
(through `v86MachineOptions()`, which the page uses too, and which refuses a
disk of another size), checks the guest found it at `/dev/sda` and that
nothing has it mounted, and records its size in `state.json`. A state built
with another disk size, or none, isn't restored. `GuestDisk.get_state()` saves
nothing of the disk, and its `set_state()` ignores what it's given, so
restoring the state never replaces what's stored. With a disk attached, v86
puts it first in the BIOS boot order, which doesn't matter here: the kernel
is loaded from the 9p filesystem, not booted by the BIOS.

**Mounting it.** Once the clock is set, the page sends `disk up` to
`strata-control`, before `net up`. It flushes the disk's buffers (after a
restore, the guest may still have cached blocks of the blank disk the state
was built with), and looks at it with `blkid -p`: an ext4 filesystem is
checked with `e2fsck -p` and mounted; a disk with no filesystem and nothing
but zeros in its first MiB is formatted with `mkfs.ext4` first; anything else
is left alone and the answer is `disk failed`. It answers `disk ok` or `disk
failed`, and just `disk ok` if the disk is already mounted. The state is
saved with the tools this runs, and the ext4 module, already loaded, so
mounting takes about a second and a half after a restore, and about two the
first time (with the format). The prompt doesn't wait for it, so a command
typed in that moment sees the empty `/root/work` underneath. The kernel finds
v86's PIIX3 IDE controller through `ata_piix`, which udev loads from the root
filesystem, so the initramfs doesn't need it.

Browsers may evict an origin's IndexedDB under storage pressure. After the
first write is stored, the page asks for persistent storage
(`navigator.storage.persist()`; Firefox asks the user, Chrome decides by
itself), and hovering over the top bar shows how much the site is using
(`navigator.storage.estimate()`).

### Networking

The guest can make plain HTTP requests to the outside world, so Ruby 1.0's
`TCPsocket` (or bash's `/dev/tcp`) can fetch something real:

```bash
exec 3<>/dev/tcp/example.com/80; printf 'GET / HTTP/1.0\r\nHost: example.com\r\n\r\n' >&3; cat <&3
```

**Backend.** The guest has a virtio NIC (`net_device` in `v86MachineOptions`)
behind v86's `fetch` backend, which emulates a tiny network in the page:
DHCP hands out `192.168.86.100` with `192.168.86.1` as the gateway and DNS
server, DNS answers every name with `192.168.87.1`, and a TCP connection to
port 80 on any address is read as an HTTP request and replayed with `fetch()`
to the URL its request line and `Host` header name. Nothing but HTTP gets out:
no HTTPS from the guest, no other ports, no UDP. On an `https:` page, v86 turns
the guest's `http://` URLs into `https://` ones, so the guest talks plain HTTP
while the request leaves over TLS (and an upstream redirect from `http` to
`https` just works). The alternatives were `wsproxy`, which needs raw
Ethernet and a TAP device on a server, and `wisp`, which would run on Workers
but runs into the per-invocation cap on outbound connections, `connect()`
being unable to reach Cloudflare IPs, and deploys dropping long-lived
WebSockets. `fetch` needs nothing but HTTP, which is all the guest needs.

**Proxy.** A browser can't `fetch()` arbitrary sites (CORS), so v86 sends
every request to `/proxy?url=<target>` (its `cors_proxy` option), an Astro
endpoint in the site's Worker, on the same origin as the page
(`src/pages/proxy.ts` and `session.ts`, thin wrappers around the handlers in
`src/server/`; the assets are served without running the Worker). Same
origin means no CORS headers or preflights, and the session can be a cookie.
The proxy:

- only answers the page's own `fetch()`es: `Sec-Fetch-Site: same-origin` and
  `Sec-Fetch-Dest: empty`, so not other sites, and not a navigation or an
  embed on ours;
- needs a valid session (below), and answers `401` with `X-Strata-Session:
  missing`, `invalid` or `expired` otherwise;
- rate limits on the session ID with the Workers rate limiting binding: 120
  units a minute, a `GET` or `HEAD` costing 1 and anything else 5. These
  limits are counted per Cloudflare location, so they're approximate;
- forwards at most 1 MiB of request body (`MAX_BODY_BYTES` in
  `src/server/proxy.ts`, with the other limits);
- answers `504` if the upstream hasn't sent its response headers within 30 s
  (`HEADERS_TIMEOUT_MS`), counting every redirect and DNS lookup, and cuts the
  response body off if it isn't all there 120 s after the headers
  (`BODY_TIMEOUT_MS`), so a stalled or trickling upstream can't hold a request
  open (Workers set no time limit of their own on a subrequest, nor on a
  request whose client is still connected). It also cancels the upstream
  request when the guest's request goes away (`request.signal`; this doesn't
  fire under `wrangler dev`, so only the unit tests cover it);
- only fetches `http:` and `https:` URLs without credentials, whose host
  passes the checks below, and follows redirects itself, up to five, checking
  every hop (303 turns a `POST` into a `GET`, as does 301 or 302; 307 and 308
  keep the method and body);
- drops `Cookie`, `Referer`, `Origin`, `Forwarded`, `X-Forwarded-*`,
  `X-Real-IP`, `CF-*` and `Sec-*` from the request, and `Set-Cookie`, HSTS,
  CSP, `Alt-Svc`, `Clear-Site-Data`, CORS, `Link`, `Refresh` and reporting
  headers from the response. Responses get `Content-Security-Policy: sandbox;
  default-src 'none'`, `nosniff` and `no-store`, so an upstream page can
  never act as one of ours. So the session cookie never reaches an upstream,
  and an upstream's cookies never reach our origin.

**Allowlist.** Off by default. If `ALLOWED_HOSTS` (a var in
`wrangler.jsonc`) is empty or unset, any public host is allowed; set it to
hostnames separated by commas to allow only those (exact matches, ignoring
case and a trailing dot). Some targets are refused either way, including when
a redirect points at them: the proxy's own hostname (so it can't call itself),
IP literals (every IPv4 spelling the URL parser accepts, and IPv6), `localhost`
and `*.localhost`, `*.local`, `*.internal`, and single-label names.

Names are checked by what they resolve to as well, since a public name can
point anywhere (`127.0.0.1.nip.io`, a domain set to `10.0.0.1`). Cloudflare
doesn't document what a Worker's `fetch()` does with a name that resolves to
a private or loopback address, so the proxy doesn't rely on the edge to refuse
it: before every hop, it looks up the hostname's A and AAAA records with
Cloudflare's DNS over HTTPS (`cloudflare-dns.com/dns-query`,
`src/server/dns.ts`) and refuses the hop (`403`, "resolves to a non-public
address") if any address is loopback (`127/8`, `::1`), private (`10/8`,
`172.16/12`, `192.168/16`, ULA `fc00::/7`), link-local (`169.254/16`,
including the metadata address `169.254.169.254`, and `fe80::/10`), CGNAT
(`100.64/10`), `0/8`, IPv4-mapped IPv6 (`::ffff:0:0/96`), multicast, or in any
other range IANA lists as not globally reachable (documentation, benchmarking,
reserved). NAT64 and 6to4 addresses are judged by the IPv4 address in them. A
name with no addresses, or a lookup that fails, gets a `502`. Cloudflare's
resolver follows the CNAMEs and answers SERVFAIL for a loop, but the proxy
doesn't take its answer on trust either: it follows the chain itself from the
name it asked for, ignoring records off it, and fails the lookup on a loop,
more than 8 CNAMEs (`MAX_CNAME_CHAIN`), a name with two CNAMEs, more than 64
records, an answer over 64 KiB (read no further) or a truncated one. The
lookups count towards the 30 s headers deadline above. The check runs
even for allowlisted hosts. It can't rule out DNS rebinding entirely, since
`fetch()` resolves the name again itself, but both lookups go to Cloudflare's
resolver. The Worker also has the `global_fetch_strictly_public`
compatibility flag, so a `fetch()` to another hostname on its own zone goes
out as if from the public Internet, through that zone's Workers and security
settings, rather than straight to its origin. (The flag does nothing under
local workerd, so the tests can't cover it.)

With the allowlist off, Turnstile and the rate limit are the only protection against
abuse, so watch the Worker's logs (observability is on; each request logs the
first 8 characters of its session ID, the method, the target and the status)
after launch, and turn the allowlist on if anything odd shows up.

**Sessions.** Before booting, the page asks `GET /session` for the Turnstile
site key. If that fails (a plain static server, or a Worker or `astro dev`
without the keys and secrets), networking is off: the guest still has
its NIC, which is part of the saved state, but no backend behind it, and the
page doesn't bring it up. Otherwise the page renders a Turnstile widget in
managed mode, which stays invisible unless Turnstile wants a click (then it
shows in the bottom-right corner), and doesn't hold up the boot. It POSTs the
token to `/session`, and the Worker checks it with `siteverify`, requiring
`success` and that `hostname` is the request's own (or `TURNSTILE_HOSTNAME`,
for tests: Turnstile's test keys always say `example.com`). It then sets a
stateless session cookie, `strata_session`: a random ID and an expiry an hour
away, signed with HMAC-SHA256 under `SESSION_SECRET` (`HttpOnly; Secure;
SameSite=Strict; Path=/proxy; Max-Age=3600`). Nothing is stored on the
server.

**Expiry.** v86 builds the proxy URL afresh for every request, and the
session is a cookie, so a session can be renewed without touching the
emulator. Five minutes before it runs out, the page resets the widget, which
solves a new challenge and gets a new cookie. If a request still comes back
`401` with `X-Strata-Session` (a laptop that slept through the renewal, say),
the guest sees the `401`, and the page notes it in the corner and renews.

**In the guest.** The image has `systemd-networkd` (part of bookworm's
`systemd`) configured to DHCP on any Ethernet interface
(`images/debian/network/`), but disabled, so DHCP never runs at build time or
while the state is saved: a restored guest would otherwise keep a lease from
the build. Once the page has set the clock (see above), it writes `net up` to
the same port, and `strata-control` starts `systemd-networkd` (or restarts it
if it's already running: `networkctl reconfigure` needs D-Bus, which the
guest doesn't have), waits for an address with
`systemd-networkd-wait-online` (30 s at most), points `/etc/resolv.conf` at
the DNS server from the lease, and answers `net ok <address>` or `net
failed`. As with the time, anything unrecognised on the port is ignored, and
the lines after it are still applied. The page doesn't hold the prompt for
this; a request made in the first second or two after the prompt appears may
find the network still coming up. `pnpm build:state` checks that the guest
has a NIC besides `lo` and that `systemd-networkd` is inactive when the state
is saved. v86 normally gives a restored NIC a new random MAC, which the guest
wouldn't notice, so the page and the state builder pass
`preserve_mac_from_state_image`: fetch-backend guests can't see each other,
so they can all share the build's MAC. The image also gets `netbase`
(`/etc/protocols` and `/etc/services`), without which Ruby 1.0's `TCPsocket`
fails with "no such proto tcp". Ruby 0.95 has no socket extension at all.

v86's DHCP server (in 0.5.476) puts the lease time (option 51) in its ACK
but not in its OFFER, and `systemd-networkd` ignores an offer without one
("received lease lacks address, server address or lease lifetime"), so the
`.network` file sets `FallbackLeaseLifetimeSec=forever`, which is what it's
for.

**Setting it up.** The Turnstile widget is `strata` on the Cloudflare
account (managed mode, hostname `strata.matias.workers.dev`; add a custom
domain there too if one is added), and its site key is `TURNSTILE_SITE_KEY`
in `wrangler.jsonc`. The Worker also needs two secrets, the widget's secret
key (from the widget's settings in the dashboard) and a random session key:

```bash
pnpm exec wrangler secret put TURNSTILE_SECRET_KEY
```

```bash
openssl rand -base64 32 | pnpm exec wrangler secret put SESSION_SECRET
```

Until all three are set, `/session` and `/proxy` answer `503` and the page
runs with networking off. Changing `SESSION_SECRET` ends every session.

**In development.** `astro dev` (and `astro preview`) read vars and secrets
from `.dev.vars`, which is ignored by git. To work on networking locally, use
the e2e tests' settings, Turnstile's always-pass test keys, and start the
fixture server that `fixture.test` and `other.test` go to:

```bash
cp tests/e2e/network/open.env .dev.vars
```

```bash
node tests/e2e/network/fixture-server.mjs 8790
```

Then, after restarting `pnpm dev`, `exec 3<>/dev/tcp/fixture.test/80` and an
HTTP request in the guest reach the fixture through `/proxy`. The fixture
server also does the proxy's DNS (`TEST_DOH_URL`, `tests/support/doh.ts`),
which knows only the test hosts, so real sites don't resolve with these
settings; drop `TEST_DOH_URL` from `.dev.vars` to use Cloudflare's DNS and
reach them instead. Delete `.dev.vars` to turn networking off again.

### Typing straight after Enter

While bash's readline is editing a line it turns off the tty's echo, and it
turns it back on when the line is accepted. Keystrokes that arrive in between
reach the next program but are never shown, and a Ctrl-D among them is passed
through as a byte instead of ending input. Measured in Chromium on an Apple
Silicon Mac, from the saved state, by sending a keystroke on every event-loop
turn after Enter: echo is back 2.5 to 4 ms after Enter, the same for `cat` as
for the first `ruby-0.95` (whose 9p fetches come later, after bash forks). Only
a keystroke sent in the same task as the Enter is lost. That's far quicker
than anyone types, so the page doesn't work around it. Automated typing is a
different matter: Playwright sends a whole line and a Ctrl-D in about 10 ms,
before the guest has even echoed the command, so the e2e tests wait for
readline to accept the line before typing more (see `countAcceptedLines` in
`tests/e2e/terminal.ts`).

## Type checking

```bash
pnpm typecheck
```

runs `wrangler types`, which writes `worker-configuration.d.ts` (the Workers
runtime and the bindings in `wrangler.jsonc`; not committed), then `tsc`
twice: `tsconfig.json` for the browser code, tests and configs, and
`tsconfig.worker.json` for the endpoints and `src/server/` against the Workers
runtime, whose globals would clash with the DOM's. `pnpm build` runs it first.
`.astro` files aren't type checked yet: `astro check` (`@astrojs/check`)
doesn't support TypeScript 7.

## Tests

```bash
pnpm test
```

runs the Vitest unit tests (`tests/unit/`) and the Worker's integration
tests (`tests/integration/`), with the config in `vitest.config.ts`. `strata-control.test.ts` runs the guest's
`strata-control` script on the host, with a temporary directory for `/`, a stub
`date`, stubs for `systemctl` and `systemd-networkd-wait-online` that
hand out a fake lease, and stubs for the disk tools (`blkid`, `mkfs.ext4`,
`e2fsck`, `mount`...) with a file standing in for `/dev/sda`.
`disk.test.ts` covers `GuestDisk` and its IndexedDB store against
[`fake-indexeddb`](https://github.com/dumbmatter/fakeIndexedDB): reads and
writes across blocks, zeros for unwritten blocks, write-behind and its
coalescing, blocks staying dirty when a transaction fails or they're written
again mid-flush, reading back after a reload, refusing a disk made for
another format or size, an `open()` that never settles, another tab deleting
the database, and the lock (also with Node's own `navigator.locks`). The `worker-*`
tests cover session signing and checking (valid, expired, tampered,
malformed), the host checks with the allowlist off and on, header stripping
and redirect handling. `tests/integration/worker.test.ts` runs the
handlers under `wrangler dev` (with `worker.ts`, a test-only entry that routes
`/session` and `/proxy` to them, and its own config, `wrangler.test.jsonc`,
without Astro or assets and with a limit of 10, so it needs no build) against
a local fixture server, with Turnstile's always-pass and always-fail test
keys. The fixture server also stands in for `siteverify`
(`TEST_SITEVERIFY_URL`, a test-only var, and `tests/support/siteverify.ts`,
which answers as Cloudflare does for the test keys), except in "against
Cloudflare's siteverify", which checks the always-pass and always-fail keys
with the real one, so those two tests need the internet. It answers DNS over
HTTPS too (`TEST_DOH_URL`, another test-only var, and `tests/support/doh.ts`:
the test hosts resolve to a public address, `rebind.test` to loopback), except
in "against Cloudflare's DNS", which uses the real one, so it needs the
internet as well, and checks that `127.0.0.1.nip.io` is refused. Shorter
timeouts (`TEST_PROXY_TIMEOUTS`) let it check the `504` for an upstream that
never answers, and that a body trickling past its deadline is cut off.
`worker-handle-session.test.ts` covers what a real `siteverify` can't be made
to do, with a stubbed `fetch()`: being unreachable or answering garbage, an
unexpected hostname, and bad tokens and bodies. After `pnpm build`, it also runs the real Worker
(`dist/server/wrangler.json`) and checks that Astro passes the proxy's
responses through untouched (status, including 404 and 304, headers and
body), doesn't apply its own CSRF check, doesn't redirect `/session` or
`/proxy`, and serves the 404 page for anything else; without a build, that
part is skipped. (Not under wrangler's
`createTestHarness`: its outbound `fetch()` follows redirects even with
`redirect: "manual"`, so it can't test the checks on each hop.)

```bash
pnpm exec playwright install chromium
```

```bash
pnpm test:e2e
```

runs the Playwright end-to-end tests (`tests/e2e/`) against `astro dev`.
They need the guest image built first, and `pnpm build` too for the
`network` project (`network.spec.ts`), which runs against the real build,
`dist/server/wrangler.json`, under `wrangler dev`: allowlist off on port 8787
and on at 8788, with Turnstile's always-pass keys (`tests/e2e/network/*.env`).
Those tests stub Turnstile's widget script and block every other request to
Cloudflare, and the fixture server answers for `siteverify`, so they don't
depend on Turnstile; one test, tagged `@real-turnstile`, runs the real widget
and `siteverify` against a third Worker at 8789 (`real-turnstile.env`, which
needs the internet). `fixture.test` and
`other.test` sent to a local fixture server (`TEST_UPSTREAM_OVERRIDES`, a
test-only var: the host checks still see the name the guest used, though the
fixture sees its own address as `Host`, so the tests tell requests apart by
path). It checks
that after a restore and after a cold boot the guest gets an address and
fetches from the fixture with bash's `/dev/tcp`; that with the allowlist on an
unlisted host gets a `403` from the proxy and a listed one works, and with it
off both work; that `*.local` names, a name that resolves to loopback and
the proxy's own hostname are refused; and that every Ruby with a
`checks.http` fetches the fixture. They load the page, check that it
reaches the shell prompt from the saved state without printing any kernel boot
messages, that the welcome names every version in `rubies/versions.json`, that
the guest's `date +%s` is within 5 seconds of the browser's clock (also with
every 9p file delayed by 1.5 s, in `clock.spec.ts`), and that
`uname -m` prints `i686`, and exercise line editing and Ctrl-C. The Ruby tests
run each version in `rubies/versions.json` with `-e`, with a script typed on
stdin and ended with Ctrl-D, interrupt a busy loop with Ctrl-C, and run its
first `checks.samples` script from `~/samples/<version>/`, using the
code and expected output from its `checks`. The fallback tests serve a
`state.json` with the wrong index hash, a missing state file and a corrupted
one, and check that the page cold boots each time, with the welcome and the
right time and zone. The disk tests (`disk.spec.ts`) write a file to `~/work`
after a restore, reload into a cold boot and read it back, write another, and
read that back after a restore; check that a second tab gets a memory-only
disk and says so, and gets the disk once the first tab is gone; that reset
empties it; and that with IndexedDB failing, the guest still boots with a disk
and the page says the files won't be kept. The time zone tests (`timezone.spec.ts`) run the page with
Playwright's `timezoneId` set to `Asia/Kolkata` (+05:30) and to
`America/New_York` (which has DST), and check `date +%z`, that the guest's
local time is what the browser makes of the guest's own Unix time (so a guest
clock a few seconds slow can't fail it at a minute boundary), `date +%Z` (where Chromium gives an abbreviation),
`/etc/timezone`, `date +%s` (still the browser's Unix time), and the offset of
`Time.now` in every Ruby (its `checks.localOffset`). They also make the page
see a zone name the guest doesn't know: in `Asia/Dubai` (+04:00) the guest
should use `Etc/GMT-4`, and in `Asia/Kolkata` (+05:30), UTC.

Set `BASE_URL` to run them against a server that's already running instead of
starting `astro dev`, such as the Workers runtime locally (see
[Deployment](#deployment)) or the live site:

```bash
BASE_URL=http://localhost:8787/ pnpm test:e2e
```

## Continuous integration

GitHub Actions (`.github/workflows/ci.yml`) runs on every pull request and
every push to `main`, on x86_64 runners, where `linux/386` containers run
natively (the workflow fails if a QEMU handler for i386 is registered). The
`image` job runs on `ubuntu-24.04` rather than `ubuntu-latest`: on the Ubuntu
26.04 runner image, Docker's seccomp profile makes `socket()` fail for i386
binaries, so `apt-get update` can't reach the mirrors. `pnpm/setup` installs Node from `.node-version` and pnpm
from `packageManager`, runs a frozen-lockfile `pnpm install`, and caches the
pnpm store.
There are three jobs:

| Job | Steps |
| --- | --- |
| `check` | `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm test` |
| `image` | `pnpm fetch:v86`, `pnpm test:ruby`, `pnpm build:image` (including the saved state), `pnpm build`, then `pnpm test:e2e` in Chromium. On pushes to `main`, uploads `dist/` as the `dist` artifact. |
| `deploy` | Pushes to `main` only, after `check` and `image` pass: deploys the `dist` artifact to Cloudflare Workers, then smoke checks the live site (see [Deployment](#deployment)). |

The `image` job caches Docker layers in the GitHub Actions cache, so an
unchanged guest image and Rubies aren't rebuilt from scratch. The build
scripts do this when `STRATA_DOCKER_CACHE` is set to a cache backend such as
`type=gha`: they then build with `docker buildx build` (on the builder named
by `BUILDX_BUILDER`) with `--cache-from`/`--cache-to`, a scope per image, and
`--load`. Unset (the default locally), they run a plain `docker build`. CI
uses a `docker-container` buildx builder, since the default `docker` driver on
its runners can't export a cache.

The job also caches the 9p conversion (`fs.json`, `flat/` and
`build/images/debian/conversion.json`), keyed on the conversion key described
under `pnpm build:image`. It restores the newest one before the build, and
saves a new one only when the conversion actually ran. The saved state is
still rebuilt on every run, which also checks that the image boots.

Both Dockerfiles run `apt-get update --error-on=any`, so an unreachable or
changed bookworm mirror fails at the fetch with the mirror's error rather than
later as a missing package. When the e2e tests fail, the Playwright HTML report and traces are
uploaded as the `playwright-report` artifact.

## Deployment

The site is deployed to [Cloudflare Workers static
assets](https://developers.cloudflare.com/workers/static-assets/) as a Worker
named `strata` (`wrangler.jsonc`): the files in `dist/client/`, plus Astro's
Worker in `dist/server/`, which only runs for what isn't an asset: `/session`
and `/proxy` (see [Networking](#networking)), and the 404 page. It lives at
<https://strata.matias.workers.dev/>, on the Matias Korhonen Cloudflare
account. To use a custom domain, add it as a `routes` entry with
`"custom_domain": true` in `wrangler.jsonc` and update `SITE_URL` (below).

Deploys only happen from CI, never from a laptop: every push to `main` whose
`check` and `image` jobs pass runs the `deploy` job, which deploys exactly the
`dist/` that the e2e tests ran against with `wrangler deploy --config
dist/server/wrangler.json`. That config is the one `astro build` generates from
`wrangler.jsonc`, so the vars and the rate limit are fixed at build time (to
build for a [Wrangler
environment](https://developers.cloudflare.com/workers/wrangler/environments/),
set `CLOUDFLARE_ENV` for `astro build`, not `--env` for the deploy). Wrangler uploads
only the files Cloudflare doesn't already have (by content hash), so a deploy
that doesn't change the image uploads a few small files. The new version goes
live all at once, so a visitor never gets an `fs.json` or state that points at
`flat/` files that aren't there yet. After deploying, the job checks the cache
headers below with `curl -I` and runs `tests/e2e/boot.spec.ts` against the
live site (restore from the saved state, the welcome, the clock, `uname -m`).

### Caching

`public/_headers` (copied into `dist/client/`, read by Workers at deploy time
and not served) sets the cache headers for assets, and the Cloudflare adapter
adds the rule for Astro's bundles. They don't apply to the Worker's responses:

| Path | `Cache-Control` |
| --- | --- |
| `images/<guest>/flat/*` (named by content SHA-256) and `_astro/*` (hashed by Astro) | `public, max-age=31536000, immutable` |
| Everything else: `index.html`, `fs.json`, `state.json`, `state.bin.zst`, `bios/*` | Workers' default, `public, max-age=0, must-revalidate`, with an `ETag` |

`src/boot.ts` fetches `fs.json`, `state.json` and the state with
`cache: "no-cache"`, so a repeat visit revalidates them and gets `304 Not
Modified` for any that haven't changed, rather than downloading the 17 MiB
state again; after a deploy that changes them, it gets the new ones. The
`.bin.zst` files have no registered type, so they're served as stored, with
no `Content-Encoding` (checked under `wrangler dev`), and v86 gets the zstd
bytes it decompresses itself; Cloudflare only compresses text-like types. `public/.assetsignore` keeps stray files
such as `.DS_Store` out of the deployment.

### Limits

Workers static assets allows 20,000 files per version on the free plan
(100,000 on paid) and 25 MiB per file. `dist/client/` has about 8,200 files, nearly
all in `flat/`, and its largest file is the 20 MiB saved state. Each Ruby only
adds the files that differ from what's already in the store, so the file
count grows slowly, but a much larger guest
image would need the store moved to R2. `pnpm build:state` fails if the
compressed state comes out over 25 MiB (`MAX_ASSET_BYTES` in `src/state.ts`),
rather than leave it for `wrangler deploy` to refuse.

A deploy replaces the whole set of files, so a `flat/` file that a new image no
longer contains is gone as soon as the deploy is live. A page loaded just
before such a deploy can then fail to read that file. Unchanged files keep
their names across builds, so this only affects files that changed in that
image rebuild, and reloading the page fixes it.

### Running it under Workers locally

```bash
pnpm build
```

```bash
pnpm preview
```

runs the build with `astro preview`, in workerd, on `http://localhost:4321/`,
with the same asset handling and `_headers` rules as production, and the
Worker. It takes vars and secrets from `.dev.vars`, like `astro dev`. To give
the build other settings, run it with `wrangler dev` instead, e.g. with
Turnstile's test keys as the e2e tests do:

```bash
pnpm exec wrangler dev --config dist/server/wrangler.json --env-file "$PWD/tests/e2e/network/open.env"
```

The env file's path must be absolute: wrangler reads a relative one from
`dist/server/` and ignores it without a word if it isn't there. Its
`TEST_UPSTREAM_OVERRIDES` only affects `fixture.test` and `other.test`, and
its `TEST_DOH_URL` resolves only the test hosts; start
`node tests/e2e/network/fixture-server.mjs 8790` for those.

### Credentials

The `deploy` job runs in the `production` GitHub environment and reads:

| Name | Kind | What it is |
| --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | Environment secret | A Cloudflare API token with the **Account → Workers Scripts → Edit** permission for the account (the "Edit Cloudflare Workers" template works; add **Zone → Workers Routes → Edit** for the zone if a custom domain is added). |
| `CLOUDFLARE_ACCOUNT_ID` | Environment secret | The Cloudflare account ID. |
| `SITE_URL` | Repository or environment variable | The live site's URL, `https://strata.matias.workers.dev/`, for the smoke checks and the environment link. |

To set it up: create the `production` environment under the repository's
**Settings → Environments** (optionally limited to the `main` branch), add the
two secrets to it, and set `SITE_URL`. The Worker's own secrets
(`TURNSTILE_SECRET_KEY` and `SESSION_SECRET`) live on Cloudflare, not in
GitHub, and survive deploys; see [Networking](#networking).

## Historic Rubies

Old Ruby releases are built separately from the guest image, for 32-bit x86
in an `i386/debian:bookworm` container (`rubies/Dockerfile`). Each one comes
from its release tarball, pinned by SHA-256 in `rubies/versions.json`, plus a
patch series in `rubies/patches/<version>/`, applied in order with `patch -p1`.
It's installed to `/opt/ruby/<version>/` with a `ruby-<version>` symlink in
`/usr/local/bin`; the release's `sample/` directory is copied, as shipped, to
`/opt/ruby/<version>/sample/`, and the guest links it as
`~/samples/<version>/`, read-only, which the welcome points at. So far there are:

| Version | Released | |
| --- | --- | --- |
| 0.49 | July 1994 | The oldest release that survives, from before Ruby was public. |
| 0.95 | December 1995 | The first public release. |
| 1.0-961225 | December 1996 | The first 1.0. |
| 1.2.6 | July 1999 | The last of 1.2, the first stable line after 1.0. |
| 1.4.6 | August 2000 | The last of 1.4. |
| 1.6.8 | December 2002 | The last of 1.6, and the last before 1.8. |

`pnpm build:image` builds each one and copies `/opt/ruby/<version>/` and the
`ruby-<version>` symlink out of its image into `build/rubies/`, which the guest's
Dockerfile copies over its root (`COPY --from=rubies . /`), so every
`ruby-<version>` is on the guest's PATH without any compilers or build
dependencies in the guest. What each adds to the 9p store, and what its first
run after a page load fetches, as `pnpm test:e2e` logs it: just the binary,
since the guest has already loaded `libm`, plus `libcrypt` (about 85 KiB)
for whichever Ruby runs first (in the tests, 0.49):

| Version | Files | Size | Compressed | First run fetches |
| --- | --- | --- | --- | --- |
| 0.49 | 55 | 344 KiB | 112 KiB | 97 KiB (182 KiB with `libcrypt`) |
| 0.95 | 58 | 434 KiB | 164 KiB | 130 KiB |
| 1.0-961225 | 79 | 733 KiB | 277 KiB | 156 KiB |
| 1.2.6 | 136 | 1,290 KiB | 451 KiB | 238 KiB |
| 1.4.6 | 158 | 1,653 KiB | 570 KiB | 275 KiB |
| 1.6.8 | 194 | 2,213 KiB | 752 KiB | 312 KiB |

An extension is fetched the first time a script `require`s it (8 KiB for
1.0's `md5`, 21 KiB for its `socket`), and from 1.2, so is a file from the
standard library (`lib/ruby/*.rb`, or `lib/ruby/<major.minor>/*.rb` from
1.4).

```bash
pnpm build:ruby
```

builds a `strata/ruby-<version>` image for every version, and

```bash
pnpm test:ruby
```

builds each one and smoke tests it in the container: its one-liner with `-e`,
the bundled sample scripts listed under `checks.samples`, and the bundled
`sample/test.rb` suite. Pass a version (`pnpm test:ruby 0.95`) to build or test
just that one.

### Adding a version

Everything about a version lives in `rubies/`: its entry in
`rubies/versions.json`, its patch series in `rubies/patches/<version>/`, and
its notes. How to add one, the build settings every version shares, and the
notes on each version's patches, extensions and bugs are in
[rubies/README.md](rubies/README.md).

## Layout

```
images/<name>/Dockerfile   Guest images (one directory per image)
images/debian/control/     Guest service the page drives over the second serial port: clock, zone, network, terminal size, disk
images/debian/console/     Guest service that keeps kernel messages off the shell's serial console
rubies/Dockerfile          Builds one historic Ruby for i386 (copied into the guest by build:image)
rubies/versions.json       Pinned Ruby tarballs, known test failures and per-version test data
rubies/README.md           Adding a Ruby, shared build settings, and notes on each version
rubies/patches/<version>/  Patch series applied to each Ruby release
scripts/                   Asset fetching, image, saved-state and Ruby build scripts
.github/workflows/ci.yml   CI: unit tests, image build, e2e tests and deployment
images/debian/network/     systemd-networkd config for the guest's NIC, brought up on "net up"
astro.config.mjs           Astro config: the Cloudflare adapter, and the Vite settings for v86
wrangler.jsonc             Cloudflare Workers config (vars, the rate limit; astro build generates the deployable one)
public/_headers            Cache headers for Workers static assets
src/pages/                 The home page, vm/, the 404 page, and the /session and /proxy endpoints
src/layouts/Base.astro     The <head> both pages share
src/components/            Figlet art, the list of Rubies and the boot prompt on the home page
src/styles/global.css      The home page's WebTUI layers and imports, colours and layout
src/server/                What /session (Turnstile) and /proxy (the guest's HTTP proxy) do, as plain (Request, Env) functions
src/guest.ts               Guest definitions, v86 options and clock/prompt helpers shared with the state build
src/rubies.ts              Ruby command names, shell quoting and the welcome text, shared with scripts/rubies.mjs
src/state.ts               Saved-state manifest check
src/disk.ts                The persistent disk: v86 buffer, IndexedDB store, the one-tab lock (shared with the state build)
src/disk-status.ts         The disk's line and reset link at the top of the VM page
src/boot.ts                Chooses between restoring the saved state and a cold boot
src/serial-batcher.ts      Batches serial output into one terminal write per frame
src/network.ts             Turnstile, the session cookie and its renewal, on the page
src/main.ts                Wires v86's first serial port to ghostty-web, sends the clock, prints the welcome
v86.lock.json              Pinned v86 commit and checksums of fetched files
```

## Pinned versions

| Component | Version |
| --- | --- |
| v86 (npm, `v86.wasm` and `libv86.mjs`) | `0.5.476` (built from [`9457e7a`](https://github.com/copy/v86/commit/9457e7a2f6890f3133bb6ac0f749e588f63c4c36)) |
| v86 `tools/fs2json.py`, `tools/copy-to-sha256.py` | v86 commit `9457e7a2f6890f3133bb6ac0f749e588f63c4c36` |
| SeaBIOS image (`bios/seabios.bin`) | v86 commit `9457e7a…`, SHA-256 `73e3f359102e3a9982c35fce98eb7cd08f18303ac7f1ba6ebfbe6cdc1c244d98` |
| VGA BIOS image (`bios/vgabios.bin`) | v86 commit `9457e7a…`, SHA-256 `a4bc0d80cc3ca028c73dafa8fee396b8d054ce87ebd8abfbd31b06b437607880` |
| ghostty-web | `0.4.0` |
| Wrangler (Cloudflare Workers CLI) | `4.168.0` |
| Terminal font (`@fontsource/monaspace-neon`) | `5.3.0` (Monaspace Neon) |
| Guest base image | `i386/debian:bookworm-slim@sha256:1f3abe640aabd37062ef40a5d5dc8cbd4680e9b489641c4d360ba67a60aa0f3f` |
| Guest kernel | `linux-image-686` from bookworm at build time (6.1.0-56-686 when last built) |
| Ruby build base image | `i386/debian:bookworm@sha256:d7b4cda12aec9a2cca14c6720f4825664673e75caf70d6637d8553d166854703` (GCC 12.2, bison 3.8 from bookworm at build time) |
| Ruby 0.95 tarball | `ruby-0.95.tar.gz` from `cache.ruby-lang.org/pub/ruby/1.0/`, SHA-256 `8e549bfeaa8c93431115d5f818251ff12fab4b4b0bf64c71f77ceb67ce506f68` |
| Ruby 1.0-961225 tarball | `ruby-1.0-961225.tar.gz` from `cache.ruby-lang.org/pub/ruby/1.0/`, SHA-256 `8d8f0775744c1da45601f53a3c3c296b374a7cb41c15ee1dde92110a64ec01d9` |
| Python for image tools | `python:3.14-slim@sha256:22eafb370920ad8b429e0aec3fff433e0669968519f5d60469d83729c138b28b` |
| Node.js / pnpm | 24.21.0 / 12.4.1 |
| Astro / `@astrojs/cloudflare` | 7.4.13 / 14.4.9 |
| Vitest / Playwright / TypeScript | 5.1.2 / 1.65.1 / 7.0.2 |

To update v86, bump the npm version, set `commit` in `v86.lock.json` to the
commit in the package's version string (`npm view v86 version`), and update the
checksums.

The guest image is adapted from v86's
[`tools/docker/debian`](https://github.com/copy/v86/tree/9457e7a2f6890f3133bb6ac0f749e588f63c4c36/tools/docker/debian)
example.
