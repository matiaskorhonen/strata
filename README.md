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
| `pnpm build:state` | Boots the built image in v86 under Node, waits for the shell prompt on the serial port, checks that the guest's clock service is listening (see [The guest's clock](#the-guests-clock)), and saves the emulator state (`public/images/debian/state.bin.zst`, zstd level 19) with its manifest (`state.json`). Takes about a minute; set `VERBOSE=1` to watch the console. |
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

Open the printed URL; the page restores the saved state and shows a root shell
within a few seconds (a cold boot, when there is no usable state, takes about
half a minute). In the browser console, `strata.emulator` and `strata.term` are
the v86 and ghostty-web instances, and `strata.bootMode` is `"state"` or
`"cold"`.

Above the first prompt, the page prints a short welcome: every Ruby in
`rubies/versions.json` with its release date, a one-liner to try with the
newest (its `checks.oneLiner`), and a note that the clock is in UTC. The page
writes it to the terminal itself, then sends readline `M-1 C-l`, which redraws
the prompt on the next line without clearing the screen. After a restore it
does this as soon as the state is loaded; on a cold boot, when the first prompt
arrives.

### The guest's clock

The guest runs in UTC, with its clock set from the browser's:

- On a cold boot, the kernel reads it from v86's RTC, which starts at the
  host's time.
- After a restore, the RTC and the kernel's clock both hold the time the state
  was saved at, and the kernel only reads the RTC at boot. So the machine has a
  second serial port (`uart1` in `v86MachineOptions`, `/dev/ttyS1` in the
  guest), and the page writes `Date.now()` to it, as Unix seconds on one line,
  as soon as the state is loaded. A systemd service in the guest,
  `strata-clock` (`images/debian/clock/`), reads lines from `/dev/ttyS1` with
  echo off and runs `date -s` with each. Nothing is typed into the shell.

The service has to be waiting on the port when the state is saved, so
`build-state.mjs` checks it before saving: it sends 2000-01-01, waits for
`date` to say 2000, then sends the current time.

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

runs the Vitest unit tests (`tests/unit/`).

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
the guest's `date +%s` is within 5 seconds of the browser's clock, and that
`uname -m` prints `i686`, and exercise line editing and Ctrl-C. The Ruby tests
run each version in `rubies/versions.json` with `-e`, with a script typed on
stdin and ended with Ctrl-D, and interrupt a busy loop with Ctrl-C, using the
code and expected output from its `checks`. The fallback tests serve a
`state.json` with the wrong index hash, a missing state file and a corrupted
one, and check that the page cold boots each time, with the welcome and the
right time.

## Continuous integration

GitHub Actions (`.github/workflows/ci.yml`) runs on every pull request and
every push to `main`, on x86_64 runners, where `linux/386` containers run
natively (the workflow fails if a QEMU handler for i386 is registered). The
`image` job runs on `ubuntu-24.04` rather than `ubuntu-latest`: on the Ubuntu
26.04 runner image, Docker's seccomp profile makes `socket()` fail for i386
binaries, so `apt-get update` can't reach the mirrors. `pnpm/setup` installs Node from `.node-version` and pnpm
from `packageManager`, runs a frozen-lockfile `pnpm install`, and caches the
pnpm store.
There are two jobs:

| Job | Steps |
| --- | --- |
| `check` | `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm test` |
| `image` | `pnpm fetch:v86`, `pnpm test:ruby`, `pnpm build:image` (including the saved state), `pnpm build`, then `pnpm test:e2e` in Chromium |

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

## Historic Rubies

Old Ruby releases are built separately from the guest image, for 32-bit x86
in an `i386/debian:bookworm` container (`rubies/Dockerfile`). Each one comes
from its release tarball, pinned by SHA-256 in `rubies/versions.json`, plus a
patch series in `patches/ruby-<version>/`, applied in order with `patch -p1`.
It's installed to `/opt/ruby/<version>/` with a `ruby-<version>` symlink in
`/usr/local/bin`; the release's `sample/` directory is copied to
`/opt/ruby/<version>/sample/`. So far there is one: Ruby 0.95, the first public
release (December 1995).

`pnpm build:image` builds each one and copies `/opt/ruby/<version>/` and the
`ruby-<version>` symlink out of its image into `build/rubies/`, which the guest's
Dockerfile copies over its root (`COPY --from=rubies . /`), so `ruby-0.95` is
on the guest's PATH without any compilers or build dependencies in the guest.
It adds 58 files to the 9p store: 434 KiB, 164 KiB compressed. The first
`ruby-0.95` after a page load fetches about 580 KiB: the binary and the `libm`
and `libcrypt` it links against.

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
   `-`, since it names the Docker tag and the `ruby-<version>` command):

   | Field | |
   | --- | --- |
   | `released` | The release date, `YYYY-MM-DD`, shown in the page's welcome. |
   | `url`, `sha256` | The release tarball and its SHA-256. |
   | `knownTestFailures` | Optional: `sample/test.rb` cases that fail because of bugs in the release itself. |
   | `checks.oneLiner` | `code` run with `-e` and its exact `output`, for `test:ruby` and the e2e tests. |
   | `checks.stdin` | A `script` (an array of lines) typed on stdin in the e2e tests, and the first line of its `output`. |
   | `checks.busyLoop` | Code for `-e` that never finishes, interrupted with Ctrl-C in the e2e tests. |
   | `checks.samples` | Bundled `sample/` scripts for `test:ruby`: `script`, optional `args`, and exact `output`. |

   Syntax varies between releases (0.95 has `while TRUE` but no `loop do`), so
   write the checks in that version's dialect, and pick samples it ships.
2. Put its patch series in `patches/ruby-<version>/`, if it needs one.
3. Run `pnpm test:ruby <version>` until it passes, then `pnpm build:image` and
   `pnpm test:e2e`, which pick it up automatically.

The tarball URL and the workarounds come from
[ruby/all-ruby](https://github.com/ruby/all-ruby). Ruby 0.95 is configured with
`CC="gcc -std=gnu89 -fcommon"`: `-fcommon` because several files define the
same globals (GCC 10 made that a link error), and `-std=gnu89` because it is the
dialect the code was written in. The patches in `patches/ruby-0.95/`:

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

## Layout

```
images/<name>/Dockerfile   Guest images (one directory per image)
images/debian/clock/       Guest service that sets the clock from the second serial port
rubies/Dockerfile          Builds one historic Ruby for i386 (copied into the guest by build:image)
rubies/versions.json       Pinned Ruby tarballs, known test failures and per-version test data
patches/ruby-<version>/    Patch series applied to each Ruby release
scripts/                   Asset fetching, image, saved-state and Ruby build scripts
.github/workflows/ci.yml   CI: unit tests, image build and e2e tests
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
| Terminal font (`@fontsource/monaspace-neon`) | `5.3.0` (Monaspace Neon) |
| Guest base image | `i386/debian:bookworm-slim@sha256:1f3abe640aabd37062ef40a5d5dc8cbd4680e9b489641c4d360ba67a60aa0f3f` |
| Guest kernel | `linux-image-686` from bookworm at build time (6.1.0-56-686 when last built) |
| Ruby build base image | `i386/debian:bookworm@sha256:d7b4cda12aec9a2cca14c6720f4825664673e75caf70d6637d8553d166854703` (GCC 12.2, bison 3.8 from bookworm at build time) |
| Ruby 0.95 tarball | `ruby-0.95.tar.gz` from `cache.ruby-lang.org/pub/ruby/1.0/`, SHA-256 `8e549bfeaa8c93431115d5f818251ff12fab4b4b0bf64c71f77ceb67ce506f68` |
| Python for image tools | `python:3.14-slim@sha256:22eafb370920ad8b429e0aec3fff433e0669968519f5d60469d83729c138b28b` |
| Node.js / pnpm | 24.21.0 / 12.4.1 |
| Vite / Vitest / Playwright / TypeScript | 8.3.8 / 5.1.2 / 1.65.1 / 7.0.2 |

To update v86, bump the npm version, set `commit` in `v86.lock.json` to the
commit in the package's version string (`npm view v86 version`), and update the
checksums.

The guest image is adapted from v86's
[`tools/docker/debian`](https://github.com/copy/v86/tree/9457e7a2f6890f3133bb6ac0f749e588f63c4c36/tools/docker/debian)
example.
