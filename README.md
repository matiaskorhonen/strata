# Strata

A static web page that boots a 32-bit x86 Debian guest in the browser with
[v86](https://github.com/copy/v86) and shows its serial console in a
[ghostty-web](https://github.com/coder/ghostty-web) terminal, logged in as root.

The guest's root filesystem is served lazily over virtio 9p: the page fetches a
JSON index of the filesystem up front, and individual files only when the guest
reads them. The production build is static files, plus a small Cloudflare
Worker that only exists to give the guest an HTTP proxy (see
[Networking](#networking)); everything else works without it.

Instead of booting Linux on every page load, the page restores a snapshot of
the emulator saved at the shell prompt (`state.bin.zst`, about 17 MiB), so it
reaches a prompt in a few seconds. The snapshot is only valid for the exact
image it was saved from: `state.json` records the SHA-256 of the 9p index
(`fs.json`), the v86 version, the guest memory size and the kernel command
line, plus the size and SHA-256 of the state file itself. The page downloads
and verifies the state before handing it to v86, and if anything doesn't match
what it is about to boot, or the state file is missing or damaged, it logs a
warning and cold boots instead.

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
| `pnpm build:state` | Boots the built image in v86 under Node, waits for the shell prompt on the serial port, checks that the guest's clock service is listening and answering (see [The guest's clock](#the-guests-clock)), and saves the emulator state (`public/images/debian/state.bin.zst`, zstd level 19) with its manifest (`state.json`). Takes about a minute; set `VERBOSE=1` to watch the console. |
| `pnpm build` | Typechecks and runs the Vite production build into `dist/`. |

Everything under `public/images/`, `public/bios/`, `build/` and `dist/` is a
build artefact and is not committed.

`dist/` can be served by any static file server, from any path:

```bash
python3 -m http.server --directory dist 8080
```

## Running locally

After `pnpm fetch:v86` and `pnpm build:image` (or `pnpm build:all`):

```bash
pnpm dev
```

The site has two pages. The home page (`index.html`, styled with
[WebTUI](https://webtui.ironclad.sh/) in `src/home.css` to match the terminal's
colours and font) describes the project and links to the VM. Its ASCII-art
header is rendered with figlet at build time: `<pre data-figlet="Text">` in the
HTML is filled in by a Vite plugin in `vite.config.ts`, which also fills the
list of Rubies from `rubies/versions.json`. The VM is at `vm/` (`vm/index.html`
and `src/main.ts`); its assets (`bios/`, `images/`) stay at the site root, and
`src/main.ts` finds the root from its own module URL.

Open the printed URL and follow the link to `vm/`; the page restores the saved
state and shows a root shell within a few seconds (a cold boot, when there is no usable state, takes about
half a minute). In the browser console, `strata.emulator` and `strata.term` are
the v86 and ghostty-web instances, and `strata.bootMode` is `"state"` or
`"cold"`.

Above the first prompt, the page prints a short welcome: every Ruby in
`rubies/versions.json` with its release date, a one-liner to try with the
newest (its `checks.oneLiner`), and a note that the clock and time zone come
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
  A systemd service in the guest, `strata-clock` (`images/debian/clock/`),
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
every request to `/proxy?url=<target>` (its `cors_proxy` option), a Worker on
the same origin as the page (`worker/`, routed with `run_worker_first` in
`wrangler.jsonc`; all other paths are served straight from the assets). Same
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
- forwards at most 1 MiB of request body;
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
and `*.localhost`, `*.local`, `*.internal`, and single-label names. With the
allowlist off, Turnstile and the rate limit are the only protection against
abuse, so watch the Worker's logs (observability is on; each request logs the
first 8 characters of its session ID, the method, the target and the status)
after launch, and turn the allowlist on if anything odd shows up.

**Sessions.** Before booting, the page asks `GET /session` for the Turnstile
site key. If that fails (Vite's dev server, a plain static server, or a
Worker without its keys and secrets), networking is off: the guest still has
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
the same port, and `strata-clock` starts `systemd-networkd` (or restarts it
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

## Tests

```bash
pnpm test
```

runs the Vitest unit tests (`tests/unit/`) and the Worker's integration
tests (`tests/integration/`). `strata-clock.test.ts` runs the guest's
`strata-clock` script on the host, with a temporary directory for `/`, a stub
`date`, and stubs for `systemctl` and `systemd-networkd-wait-online` that
hand out a fake lease. The `worker-*`
tests cover session signing and checking (valid, expired, tampered,
malformed), the host checks with the allowlist off and on, header stripping
and redirect handling. `tests/integration/worker.test.ts` runs the Worker
under `wrangler dev` (its own config, `wrangler.test.jsonc`, without assets
and with a limit of 10) against a local fixture server, with Turnstile's
always-pass and always-fail test keys, which call Cloudflare's real
`siteverify`, so these tests need the internet. (Not under wrangler's
`createTestHarness`: its outbound `fetch()` follows redirects even with
`redirect: "manual"`, so it can't test the checks on each hop.)

```bash
pnpm exec playwright install chromium
```

```bash
pnpm test:e2e
```

runs the Playwright end-to-end tests (`tests/e2e/`) against the dev server.
They need the guest image built first, and `pnpm build` too for the
`network` project (`network.spec.ts`), which runs against `dist/` under
`wrangler dev`: allowlist off on port 8787 and on at 8788, with Turnstile's
always-pass keys (`tests/e2e/network/*.env`) and `fixture.test` and
`other.test` sent to a local fixture server (`TEST_UPSTREAM_OVERRIDES`, a
test-only var: the host checks still see the name the guest used, though the
fixture sees its own address as `Host`, so the tests tell requests apart by
path). It checks
that after a restore and after a cold boot the guest gets an address and
fetches from the fixture with bash's `/dev/tcp`; that with the allowlist on an
unlisted host gets a `403` from the proxy and a listed one works, and with it
off both work; that `*.local` names and the proxy's own hostname are
refused; and that every Ruby with a
`checks.http` fetches the fixture. They load the page, check that it
reaches the shell prompt from the saved state without printing any kernel boot
messages, that the welcome names every version in `rubies/versions.json`, that
the guest's `date +%s` is within 5 seconds of the browser's clock (also with
every 9p file delayed by 1.5 s, in `clock.spec.ts`), and that
`uname -m` prints `i686`, and exercise line editing and Ctrl-C. The Ruby tests
run each version in `rubies/versions.json` with `-e`, with a script typed on
stdin and ended with Ctrl-D, and interrupt a busy loop with Ctrl-C, using the
code and expected output from its `checks`. The fallback tests serve a
`state.json` with the wrong index hash, a missing state file and a corrupted
one, and check that the page cold boots each time, with the welcome and the
right time and zone. The time zone tests (`timezone.spec.ts`) run the page with
Playwright's `timezoneId` set to `Asia/Kolkata` (+05:30) and to
`America/New_York` (which has DST), and check `date +%z`, that the guest's
local time is what the browser makes of the guest's own Unix time (so a guest
clock a few seconds slow can't fail it at a minute boundary), `date +%Z` (where Chromium gives an abbreviation),
`/etc/timezone`, `date +%s` (still the browser's Unix time), and the offset of
`Time.now` in every Ruby (its `checks.localOffset`). They also make the page
see a zone name the guest doesn't know: in `Asia/Dubai` (+04:00) the guest
should use `Etc/GMT-4`, and in `Asia/Kolkata` (+05:30), UTC.

Set `BASE_URL` to run them against a server that's already running instead of
starting Vite, such as the Workers runtime locally (see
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
named `strata` (`wrangler.jsonc`): the files in `dist/`, plus the script in
`worker/`, which only runs for `/session` and `/proxy` (see
[Networking](#networking)). It lives at
<https://strata.matias.workers.dev/>, on the Matias Korhonen Cloudflare
account. To use a custom domain, add it as a `routes` entry with
`"custom_domain": true` in `wrangler.jsonc` and update `SITE_URL` (below).

Deploys only happen from CI, never from a laptop: every push to `main` whose
`check` and `image` jobs pass runs the `deploy` job, which deploys exactly the
`dist/` that the e2e tests ran against with `wrangler deploy`. Wrangler uploads
only the files Cloudflare doesn't already have (by content hash), so a deploy
that doesn't change the image uploads a few small files. The new version goes
live all at once, so a visitor never gets an `fs.json` or state that points at
`flat/` files that aren't there yet. After deploying, the job checks the cache
headers below with `curl -I` and runs `tests/e2e/boot.spec.ts` against the
live site (restore from the saved state, the welcome, the clock, `uname -m`).

### Caching

`public/_headers` (copied into `dist/`, read by Workers at deploy time and not
served) sets the cache headers:

| Path | `Cache-Control` |
| --- | --- |
| `images/<guest>/flat/*` (named by content SHA-256) and `assets/*` (hashed by Vite) | `public, max-age=31536000, immutable` |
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
(100,000 on paid) and 25 MiB per file. `dist/` has about 8,200 files, nearly
all in `flat/`, and its largest file is the 17 MiB saved state. Each Ruby only
adds the files that differ from what's already in the store, so the file
count grows slowly, but a much larger guest
image or a state over 25 MiB would need the store moved to R2.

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
pnpm preview:worker
```

serves `dist/` with `wrangler dev` on `http://localhost:8787/`, with the same
asset handling and `_headers` rules as production, and the Worker. For
networking, give it Turnstile's test keys, e.g. with
`pnpm preview:worker --env-file tests/e2e/network/open.env` (whose
`TEST_UPSTREAM_OVERRIDES` only affects `fixture.test` and `other.test`).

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
`/usr/local/bin`; the release's `sample/` directory is copied to
`/opt/ruby/<version>/sample/`. So far there are:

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

Everything about a version is in its `rubies/versions.json` entry, which
`scripts/rubies.mjs` validates; no script or test names a version. To add one:

1. Add an entry keyed by the version (lowercase letters, digits, `.`, `_` and
   `-`, since it names the Docker tag and the `ruby-<version>` command). Use
   the release's full name, as in its tarball (`ruby-<version>.tar.gz`) and
   in all-ruby: `1.0-961225`, not `1.0`, which the later snapshots
   1.0-971002 to 1.0-971225 also called themselves. The command is longer to
   type, but it never needs renaming, and the key, install directory and
   command name stay the same string:

   | Field | |
   | --- | --- |
   | `released` | The release date, `YYYY-MM-DD`, shown in the page's welcome. |
   | `url`, `sha256` | The release tarball and its SHA-256. |
   | `knownTestFailures` | Optional: `sample/test.rb` cases that fail because of bugs in the release itself. |
   | `testSuite` | Optional: `false` for a release whose `sample/test.rb` isn't a test suite, so `test:ruby` doesn't run it. 0.49's prints its arguments. |
   | `checks.oneLiner` | `code` run with `-e` and its exact `output`, for `test:ruby` and the e2e tests. |
   | `checks.stdin` | A `script` (an array of lines) typed on stdin in the e2e tests, and the first line of its `output`. |
   | `checks.busyLoop` | Code for `-e` that never finishes, interrupted with Ctrl-C in the e2e tests. |
   | `checks.interruptStatus` | Optional: the exit status expected after that Ctrl-C, if it isn't 130 (killed by SIGINT). Ruby 1.0 raises `Interrupt` and exits with 1. |
   | `checks.http` | Optional: code for `-e` that makes a plain HTTP GET with whatever the version has and prints the response, run as `ruby -e <code> <host> <path>` by the networking e2e test. Leave it out for a version with nothing usable (Ruby 0.95 has no socket extension). |
   | `checks.samples` | Bundled `sample/` scripts for `test:ruby`: `script`, optional `args`, and exact `output`. |

   Syntax varies between releases (0.49 calls `true` `%TRUE` and reads
   arguments from `$ARGV`; 0.95 has `while TRUE` but no `loop do`; 1.0 has
   both), so write the checks in that version's dialect, and pick samples it
   ships.
2. Put its patch series in `rubies/patches/<version>/`, if it needs one.
3. Run `pnpm test:ruby <version>` until it passes, then `pnpm build:image` and
   `pnpm test:e2e`, which pick it up automatically.

The tarball URL and the workarounds come from
[ruby/all-ruby](https://github.com/ruby/all-ruby). Every version is configured
with `CC="gcc -std=gnu89 -fcommon -fwrapv"`: `-fcommon` because several files
define the same globals (GCC 10 made that a link error), `-std=gnu89` because it
is the dialect the code was written in, and `-fwrapv` because these releases
detect `Fixnum` overflow after the fact (`c = a * b; if (c / a != b)` in
`fix_mul()`), which relies on signed overflow wrapping. Modern GCC treats that
overflow as impossible and drops the check, so without `-fwrapv`, 1.2.6
computed `20!` as `-6612056801280`. It's also configured with
`--host=i686-pc-linux`: these releases' `config.guess` reads `uname -m`, which
is `i686` under emulation but `x86_64` when an x86_64 host runs the container
natively, as CI does, and it doesn't recognise `x86_64`. Ruby 1.0 names the
directory its extensions install to after the host, so without `--host` they
would land in `lib/ruby/-/` on CI and `lib/ruby/i686-linux/` locally.

The build runs in a tmpfs copy of the source tree. Under emulation, as on
Apple silicon, glibc's 32-bit `readdir()` gets the overlay filesystem's 64-bit
directory offsets and stops with `EOVERFLOW`, so every directory written in an
image layer reads as empty. That went unnoticed while `make install` was a
list of `cp`s, but from 1.2, `instruby.rb` globs `lib/*.rb` to install the
standard library, and installed none of it. On an x86_64 host the kernel gives
32-bit programs 32-bit offsets, so CI never saw it, and tmpfs offsets fit
either way. (The same goes for `Dir[]` and `Dir.entries` in `pnpm test:ruby`'s
containers, which is why no check lists a directory. The guest's 9p
filesystem is unaffected.)

After `make install`, the binary is stripped (1.2's `instruby.rb` no longer
does, which left it at 1.7 MiB) and `libruby.a`, which 1.2 also installs for
embedding Ruby in C programs, is removed, since the guest has no compiler.

#### Ruby 0.49

The oldest Ruby in all-ruby, from 18 July 1994, 17 months before the first
public release. It's Ruby before most of what makes it look like Ruby:
constants are spelt `%name` and `true` is `%TRUE`, the arguments are
`$ARGV`, the version is `$VERSION`, exceptions are caught with
`protect ... resque ... end`. There is no `ext/` or `lib/`: sockets are
built into the interpreter (as `dbm` would be, given `<ndbm.h>`), so the
install is just `bin/ruby`.

The patches in `rubies/patches/0.49/`:

| Patch | Why |
| --- | --- |
| `0001-convert-varargs-to-stdarg` | As for 0.95. |
| `0002-include-errno-h` | As for 0.95 (all-ruby's `ruby-errno3`). |
| `0003-error-declare-error` | `yyerror()` calls `Error()` before its definition, which the conversion made variadic, so the implicit declaration no longer matches. It's now declared first, as `int` (all-ruby's `error-error2` declares it `void`, which still conflicts). |
| `0004-struct-va-end-args` | `struct_new()` calls `va_end(vargs)` on a variable that doesn't exist, which `<varargs.h>` ignored (all-ruby's `struct-va_end2`). |
| `0005-time-include-time-h` | `time.c` uses `localtime()`, `gmtime()` and `strftime()` without `<time.h>` (all-ruby's `time-time2`). Harmless on i386, and GCC 12 only warns, but GCC 14 rejects it. |
| `0006-io-glibc-read-pending` | `io.c` reads Linux libc 5's `_gptr` and `_egptr`, which glibc calls `_IO_read_ptr` and `_IO_read_end`. all-ruby renames them in its Rakefile. |
| `0007-defines-no-dbm` | There's no `<ndbm.h>`, so the `dbm` class is left out (all-ruby's `defines-nodbm`). |
| `0008-makefile-link-libcrypt` | `crypt()` is in libcrypt, which this `configure` doesn't look for (all-ruby sets `LIBS=-lcrypt` for 0.49 to 0.60). |
| `0009-eval-undefined-method-id` | Not in all-ruby. `rb_undefined()` converts the method's ID with `NUM2INT()` as if it were a `Fixnum`, which dereferences most IDs as object pointers, so every call to an undefined method crashed with a segfault instead of raising an error. It now uses the ID as it is. |

Unlike the bugs left alone in 0.95 and 1.0, `0009` is patched because it
takes down the interpreter on the most common mistake there is, a misspelt
method name, including any method 0.49 doesn't have yet (`File.open`,
`Integer()`).

`sample/test.rb` only prints its arguments, so `testSuite` is `false`, and
the samples are the only checks of the interpreter beyond `-e`. One bug
matters for `checks.http`: `TCPsocket.open` stores a numeric port without
`htons()`, so `TCPsocket.open(host, 80)` connects to port 20480 and hangs.
A service name goes through `getservbyname()`, which returns it in network
order, so the check opens `"http"` (which needs `/etc/services`, from the
guest's `netbase`). Ctrl-C kills it with SIGINT, as for 0.95.

#### Ruby 0.95

The patches in `rubies/patches/0.95/`:

| Patch | Why |
| --- | --- |
| `0001-convert-varargs-to-stdarg` | GCC no longer implements `<varargs.h>`; the variadic functions now use `<stdarg.h>` with prototypes (generated with all-ruby's converter). |
| `0002-include-errno-h` | `extern int errno;` doesn't link against glibc's thread-local `errno`; `ruby.h` now includes `<errno.h>`. |
| `0003-glob-use-alloca-h` | `glob.c` declared `alloca()` as an external function under GCC, and glibc has none; it now includes `<alloca.h>`. |
| `0004-io-glibc-read-data-pending` | `io.c` didn't recognise modern glibc's stdio and fell back to an undefined `ReadDataPending()`; it now reads glibc's buffer pointers. |

Not patched: `sys_errlist` only appears in `missing/strerror.c`, which isn't
built because `configure` finds `strerror`, and nothing in `ext/` is enabled in
0.95's `ext/Setup` (bar `tkutil`, which is skipped without Tk), so there are no
shared libraries to link.

One case in `sample/test.rb` fails, and is expected to: `array 2`, because
`[0, 1, 2, 3, 4][1..3]` returns `[]`. That's a bug in 0.95 itself
(`beg_len()` in `array.c` tests `beg < end` where it means `beg > end`), so it
is left alone and listed under `knownTestFailures` in `rubies/versions.json`;
the test fails if anything else fails, or if that case starts passing.

#### Ruby 1.0-961225

The patches in `rubies/patches/1.0-961225/`:

| Patch | Why |
| --- | --- |
| `0001-convert-varargs-to-stdarg` | As for 0.95, generated with all-ruby's converter. |
| `0002-glob-use-alloca-h` | As for 0.95 (all-ruby's `glob-alloca`, the same change at a different line). |
| `0003-io-glibc-read-data-pending` | As for 0.95. 1.0 already tests `_STDIO_USES_IOSTREAM` and `_IO_fpos_t`, but modern glibc defines neither, so it now tests `__GLIBC__` too (all-ruby's `glibc-stdio`). |
| `0004-error-glibc-sys-nerr` | `error.c` sizes its table of `Errno` classes with `sys_nerr`, which glibc 2.32 stopped exporting to newly linked programs. Under glibc it now uses 255, above Linux's largest errno (133). all-ruby only patches this on FreeBSD, with `error-sysnerr`. |

Not patched: 0.95's `errno` patch isn't needed, because every file that
declares `extern int errno;` includes `<errno.h>` first, so the declaration
expands to glibc's macro. `strerror` is found by `configure`, as for 0.95, so
`missing/strerror.c` (the other user of `sys_nerr`) isn't built. all-ruby's
`glob-voidalloca` only matters where `<alloca.h>` isn't included, which
`0002` rules out.

Unlike 0.95, Ruby 1.0's `ext/extmk.rb` builds every extension that isn't
listed in `ext/Setup` as a shared library, and `ext/Setup` lists none, so
`make install` puts six into `/opt/ruby/1.0-961225/lib/ruby/i686-linux/`:
`etc`, `kconv`, `marshal`, `md5`, `socket` and `tkutil` (`dbm` is skipped
because there's no `ndbm.h`). They link only against libc (`socket` asks for
`-lnsl`, but Debian links with `--as-needed` and it uses nothing from it), so
the guest needs no extra libraries, and each is fetched only when a script
`require`s it. `tkutil` loads but is no use without Tk. `marshal` and `md5`
build with warnings that they pass `argv` as a `VALUE` rather than a
`VALUE *`, which is harmless on 32-bit x86, where both are 32 bits.

Every case in 1.0's `sample/test.rb` passes, including `array 2`, so
`knownTestFailures` is empty. Its `test.rb` reports results differently from
0.95's (`not ok <case> <n> -- <caller>`, and `end of test(test: <count>)`),
and `scripts/test-ruby.mjs` reads both.

One bug in the release matters in the browser: `loop do end`, with an empty
block, can't be interrupted. Ruby 1.0 handles SIGINT, SIGQUIT and SIGTSTP by
setting a flag that `rb_eval()` checks after evaluating a node, and `loop` is a
C `for (;;) rb_yield(Qnil);` that, with nothing in the block, never evaluates
one. There's no second shell in the page to kill it from, so it needs a reload.
Any block with something in it (`loop do x = 1 end`, as `checks.busyLoop`
uses) and `while TRUE; end` stop on Ctrl-C as expected. It's left unpatched,
like 0.95's `array 2`.

#### Ruby 1.2.6

The patches in `rubies/patches/1.2.6/`:

| Patch | Why |
| --- | --- |
| `0001-io-glibc-read-data-pending` | As for 1.0 (all-ruby's `glibc-stdio`). |
| `0002-error-glibc-sys-nerr` | As for 1.0: `error.c` still sizes its `Errno` table with `sys_nerr`. all-ruby's FreeBSD-only equivalent is `error-sysnerr2`. |

Not patched: 1.1b9_19 and later use `<stdarg.h>` themselves, so there's no
varargs conversion, and `glob.c` includes `<alloca.h>` when `configure` finds
it, so all-ruby's `glob-alloca` stops before 1.2.

`make install` puts six extensions in `lib/ruby/i686-linux/`: `etc`, `fcntl`,
`kconv`, `md5`, `socket` and `tkutil` (`marshal` moved into the interpreter in
1.1, and `curses`, `dbm`, `gtk` and `tcltklib` are skipped for want of their
headers), and 61 libraries in `lib/ruby/`.
Like 1.0's, the extensions link only against libc.

1.2's `sample/test.rb` runs `./miniruby`, the interpreter `make` builds
before the extensions, where 1.0's ran `./ruby`, so `scripts/test-ruby.mjs`
links both names. Every case passes once `-fwrapv` is set (`bignum 8` failed
without it), so `knownTestFailures` is empty. Ctrl-C raises `Interrupt`, as
in 1.0, so `checks.interruptStatus` is 1, and 1.0's uninterruptible empty
`loop do end` is still there.

#### Ruby 1.4.6

The patches in `rubies/patches/1.4.6/`, the same two as 1.2.6's:

| Patch | Why |
| --- | --- |
| `0001-io-glibc-read-data-pending` | As for 1.0 (all-ruby's `glibc-stdio`). |
| `0002-error-glibc-sys-nerr` | As for 1.0. 1.4 skips `extern int sys_nerr;` when `sys_nerr` is a macro, as on Cygwin, so the glibc constant goes before that test. all-ruby's FreeBSD-only equivalent is `error-sysnerr2` (to 1.4.2) and `error-sysnerr3`. |

1.4 versions its library directory: libraries go in `lib/ruby/1.4/` (63 in
the top level, 83 files with `cgi/`, `irb/` and `net/`) and extensions in
`lib/ruby/1.4/i686-linux/`: `etc`, `fcntl`, `md5`, `nkf` (which replaced
`kconv`), `pty`, `sdbm`, `socket` and `tkutil`. `curses`, `dbm`, `gdbm`,
`readline` and `tcltklib` are skipped for want of their headers. The
extensions link only against libc.

`sample/test.rb` passes in full. `sample/sieve.rb` no longer counts 1 as a
prime, so its expected output starts at 2. Ctrl-C and the empty
`loop do end` behave as in 1.2.6. `TCPsocket` is now `TCPSocket` (the old
name still works), and `checks.http` uses the new one.

#### Ruby 1.6.8

The patch in `rubies/patches/1.6.8/`:

| Patch | Why |
| --- | --- |
| `0001-io-glibc-read-data-pending` | As for 1.0 (all-ruby's `glibc-stdio`, which stops at 1.6.8). |

Not patched: 1.6 keeps its `Errno` classes in a hash rather than a table
sized by `sys_nerr`, so `error.c` no longer refers to it.

Libraries go in `lib/ruby/1.6/` (72 in the top level, 115 files with
`cgi/`, `irb/`, `net/`, `shell/` and `uri/`) and extensions in
`lib/ruby/1.6/i686-linux/`: `digest` (with `digest/md5`, `digest/rmd160`,
`digest/sha1` and `digest/sha2`, replacing `md5`), `etc`, `fcntl`, `nkf`,
`pty`, `sdbm`, `socket`, `syslog` and `tkutil`. `curses`, `dbm`, `gdbm`,
`readline` and `tcltklib` are skipped, as for 1.4.6, and the extensions
link only against libc.

`sample/test.rb` passes in full, and the samples and Ctrl-C behave as in
1.4.6, except that an empty `loop do end` can now be interrupted too.

## Layout

```
images/<name>/Dockerfile   Guest images (one directory per image)
images/debian/clock/       Guest service that sets the clock from the second serial port
images/debian/console/     Guest service that keeps kernel messages off the shell's serial console
rubies/Dockerfile          Builds one historic Ruby for i386 (copied into the guest by build:image)
rubies/versions.json       Pinned Ruby tarballs, known test failures and per-version test data
rubies/patches/<version>/  Patch series applied to each Ruby release
scripts/                   Asset fetching, image, saved-state and Ruby build scripts
.github/workflows/ci.yml   CI: unit tests, image build, e2e tests and deployment
images/debian/network/     systemd-networkd config for the guest's NIC, brought up on "net up"
worker/                    The Worker: /session (Turnstile) and /proxy (the guest's HTTP proxy)
wrangler.jsonc             Cloudflare Workers config (dist/ as assets, worker/ for /session and /proxy)
public/_headers            Cache headers for Workers static assets
src/guest.ts               Guest definitions, v86 options and clock/prompt helpers shared with the state build
src/rubies.ts              Ruby command names, shell quoting and the welcome text, shared with scripts/rubies.mjs
src/state.ts               Saved-state manifest check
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
| Vite / Vitest / Playwright / TypeScript | 8.3.8 / 5.1.2 / 1.65.1 / 7.0.2 |

To update v86, bump the npm version, set `commit` in `v86.lock.json` to the
commit in the package's version string (`npm view v86 version`), and update the
checksums.

The guest image is adapted from v86's
[`tools/docker/debian`](https://github.com/copy/v86/tree/9457e7a2f6890f3133bb6ac0f749e588f63c4c36/tools/docker/debian)
example.
