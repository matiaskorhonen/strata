# Strata

A static web page that boots a 32-bit x86 Debian guest in the browser with
[v86](https://github.com/copy/v86) and shows its serial console in a
[ghostty-web](https://github.com/coder/ghostty-web) terminal, logged in as root.

The guest's root filesystem is served lazily over virtio 9p: the page fetches a
JSON index of the filesystem up front, and individual files only when the guest
reads them. The production build is plain static files with no backend.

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

runs the Vitest unit tests (`tests/unit/`). `strata-clock.test.ts` runs the
guest's `strata-clock` script on the host, with a temporary directory for `/`
and a stub `date`.

```bash
pnpm exec playwright install chromium
```

```bash
pnpm test:e2e
```

runs the Playwright end-to-end tests (`tests/e2e/`) against the dev server.
They need the guest image built first. They load the page, check that it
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
assets](https://developers.cloudflare.com/workers/static-assets/) as an
assets-only Worker named `strata` (`wrangler.jsonc`): there is no Worker
script, just the files in `dist/`. It lives at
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
asset handling and `_headers` rules as production.

### Credentials

The `deploy` job runs in the `production` GitHub environment and reads:

| Name | Kind | What it is |
| --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | Environment secret | A Cloudflare API token with the **Account → Workers Scripts → Edit** permission for the account (the "Edit Cloudflare Workers" template works; add **Zone → Workers Routes → Edit** for the zone if a custom domain is added). |
| `CLOUDFLARE_ACCOUNT_ID` | Environment secret | The Cloudflare account ID. |
| `SITE_URL` | Repository or environment variable | The live site's URL, `https://strata.matias.workers.dev/`, for the smoke checks and the environment link. |

To set it up: create the `production` environment under the repository's
**Settings → Environments** (optionally limited to the `main` branch), add the
two secrets to it, and set `SITE_URL`.

## Historic Rubies

Old Ruby releases are built separately from the guest image, for 32-bit x86
in an `i386/debian:bookworm` container (`rubies/Dockerfile`). Each one comes
from its release tarball, pinned by SHA-256 in `rubies/versions.json`, plus a
patch series in `patches/ruby-<version>/`, applied in order with `patch -p1`.
It's installed to `/opt/ruby/<version>/` with a `ruby-<version>` symlink in
`/usr/local/bin`; the release's `sample/` directory is copied to
`/opt/ruby/<version>/sample/`. So far there are two: Ruby 0.95, the first public
release (December 1995), and Ruby 1.0-961225, the first 1.0 (December 1996).

`pnpm build:image` builds each one and copies `/opt/ruby/<version>/` and the
`ruby-<version>` symlink out of its image into `build/rubies/`, which the guest's
Dockerfile copies over its root (`COPY --from=rubies . /`), so `ruby-0.95` and
`ruby-1.0-961225` are on the guest's PATH without any compilers or build
dependencies in the guest. Ruby 0.95 adds 58 files to the 9p store: 434 KiB,
164 KiB compressed. The first `ruby-0.95` after a page load fetches about
580 KiB: the binary and the `libm` and `libcrypt` it links against.
Ruby 1.0-961225 adds 79 files and a symlink: 751 KiB, 281 KiB compressed. Its
first run after a page load fetches about 610 KiB (its 160 KiB binary plus the
same `libm` and `libcrypt`), or just the binary if `ruby-0.95` has already run.
An extension is fetched the first time a script `require`s it (8 KiB for
`md5`, 21 KiB for `socket`).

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
   | `checks.oneLiner` | `code` run with `-e` and its exact `output`, for `test:ruby` and the e2e tests. |
   | `checks.stdin` | A `script` (an array of lines) typed on stdin in the e2e tests, and the first line of its `output`. |
   | `checks.busyLoop` | Code for `-e` that never finishes, interrupted with Ctrl-C in the e2e tests. |
   | `checks.interruptStatus` | Optional: the exit status expected after that Ctrl-C, if it isn't 130 (killed by SIGINT). Ruby 1.0 raises `Interrupt` and exits with 1. |
   | `checks.samples` | Bundled `sample/` scripts for `test:ruby`: `script`, optional `args`, and exact `output`. |

   Syntax varies between releases (0.95 has `while TRUE` but no `loop do`;
   1.0 has both), so write the checks in that version's dialect, and pick
   samples it ships.
2. Put its patch series in `patches/ruby-<version>/`, if it needs one.
3. Run `pnpm test:ruby <version>` until it passes, then `pnpm build:image` and
   `pnpm test:e2e`, which pick it up automatically.

The tarball URL and the workarounds come from
[ruby/all-ruby](https://github.com/ruby/all-ruby). Every version is configured
with `CC="gcc -std=gnu89 -fcommon"`: `-fcommon` because several files define the
same globals (GCC 10 made that a link error), and `-std=gnu89` because it is the
dialect the code was written in. It's also configured with
`--host=i686-pc-linux`: these releases' `config.guess` reads `uname -m`, which
is `i686` under emulation but `x86_64` when an x86_64 host runs the container
natively, as CI does, and it doesn't recognise `x86_64`. Ruby 1.0 names the
directory its extensions install to after the host, so without `--host` they
would land in `lib/ruby/-/` on CI and `lib/ruby/i686-linux/` locally.

#### Ruby 0.95

The patches in `patches/ruby-0.95/`:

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

The patches in `patches/ruby-1.0-961225/`:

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

## Layout

```
images/<name>/Dockerfile   Guest images (one directory per image)
images/debian/clock/       Guest service that sets the clock from the second serial port
rubies/Dockerfile          Builds one historic Ruby for i386 (copied into the guest by build:image)
rubies/versions.json       Pinned Ruby tarballs, known test failures and per-version test data
patches/ruby-<version>/    Patch series applied to each Ruby release
scripts/                   Asset fetching, image, saved-state and Ruby build scripts
.github/workflows/ci.yml   CI: unit tests, image build, e2e tests and deployment
wrangler.jsonc             Cloudflare Workers config (assets-only Worker serving dist/)
public/_headers            Cache headers for Workers static assets
src/guest.ts               Guest definitions, v86 options and clock/prompt helpers shared with the state build
src/rubies.ts              Ruby command names, shell quoting and the welcome text, shared with scripts/rubies.mjs
src/state.ts               Saved-state manifest check
src/boot.ts                Chooses between restoring the saved state and a cold boot
src/serial-batcher.ts      Batches serial output into one terminal write per frame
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
