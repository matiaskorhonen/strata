# Strata

A static web page that boots a 32-bit x86 Debian guest in the browser with [v86](https://github.com/copy/v86) and shows its serial console in a [ghostty-web](https://github.com/coder/ghostty-web) terminal, logged in as root.

The guest's root filesystem is served lazily over virtio 9p: the page fetches a JSON index of the filesystem up front, and individual files only when the guest reads them. The site is built with [Astro](https://astro.build/): the pages are prerendered static files, plus a small Cloudflare Worker (Astro's, through [`@astrojs/cloudflare`](https://docs.astro.build/en/guides/integrations-guide/cloudflare/)) that only exists to give the guest an HTTP proxy (see [Networking](docs/networking.md)); everything else works without it.

Instead of booting Linux on every page load, the page restores a snapshot of the emulator saved at the shell prompt (`state.bin.zst`, about 18 MiB), so it reaches a prompt in a few seconds. The snapshot is only valid for the exact image it was saved from: `state.json` records the SHA-256 of the 9p index (`fs.json`), the v86 version, the guest memory size, the size of its disk and the kernel command line, plus the size and SHA-256 of the state file itself. The page downloads and verifies the state before handing it to v86, and if anything doesn't match what it is about to boot, or the state file is missing or damaged, it logs a warning and cold boots instead.

Everything the guest writes to its root filesystem lives in memory and is gone on reload, except under `~/work`, a disk the page keeps in the browser's IndexedDB (see [The persistent disk](docs/persistent-disk.md)).

## Prerequisites

- [Docker](https://docs.docker.com/get-docker/) with support for `linux/386` images. On Apple Silicon, Docker Desktop runs these under emulation, so the first image build is slow (around 20 minutes; later builds reuse the cache).
- Node.js 24 (CI uses the exact version in `.node-version`).
- pnpm 12.4.1 (pinned via `packageManager`; `corepack enable` picks it up).

Python is not needed on the host: the v86 image tools run in a pinned Python container.

## Building

From a clean checkout, this produces a deployable `dist/`:

```bash
pnpm build:all
```

which runs, in order:

| Script | What it does |
| --- | --- |
| `pnpm install --frozen-lockfile` | Installs the npm dependencies at the versions in `pnpm-lock.yaml`. |
| `pnpm fetch:v86` | Fetches the BIOS images into `public/bios/` and v86's image tools into `build/v86/tools/`, from the pinned v86 commit, verifying SHA-256 checksums (`v86.lock.json`). |
| `pnpm build:image` | Builds every Ruby in `rubies/versions.json` (see [Historic Rubies](#historic-rubies)) and stages their install directories in `build/rubies/`, then builds `images/debian/` with `docker build --platform linux/386` (with `build/rubies/` as the `rubies` build context), exports it, strips container-only files, and converts it with `fs2json.py` (index: `public/images/debian/fs.json`) and `copy-to-sha256.py` (content-addressed store: `public/images/debian/flat/`). The export and conversion are skipped when nothing they depend on has changed: the image ID, `filter-rootfs.py`, the two v86 tools and the Python image are hashed into a key recorded in `build/images/debian/conversion.json` after each conversion. Then runs `pnpm build:state`, so the saved state is always rebuilt with the image. |
| `pnpm build:state` | Boots the built image in v86 under Node, waits for the shell prompt on the serial port, checks that the guest's control service is listening and answering (see [The control service](docs/control-service.md)), and saves the emulator state (`public/images/debian/state.bin.zst`, zstd level 19) with its manifest (`state.json`), failing if it's over Workers' 25 MiB limit per static asset (see [Limits](#limits)). Takes about a minute; set `VERBOSE=1` to watch the console. |
| `pnpm build` | Typechecks (see [Type checking](#type-checking)) and runs `astro build`: the prerendered pages, `public/` and the client bundles (in `_astro/`) go to `dist/client/`, and the Worker with its generated `wrangler.json` to `dist/server/`. |

Everything under `public/images/`, `public/bios/`, `build/` and `dist/` is a build artefact and is not committed.

`dist/client/` can be served by any static file server, at the root of a host, with networking off:

```bash
python3 -m http.server --directory dist/client 8080
```

## Running locally

After `pnpm fetch:v86` and `pnpm build:image` (or `pnpm build:all`):

```bash
pnpm dev
```

which runs `astro dev` on `http://localhost:4321/`: the pages, and the `/session` and `/proxy` endpoints in workerd with the bindings from `wrangler.jsonc` (networking is off until it has the secrets; see [Networking](docs/networking.md)).

The pages in `src/pages/` (the home page, the VM and the 404 page) share the `<head>` in `src/layouts/Base.astro`. The home page (`index.astro`, styled with [WebTUI](https://webtui.ironclad.sh/) in `src/styles/global.css` to match the terminal's colours and font) describes the project and links to the VM. Its ASCII-art header is rendered with figlet at build time by `src/components/Figlet.astro`, so no figlet ships to the browser; `RubyList.astro` lists the Rubies in `rubies/versions.json`, and `BootPrompt.astro` is the prompt that Enter runs. The VM is at `vm/` (`vm/index.astro`, styled by `src/style.css`, which loads `src/main.ts`); its assets (`bios/`, `images/`) are at the site root.

Open the printed URL and follow the link to `vm/`; the page restores the saved state and shows a root shell within a few seconds (a cold boot, when there is no usable state, takes about half a minute). In the browser console, `strata.emulator` and `strata.term` are the v86 and ghostty-web instances, `strata.bootMode` is `"state"` or `"cold"`, and `strata.disk` is the persistent disk (`GuestDisk` in `src/disk.ts`).

Above the first prompt, the page prints a short welcome: every Ruby in `rubies/versions.json` with its release date, a one-liner to try with the newest (its `checks.oneLiner`), where each release's sample scripts are (`~/samples/<version>/`, see [Historic Rubies](#historic-rubies)), whether files in `~/work` will be kept, and a note that the clock and time zone come from the browser. The page writes it to the terminal itself, then sends readline `M-1 C-l`, which redraws the prompt on the next line without clearing the screen. It does this once the guest has set its clock and zone (see [The guest's clock](docs/clock.md)): after a restore, as soon as the state is loaded; on a cold boot, once the first prompt arrives.

## How it works

How the page and the guest work together is in [`docs/`](docs/):

- [The control service](docs/control-service.md): how the page talks to the guest over its second serial port.
- [The guest's clock](docs/clock.md): setting the guest's clock and time zone from the browser, after a restore and on a cold boot.
- [The terminal](docs/terminal.md): passing the terminal's size to the serial console, and typing straight after Enter.
- [The persistent disk](docs/persistent-disk.md): `~/work`, kept in IndexedDB.
- [Networking](docs/networking.md): the guest's HTTP access through the Worker's proxy, its sessions and checks, and how to set it up.

## Type checking

```bash
pnpm typecheck
```

runs `wrangler types`, which writes `worker-configuration.d.ts` (the Workers runtime and the bindings in `wrangler.jsonc`; not committed), then `tsc` twice: `tsconfig.json` for the browser code, tests and configs, and `tsconfig.worker.json` for the endpoints and `src/server/` against the Workers runtime, whose globals would clash with the DOM's. `pnpm build` runs it first. `.astro` files aren't type checked yet: `astro check` (`@astrojs/check`) doesn't support TypeScript 7.

## Tests

```bash
pnpm test
```

runs the Vitest unit tests (`tests/unit/`) and the Worker's integration tests (`tests/integration/`). The unit tests need nothing built: `strata-control.test.ts` runs the guest's control script on the host against stub tools, and `disk.test.ts` runs `GuestDisk` against [`fake-indexeddb`](https://github.com/dumbmatter/fakeIndexedDB).

`tests/integration/worker.test.ts` runs the proxy and session handlers under `wrangler dev`, through a test-only entry (`worker.ts`) and config (`wrangler.test.jsonc`, with a rate limit of 10), against a local fixture server that also stands in for `siteverify` and DNS over HTTPS (`tests/support/`). Two groups use the real ones instead, "against Cloudflare's siteverify" and "against Cloudflare's DNS", so they need the internet. After `pnpm build`, it also runs the built Worker (`dist/server/wrangler.json`) and checks that Astro passes the proxy's responses through untouched; without a build, that part is skipped. (It doesn't use wrangler's `createTestHarness`, whose outbound `fetch()` follows redirects even with `redirect: "manual"`.)

```bash
pnpm exec playwright install chromium
```

```bash
pnpm test:e2e
```

runs the Playwright end-to-end tests (`tests/e2e/`) against `astro dev`, one spec per area: booting and the terminal (`boot`), the clock (`clock`, also with every 9p file delayed) and time zones (`timezone`), every Ruby's `checks` (`ruby`), the cold-boot fallback for a bad or missing state (`fallback`), the persistent disk across reloads and tabs (`disk`), and networking (`network`). They need the guest image built first.

The `network` project also needs `pnpm build`: it runs the built Worker under `wrangler dev`, with the allowlist off on port 8787 and on at 8788 (`tests/e2e/network/*.env`), and sends `fixture.test` and `other.test` to a fixture server on 8790 (`TEST_UPSTREAM_OVERRIDES`). Those tests stub Turnstile and the fixture server answers for `siteverify`, except one tagged `@real-turnstile`, which uses the real widget against a third Worker on 8789 and needs the internet.

Set `BASE_URL` to run them against a server that's already running instead of starting `astro dev`, such as the Workers runtime locally (see [Deployment](#deployment)) or the live site:

```bash
BASE_URL=http://localhost:8787/ pnpm test:e2e
```

## Continuous integration

GitHub Actions (`.github/workflows/ci.yml`) runs on every pull request and every push to `main`, on x86_64 runners, where `linux/386` containers run natively (the workflow fails if a QEMU handler for i386 is registered). The `image` job runs on `ubuntu-24.04` rather than `ubuntu-latest`: on the Ubuntu 26.04 runner image, Docker's seccomp profile makes `socket()` fail for i386 binaries, so `apt-get update` can't reach the mirrors. `pnpm/setup` installs Node from `.node-version` and pnpm from `packageManager`, runs a frozen-lockfile `pnpm install`, and caches the pnpm store. There are three jobs:

| Job | Steps |
| --- | --- |
| `check` | `pnpm typecheck`, `pnpm test` (without a build, so the integration tests skip the built Worker) |
| `image` | `pnpm fetch:v86`, `pnpm test:ruby`, `pnpm build:image` (including the saved state), `pnpm build`, the integration tests again against the built Worker, then `pnpm test:e2e` in Chromium. On pushes to `main`, uploads `dist/` as the `dist` artifact. |
| `deploy` | Pushes to `main` only, after `check` and `image` pass: deploys the `dist` artifact to Cloudflare Workers, then smoke checks the live site (see [Deployment](#deployment)). |

The `image` job caches Docker layers in the GitHub Actions cache, so an unchanged guest image and Rubies aren't rebuilt from scratch. The build scripts do this when `STRATA_DOCKER_CACHE` is set to a cache backend such as `type=gha`: they then build with `docker buildx build` (on the builder named by `BUILDX_BUILDER`) with `--cache-from`/`--cache-to`, a scope per image, and `--load`. Unset (the default locally), they run a plain `docker build`. CI uses a `docker-container` buildx builder, since the default `docker` driver on its runners can't export a cache.

The job also caches the 9p conversion (`fs.json`, `flat/` and `build/images/debian/conversion.json`), keyed on the conversion key described under `pnpm build:image`. It restores the newest one before the build, and saves a new one only when the conversion actually ran. The saved state is still rebuilt on every run, which also checks that the image boots.

Both Dockerfiles run `apt-get update --error-on=any`, so an unreachable or changed bookworm mirror fails at the fetch with the mirror's error rather than later as a missing package. When the e2e tests fail, the Playwright HTML report and traces are uploaded as the `playwright-report` artifact.

## Deployment

The site is deployed to [Cloudflare Workers static assets](https://developers.cloudflare.com/workers/static-assets/) as a Worker named `strata` (`wrangler.jsonc`): the files in `dist/client/`, plus Astro's Worker in `dist/server/`, which only runs for what isn't an asset: `/session` and `/proxy`, and the 404 page. It lives at <https://strata.matias.workers.dev/>, on the Matias Korhonen Cloudflare account. To use a custom domain, add it as a `routes` entry with `"custom_domain": true` in `wrangler.jsonc` and update `SITE_URL` (below).

Deploys only happen from CI, never from a laptop: every push to `main` whose `check` and `image` jobs pass runs the `deploy` job, which deploys exactly the `dist/` that the e2e tests ran against with `wrangler deploy --config dist/server/wrangler.json`. That config is the one `astro build` generates from `wrangler.jsonc`, so the vars and the rate limit are fixed at build time (to build for a [Wrangler environment](https://developers.cloudflare.com/workers/wrangler/environments/), set `CLOUDFLARE_ENV` for `astro build`, not `--env` for the deploy). Wrangler uploads only the files Cloudflare doesn't already have (by content hash), so a deploy that doesn't change the image uploads a few small files. The new version goes live all at once, so a visitor never gets an `fs.json` or state that points at `flat/` files that aren't there yet. After deploying, the job checks the cache headers below with `curl -I` and runs `tests/e2e/boot.spec.ts` against the live site (restore from the saved state, the welcome, the clock, `uname -m`).

### Caching

`public/_headers` (copied into `dist/client/`, read by Workers at deploy time and not served) sets the cache headers for assets, and the Cloudflare adapter adds the rule for Astro's bundles. They don't apply to the Worker's responses:

| Path | `Cache-Control` |
| --- | --- |
| `images/<guest>/flat/*` (named by content SHA-256) and `_astro/*` (hashed by Astro) | `public, max-age=31536000, immutable` |
| Everything else: `index.html`, `fs.json`, `state.json`, `state.bin.zst`, `bios/*` | Workers' default, `public, max-age=0, must-revalidate`, with an `ETag` |

`src/boot.ts` fetches `fs.json`, `state.json` and the state with `cache: "no-cache"`, so a repeat visit revalidates them and gets `304 Not Modified` for any that haven't changed, rather than downloading the state again; after a deploy that changes them, it gets the new ones. The `.bin.zst` files have no registered type, so they're served as stored, with no `Content-Encoding` (checked under `wrangler dev`), and v86 gets the zstd bytes it decompresses itself; Cloudflare only compresses text-like types. `public/.assetsignore` keeps stray files such as `.DS_Store` out of the deployment.

### Limits

Workers static assets allows 20,000 files per version on the free plan (100,000 on paid) and 25 MiB per file. `dist/client/` has about 8,200 files, nearly all in `flat/`, and its largest file is the saved state, about 18 MiB. Each Ruby only adds the files that differ from what's already in the store, so the file count grows slowly, but a much larger guest image would need the store moved to R2. `pnpm build:state` fails if the compressed state comes out over 25 MiB (`MAX_ASSET_BYTES` in `src/state.ts`), rather than leave it for `wrangler deploy` to refuse.

A deploy replaces the whole set of files, so a `flat/` file that a new image no longer contains is gone as soon as the deploy is live. A page loaded just before such a deploy can then fail to read that file. Unchanged files keep their names across builds, so this only affects files that changed in that image rebuild, and reloading the page fixes it.

### Running it under Workers locally

```bash
pnpm build
```

```bash
pnpm preview
```

runs the build with `astro preview`, in workerd, on `http://localhost:4321/`, with the same asset handling and `_headers` rules as production, and the Worker. It takes vars and secrets from `.dev.vars`, like `astro dev`. To give the build other settings, run it with `wrangler dev` instead, e.g. with Turnstile's test keys as the e2e tests do:

```bash
pnpm exec wrangler dev --config dist/server/wrangler.json --env-file "$PWD/tests/e2e/network/open.env"
```

The env file's path must be absolute: wrangler reads a relative one from `dist/server/` and silently ignores it if it isn't there. As with `.dev.vars` (see [In development](docs/networking.md#in-development)), these settings need the fixture server running.

### Credentials

The `deploy` job runs in the `production` GitHub environment and reads:

| Name | Kind | What it is |
| --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | Environment secret | A Cloudflare API token with the **Account → Workers Scripts → Edit** permission for the account (the "Edit Cloudflare Workers" template works; add **Zone → Workers Routes → Edit** for the zone if a custom domain is added). |
| `CLOUDFLARE_ACCOUNT_ID` | Environment secret | The Cloudflare account ID. |
| `SITE_URL` | Repository or environment variable | The live site's URL, `https://strata.matias.workers.dev/`, for the smoke checks and the environment link. |

To set it up: create the `production` environment under the repository's **Settings → Environments** (optionally limited to the `main` branch), add the two secrets to it, and set `SITE_URL`. The Worker's own secrets (`TURNSTILE_SECRET_KEY` and `SESSION_SECRET`) live on Cloudflare, not in GitHub, and survive deploys (see [Networking](docs/networking.md)).

## Historic Rubies

Old Ruby releases are built separately from the guest image, for 32-bit x86 in an `i386/debian:bookworm` container (`rubies/Dockerfile`). Each one comes from its release tarball, pinned by SHA-256 in `rubies/versions.json`, plus a patch series in `rubies/patches/<version>/`, applied in order with `patch -p1`. It's installed to `/opt/ruby/<version>/` with a `ruby-<version>` symlink in `/usr/local/bin`; the release's `sample/` directory is copied, as shipped, to `/opt/ruby/<version>/sample/`, and the guest links it as `~/samples/<version>/`, read-only, which the welcome points at. So far there are:

| Version | Released | |
| --- | --- | --- |
| 0.49 | July 1994 | The oldest release that survives, from before Ruby was public. |
| 0.95 | December 1995 | The first public release. |
| 1.0-961225 | December 1996 | The first 1.0. |
| 1.2.6 | July 1999 | The last of 1.2, the first stable line after 1.0. |
| 1.4.6 | August 2000 | The last of 1.4. |
| 1.6.8 | December 2002 | The last of 1.6, and the last before 1.8. |
| 1.8.7-p374 | June 2013 | The last of 1.8, the Ruby of early Rails, and the last before 1.9's YARV. |

`pnpm build:image` builds each one and copies `/opt/ruby/<version>/` and the `ruby-<version>` symlink out of its image into `build/rubies/`, which the guest's Dockerfile copies over its root (`COPY --from=rubies . /`), so every `ruby-<version>` is on the guest's PATH without any compilers or build dependencies in the guest. What each adds to the 9p store, and what its first run after a page load fetches, as `pnpm test:e2e` logs it: just the binary, since the guest has already loaded `libm`, plus `libcrypt` (about 85 KiB) for whichever Ruby runs first (in the tests, 0.49):

| Version | Files | Size | Compressed | First run fetches |
| --- | --- | --- | --- | --- |
| 0.49 | 55 | 344 KiB | 112 KiB | 97 KiB (182 KiB with `libcrypt`) |
| 0.95 | 58 | 434 KiB | 164 KiB | 130 KiB |
| 1.0-961225 | 79 | 733 KiB | 277 KiB | 156 KiB |
| 1.2.6 | 136 | 1,290 KiB | 451 KiB | 238 KiB |
| 1.4.6 | 158 | 1,653 KiB | 570 KiB | 275 KiB |
| 1.6.8 | 194 | 2,213 KiB | 752 KiB | 312 KiB |
| 1.8.7-p374 | 713 | 10,390 KiB | 3,561 KiB | 412 KiB |

An extension is fetched the first time a script `require`s it (8 KiB for 1.0's `md5`, 21 KiB for its `socket`), and from 1.2, so is a file from the standard library (`lib/ruby/*.rb`, or `lib/ruby/<major.minor>/*.rb` from 1.4).

```bash
pnpm build:ruby
```

builds a `strata/ruby-<version>` image for every version, and

```bash
pnpm test:ruby
```

builds each one and smoke tests it in the container: its one-liner with `-e`, the bundled sample scripts listed under `checks.samples`, and the bundled `sample/test.rb` suite. Pass a version (`pnpm test:ruby 0.95`) to build or test just that one.

### Adding a version

Everything about a version lives in `rubies/`: its entry in `rubies/versions.json`, its patch series in `rubies/patches/<version>/`, and its notes. How to add one, the build settings every version shares, and the notes on each version's patches, extensions and bugs are in [rubies/README.md](rubies/README.md).

## Layout

```
images/<name>/Dockerfile   Guest images (one directory per image)
images/debian/control/     Guest service the page drives over the second serial port: clock, zone, network, terminal size, disk
images/debian/console/     Guest service that keeps kernel messages off the shell's serial console
images/debian/network/     systemd-networkd config for the guest's NIC, brought up on "net up"
images/debian/sysctl/      Guest sysctls: the soft-lockup detector is off (false alarms after a tab has been in the background)
images/debian/root.bashrc  root's shell settings in the guest
rubies/Dockerfile          Builds one historic Ruby for i386 (copied into the guest by build:image)
rubies/versions.json       Pinned Ruby tarballs, known test failures and per-version test data
rubies/README.md           Adding a Ruby, shared build settings, and notes on each version
rubies/patches/<version>/  Patch series applied to each Ruby release
scripts/                   Asset fetching, image, saved-state, Ruby and icon build scripts
icons/                     The maskable icon's source (the main one is public/icon.svg), for scripts/build-icons.sh
.github/workflows/ci.yml   CI: unit tests, image build, e2e tests and deployment
astro.config.mjs           Astro config: the Cloudflare adapter, and the Vite settings for v86
wrangler.jsonc             Cloudflare Workers config (vars, the rate limit; astro build generates the deployable one)
public/_headers            Cache headers for Workers static assets
public/                    Also the icons and web app manifest
src/pages/                 The home page, vm/, the 404 page, and the /session and /proxy endpoints
src/layouts/Base.astro     The <head> every page shares
src/components/            Figlet art, the list of Rubies and the boot prompt on the home page
src/styles/global.css      The home page's WebTUI layers and imports, colours and layout
src/style.css              The VM page's styles
src/server/                What /session (Turnstile) and /proxy (the guest's HTTP proxy) do, as plain (Request, Env) functions
src/guest.ts               Guest definitions, v86 options and clock/prompt helpers shared with the state build
src/rubies.ts              Ruby command names, shell quoting and the welcome text, shared with scripts/rubies.ts
src/state.ts               Saved-state manifest check
src/disk.ts                The persistent disk: v86 buffer, IndexedDB store, the one-tab lock (shared with the state build)
src/disk-status.ts         The disk's line and reset link at the top of the VM page
src/boot.ts                Chooses between restoring the saved state and a cold boot
src/serial-batcher.ts      Batches serial output into one terminal write per frame
src/network.ts             Turnstile, the session cookie and its renewal, on the page
src/main.ts                Wires v86's first serial port to ghostty-web, sends the clock, prints the welcome
v86.lock.json              Pinned v86 commit and checksums of fetched files
docs/                      How the page and the guest work together: control service, clock, terminal, disk, networking
tests/                     Unit, integration and e2e tests, and their shared fixtures (support/)
vitest.config.ts           Vitest config for the unit and integration tests
playwright.config.ts       Playwright config: astro dev, and the Workers and fixture server for the network tests
```

## Pinned versions

npm dependencies are locked by `pnpm-lock.yaml`, and Node and pnpm by `.node-version` and `packageManager`. `package.json` uses ranges for everything except v86 and the two pre-1.0 packages, `ghostty-web` and `@webtui/css`. v86 stays exact because the saved state and `v86.lock.json` both depend on its version: the lock file pins the commit the npm package was built from and the checksums of the BIOS images and image tools fetched from it. Ruby tarballs are pinned by SHA-256 in `rubies/versions.json`, the guest and Ruby build base images by digest in `images/debian/Dockerfile` and `rubies/Dockerfile`, and the Python image for the v86 tools by digest in `scripts/build-image.mjs`.

The guest kernel isn't pinned: it's whatever `linux-image-686` bookworm has at build time.

To update v86, bump the npm version, set `commit` in `v86.lock.json` to the commit in the package's version string (`npm view v86 version`), and update the checksums.

The guest image is adapted from v86's [`tools/docker/debian`](https://github.com/copy/v86/tree/9457e7a2f6890f3133bb6ac0f749e588f63c4c36/tools/docker/debian) example.
