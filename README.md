# Strata

Run Ruby's earliest releases in the browser, from 0.49 (1994) to 1.8.7 (2013), with nothing to install. Each one is built from its original source for 32-bit x86 and runs in a terminal at a root shell, alongside its bundled sample scripts (see [Historic Rubies](#historic-rubies)).

To make that work, the page runs a small Debian guest in [v86](https://github.com/copy/v86), an x86 emulator in WebAssembly, and shows its serial console in a [ghostty-web](https://github.com/coder/ghostty-web) terminal:

- **Fast start:** instead of booting Linux, the page restores a snapshot saved at the shell prompt (`state.bin.zst`, about 21 MiB), so it reaches a prompt in a few seconds. If the snapshot doesn't match the image (checked against `state.json`, see `src/state.ts`), or is missing or damaged, it cold boots instead.
- **Lazy files:** the guest's root filesystem is served over virtio 9p. The page fetches a JSON index up front, and each file only when the guest reads it, so a Ruby is downloaded the first time it runs.
- **Your files:** everything the guest writes is gone on reload, except under `~/work`, a disk kept in the browser's IndexedDB (see [The persistent disk](docs/persistent-disk.md)). Drop files on the page to put them there, and take them out with `download FILE` (see [File transfers](docs/files.md)).
- **Static site:** built with [Astro](https://astro.build/) as prerendered files, plus a small Cloudflare Worker (through [`@astrojs/cloudflare`](https://docs.astro.build/en/guides/integrations-guide/cloudflare/)) that only gives the guest an HTTP proxy (see [Networking](docs/networking.md)); everything else works without it.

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
| `pnpm build:image` | Builds every Ruby in `rubies/versions.toml` (see [Historic Rubies](#historic-rubies)) and stages their install directories in `build/rubies/`, then builds `images/debian/` with `docker build --platform linux/386` (with `build/rubies/` as the `rubies` build context), exports it, strips container-only files, and converts it with `fs2json.py` (index: `public/images/debian/fs.json`) and `copy-to-sha256.py` (content-addressed store: `public/images/debian/flat/`). The export and conversion are skipped when nothing they depend on has changed: the image ID, `filter-rootfs.py`, the two v86 tools and the Python image are hashed into a key recorded in `build/images/debian/conversion.json` after each conversion. Then runs `pnpm build:state`, so the saved state is always rebuilt with the image. |
| `pnpm build:state` | Boots the built image in v86 under Node, waits for the shell prompt on the serial port, checks that the guest's control and file services are listening and answering (see [The control service](docs/control-service.md) and [File transfers](docs/files.md)), and saves the emulator state (`public/images/debian/state.bin.zst`, zstd level 19) with its manifest (`state.json`), failing if it's over Workers' 25 MiB limit per static asset (see [Limits](#limits)). Takes about a minute; set `VERBOSE=1` to watch the console. |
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

Open the printed URL and follow the link to `vm/`; the page restores the saved state and shows a root shell within a few seconds (a cold boot, when there is no usable state, takes about half a minute). In the browser console, `strata.emulator` and `strata.term` are the v86 and ghostty-web instances, `strata.bootMode` is `"state"` or `"cold"`, `strata.disk` is the persistent disk (`GuestDisk` in `src/disk.ts`), and `strata.files` is the connection for file transfers (`FileChannel` in `src/files.ts`).

## How it works

How the page and the guest work together is in [`docs/`](docs/):

- [The control service](docs/control-service.md): how the page talks to the guest over its second serial port.
- [The guest's clock](docs/clock.md): setting the guest's clock and time zone from the browser, after a restore and on a cold boot.
- [The terminal](docs/terminal.md): passing the terminal's size to the serial console, typing straight after Enter, and the bar of keys the browser keeps.
- [The persistent disk](docs/persistent-disk.md): `~/work`, kept in IndexedDB.
- [File transfers](docs/files.md): uploads and downloads, over a virtio console.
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

runs the Vitest unit tests (`tests/unit/`), which need nothing built, and the Worker's integration tests (`tests/integration/`). A few integration tests use Cloudflare's real `siteverify` and DNS over HTTPS, so they need the internet, and the ones for the built Worker are skipped until you've run `pnpm build`.

```bash
pnpm exec playwright install chromium
```

```bash
pnpm test:e2e
```

runs the Playwright end-to-end tests (`tests/e2e/`) against `astro dev`. They need the guest image built first, the `network` project also needs `pnpm build`, and one test tagged `@real-turnstile` needs the internet.

Set `BASE_URL` to run them against a server that's already running instead of starting `astro dev`, such as the Workers runtime locally (see [Deployment](#deployment)) or the live site:

```bash
BASE_URL=http://localhost:8787/ pnpm test:e2e
```

## Continuous integration

GitHub Actions (`.github/workflows/ci.yml`) runs on every pull request and every push to `main`, in three jobs:

| Job | Steps |
| --- | --- |
| `check` | `pnpm typecheck`, `pnpm test` (without a build, so the integration tests skip the built Worker) |
| `image` | `pnpm fetch:v86`, `pnpm test:ruby`, `pnpm build:image` (including the saved state), `pnpm build`, the integration tests again against the built Worker, then `pnpm test:e2e` in Chromium. On pushes to `main`, uploads `dist/` as the `dist` artifact. |
| `deploy` | Pushes to `main` only, after `check` and `image` pass: deploys the `dist` artifact to Cloudflare Workers, then smoke checks the live site (see [Deployment](#deployment)). |

The `image` job caches Docker layers and the 9p conversion, so an unchanged guest image isn't rebuilt from scratch; the saved state is rebuilt every run. The Playwright report, with traces of failed tries, is uploaded as the `playwright-report` artifact.

## Deployment

The site is a Worker named `strata` on [Cloudflare Workers static assets](https://developers.cloudflare.com/workers/static-assets/), live at <https://strata.matias.workers.dev/> on the Matias Korhonen Cloudflare account. It's deployed only from CI, by the `deploy` job on every push to `main` whose `check` and `image` jobs pass.

- **What's served:** the files in `dist/client/`, plus Astro's Worker in `dist/server/`, which only runs for what isn't an asset: `/session`, `/proxy` and the 404 page.
- **What's deployed:** exactly the `dist/` the e2e tests ran against, with `wrangler deploy --config dist/server/wrangler.json`. `astro build` generates that config from `wrangler.jsonc`, so the vars and the rate limit are fixed at build time. For a [Wrangler environment](https://developers.cloudflare.com/workers/wrangler/environments/), set `CLOUDFLARE_ENV` for `astro build`, not `--env` for the deploy.
- **Uploads:** Wrangler skips files Cloudflare already has (by content hash), so a deploy that doesn't change the image uploads only a few small files.
- **Going live:** the new version goes live all at once, so a visitor never gets an `fs.json` or state that points at `flat/` files that aren't there yet.
- **Smoke checks:** after deploying, the job checks the cache headers below with `curl -I` and runs `tests/e2e/boot.spec.ts` against the live site (restore from the saved state, the welcome, the clock, `uname -m`).
- **Custom domain:** add it as a `routes` entry with `"custom_domain": true` in `wrangler.jsonc` and update `SITE_URL` (below).

### Caching

The `flat/` files (named by content hash) and Astro's `_astro/` bundles are cached as immutable for a year; everything else, including `fs.json` and the saved state, revalidates on every visit and comes back as a `304` when unchanged. The rules are in `public/_headers`, and `public/.assetsignore` keeps stray files out of the deployment.

### Limits

Workers static assets limits how many files a version has and how big each can be, and the site is well inside both. Each deploy also replaces every file at once.

- **Files:** 20,000 per version on the free plan (100,000 on paid). `dist/client/` has about 8,200, nearly all in `flat/`. Each Ruby only adds the files that differ from what's already in the store, so the count grows slowly, but a much larger guest image would need the store moved to R2.
- **File size:** 25 MiB per file. The largest is the saved state, about 21 MiB; `pnpm build:state` fails if it comes out over 25 MiB (`MAX_ASSET_BYTES` in `src/state.ts`), rather than leave it for `wrangler deploy` to refuse.
- **Removed files:** a deploy replaces the whole set of files, so a page loaded just before a deploy can fail to read a `flat/` file the new image no longer has. Unchanged files keep their names, so this only affects files changed in that rebuild, and reloading the page fixes it.

### Running it under Workers locally

```bash
pnpm build
```

```bash
pnpm preview
```

runs the build with `astro preview`, in workerd, on `http://localhost:4321/`, with the same asset handling and `_headers` rules as production, and the Worker. It takes vars and secrets from `.dev.vars`, like `astro dev`. To give the build other settings, run it with `wrangler dev` instead, e.g. with Turnstile's test keys as the e2e tests do:

```bash
CHOKIDAR_USEPOLLING=1 CHOKIDAR_INTERVAL=60000 pnpm exec wrangler dev --config dist/server/wrangler.json --env-file "$PWD/tests/e2e/network/open.env"
```

Without the `CHOKIDAR_` variables it fails on macOS with `spawn EBADF`, because there are too many assets to watch (see `tests/support/wrangler.ts`).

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

Old Ruby releases are built separately from the guest image, for 32-bit x86 in an `i386/debian:bookworm` container (`rubies/Dockerfile`), from their release tarballs plus a patch series each. `pnpm build:image` copies each one into the guest as `/opt/ruby/<version>/`, with a `ruby-<version>` command on the PATH and its bundled samples at `~/samples/<version>/`, so the guest needs no compilers. So far there are:

| Version | Released | |
| --- | --- | --- |
| 0.49 | July 1994 | The oldest release that survives, from before Ruby was public. |
| 0.95 | December 1995 | The first public release. |
| 1.0-961225 | December 1996 | The first 1.0. |
| 1.2.6 | July 1999 | The last of 1.2, the first stable line after 1.0. |
| 1.4.6 | August 2000 | The last of 1.4. |
| 1.6.8 | December 2002 | The last of 1.6, and the last before 1.8. |
| 1.8.7-p374 | June 2013 | The last of 1.8, the Ruby of early Rails, and the last before 1.9's YARV. |

```bash
pnpm build:ruby
```

builds a `strata/ruby-<version>` image for every version, and

```bash
pnpm test:ruby
```

builds and smoke tests each one in its container. Pass a version (`pnpm test:ruby 0.95`) to build or test just that one.

How to add a version, the build settings every version shares and what each one adds to the guest are in [rubies/README.md](rubies/README.md); notes on each version and what its patches are for are in its entry in [rubies/versions.toml](rubies/versions.toml).

## Layout

```
images/<name>/Dockerfile   Guest images (one directory per image)
images/debian/control/     Guest service the page drives over the second serial port: clock, zone, network, terminal size, disk
images/debian/files/       Guest service for file transfers with the page, and the download command
images/debian/console/     Guest service that keeps kernel messages off the shell's serial console
images/debian/network/     systemd-networkd config for the guest's NIC, brought up on "net up"
images/debian/sysctl/      Guest sysctls: the soft-lockup detector is off (false alarms after a tab has been in the background)
images/debian/root.bashrc  root's shell settings in the guest
rubies/Dockerfile          Builds one historic Ruby for i386 (copied into the guest by build:image)
rubies/versions.toml       Pinned Ruby tarballs, test data, notes and patch descriptions
rubies/README.md           Adding a Ruby, the versions.toml fields, shared build settings, and sizes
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
src/components/            The home page's Figlet art, list of Rubies and boot prompt, and the VM page's top bar, disk status and keys bar
src/styles/theme.css       WebTUI's colours and font, for every page
src/styles/global.css      The home page's WebTUI layers and imports, and layout
src/styles/vm.css          The VM page's WebTUI imports, layout and notes (its components have their own styles)
src/server/                What /session (Turnstile) and /proxy (the guest's HTTP proxy) do, as plain (Request, Env) functions
src/guest.ts               Guest definitions, v86 options and clock/prompt helpers shared with the state build
src/rubies.ts              Ruby command names, shell quoting and the welcome text, shared with scripts/rubies.ts
src/state.ts               Saved-state manifest check
src/disk.ts                The persistent disk: v86 buffer, IndexedDB store, the one-tab lock (shared with the state build)
src/disk-status.ts         The disk's button and popover at the top of the VM page
src/ext4.ts                How full the disk is, from its filesystem's metadata
src/files.ts               File transfers with the guest over a virtio console port (shared with the state build)
src/files-ui.ts            The upload button, dropping files, saving downloads, and the note on how they're going
src/keys.ts                The bar of keys over the terminal, for ones the browser keeps or a touch keyboard lacks
src/boot.ts                Chooses between restoring the saved state and a cold boot
src/serial-batcher.ts      Batches serial output into one terminal write per frame
src/network.ts             Turnstile, the session cookie and its renewal, on the page
src/main.ts                Wires v86's first serial port to ghostty-web, sends the clock, prints the welcome
v86.lock.json              Pinned v86 commit and checksums of fetched files
docs/                      How the page and the guest work together: control service, clock, terminal, disk, file transfers, networking
tests/                     Unit, integration and e2e tests, and their shared fixtures (support/)
vitest.config.ts           Vitest config for the unit and integration tests
playwright.config.ts       Playwright config: astro dev, and the Workers and fixture server for the network tests
```

## Pinned versions

Besides the lock file, a few things are pinned exactly:

- **v86:** an exact version in `package.json`, because the saved state and `v86.lock.json` depend on it. The lock file pins the commit the npm package was built from and the checksums of the BIOS images and image tools fetched from it.
- **`ghostty-web` and `@webtui/css`:** exact versions, since they're pre-1.0.
- **Ruby tarballs:** by SHA-256 in `rubies/versions.toml`.
- **Docker base images:** by digest, in `images/debian/Dockerfile` and `rubies/Dockerfile`, and the Python image for the v86 tools in `scripts/build-image.mjs`.

The guest kernel isn't pinned: it's whatever `linux-image-686` bookworm has at build time.

To update v86, bump the npm version, set `commit` in `v86.lock.json` to the commit in the package's version string (`npm view v86 version`), and update the checksums.

The guest image is adapted from v86's [`tools/docker/debian`](https://github.com/copy/v86/tree/9457e7a2f6890f3133bb6ac0f749e588f63c4c36/tools/docker/debian) example.

The icons in the VM page's top bar are from [Memory](https://github.com/Pictogrammers/Memory) by Pictogrammers (`@pictogrammers/memory-svg`), under the Apache License 2.0.
