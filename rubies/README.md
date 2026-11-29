# Historic Rubies

How to add a historic Ruby to Strata, and the build settings every version shares. What each version needed to build for 32-bit x86 in `i386/debian:bookworm`, what's odd about it once built, and what each of its patches is for are in its entry in [`versions.toml`](versions.toml). How the Rubies are built into the guest image and tested is in the main README's [Historic Rubies](../README.md#historic-rubies) section.

## Adding a version

Everything about a version is in its `[[ruby]]` table in `rubies/versions.toml`, which `scripts/rubies.ts` loads and validates; no script or test names a version. The tables are in release order, oldest first. To add one:

1. Add a `[[ruby]]` table at the end, with these fields:

   | Field | |
   | --- | --- |
   | `version` | Lowercase letters, digits, `.`, `_` and `-`, starting with a letter or digit, since it names the Docker tag and the `ruby-<version>` command. Use the tarball's name (`1.8.7-p374`), except for 1.0, whose releases are only told apart by a date: that's `1.0`, and its full version (`1.0-971225`) is in its `notes`. |
   | `released` | The release date, as a TOML date (`1995-12-21`, unquoted), shown in the page's welcome. |
   | `url`, `sha256` | The release tarball and its SHA-256. |
   | `repl` | Optional: the interactive Ruby the release ships, as `{ command, script, readline }`. `command` is its name (`rbc`), installed as `<command>-<version>`; `script` is what it runs, relative to the install directory; `readline` (default `false`) is whether it edits lines with the release's `readline` extension. Unless `command` is `irb`, `irb-<version>` runs it too, after a notice saying what it is (see `repl.sh`). |
   | `knownTestFailures` | Optional: `sample/test.rb` cases that fail because of bugs in the release itself. |
   | `testSuite` | Optional: `false` for a release whose `sample/test.rb` isn't a test suite, so `test:ruby` doesn't run it. 0.49's prints its arguments. |
   | `notes` | Markdown (see below): what's odd about the version, what isn't patched and why, what `make install` puts where, and how it behaves in the tests. |
   | `checks.oneLiner` | `code` run with `-e` and its exact `output`, for `test:ruby` and the e2e tests. |
   | `checks.stdin` | A `script` typed on stdin, line by line, in the e2e tests, and the first line of its `output`. Write it as a multi-line string; no line may be empty. |
   | `checks.busyLoop` | Code for `-e` that never finishes, interrupted with Ctrl-C in the e2e tests. |
   | `checks.localOffset` | Code for `-e` that prints the UTC offset of `Time.now` like `date +%z` (e.g. `+0530`), for the time zone e2e tests. |
   | `checks.interruptStatus` | Optional: the exit status expected after that Ctrl-C, if it isn't 130 (killed by SIGINT). Ruby 1.0 raises `Interrupt` and exits with 1. |
   | `checks.http` | Optional: code for `-e` that makes a plain HTTP GET with whatever the version has and prints the response, run as `ruby -e <code> <host> <path>` by the networking e2e test. Leave it out for a version with nothing usable (Ruby 0.95 has no socket extension). |
   | `checks.curses` | Optional: `true` for a release with the `curses` extension, whose demos are in `sample/curses/`. |
   | `[[ruby.checks.samples]]` | Bundled `sample/` scripts for `test:ruby`: `script`, optional `args`, and exact `output`. |
   | `[[ruby.patches]]` | One per file in `rubies/patches/<version>/`, in the same order (see below). |

   Write Ruby code as literal strings (`'...'`), which need no escaping, and outputs as basic strings (`"...\n"`), so their newlines are explicit. Syntax varies between releases (0.49 calls `true` `%TRUE` and reads arguments from `$ARGV`; 0.95 has `while TRUE` but no `loop do`; 1.0 has both), so write the checks in that version's dialect, and pick samples it ships.
2. Put its patch series in `rubies/patches/<version>/`, if it needs one, and describe each patch in a `[[ruby.patches]]` table:

   | Field | |
   | --- | --- |
   | `file` | The file name in `rubies/patches/<version>/`. |
   | `why` | Markdown explaining the patch. Required unless `sameAs` is set, in which case it holds only what differs. |
   | `sameAs` | Optional: another version whose patch of the same purpose this one repeats. That version must have a patch with the same name after the number (`0001-io-glibc-read-data-pending.patch` matches `0003-io-glibc-read-data-pending.patch`). |
   | `upstream` | Optional: the [all-ruby](https://github.com/ruby/all-ruby) patch name, or an array of them. |
   | `upstreamNote` | Optional Markdown: context for `upstream` ("FreeBSD only."), or how all-ruby handles it without a patch ("all-ruby renames them in its Rakefile."). With neither field, the patch isn't in all-ruby. |

   The validator checks that the tables list exactly the `.patch` files in the directory, in order, and that every `sameAs` resolves.
3. Run `pnpm test:ruby <version>` until it passes, then `pnpm build:image` and `pnpm test:e2e`, which pick it up automatically. On Apple silicon, `test:ruby` runs under emulation and can pass where CI and the guest crash (see 1.2.6's notes), so try anything suspicious in the guest too.

### Markdown in `notes` and `why`

They're GitHub-flavoured Markdown, rendered on the version's page on the site (`/rubies/<version>/`, by `scripts/rubies-loader.ts` and `src/pages/rubies/[version].astro`):

- **Literal strings only** (`'''...'''`), so backslashes and quotes inside code spans need no escaping.
- **Lines wrapped at about 76 columns.** Markdown joins wrapped lines into one paragraph, and a blank line starts a new one.
- **No `#` or `##` headings**, which the validator rejects: the page adds the headings above them itself. Subsections start at `###`.
- **No patch lists in `notes`**: the page's is built from `patches`.
- **Links that work from both here and the site**: a relative path to a file in the repository (`README.md#shared-build-settings`) or an absolute GitHub URL, rather than an anchor in this README. Links to another version use `#ruby-<version>`, which becomes a link to its page.

## Shared build settings

The tarball URL and the workarounds come from [ruby/all-ruby](https://github.com/ruby/all-ruby). Every version is configured with `CC="gcc -std=gnu89 -fcommon -fwrapv"`: `-fcommon` because several files define the same globals (GCC 10 made that a link error), `-std=gnu89` because it is the dialect the code was written in, and `-fwrapv` because these releases detect `Fixnum` overflow after the fact (`c = a * b; if (c / a != b)` in `fix_mul()`), which relies on signed overflow wrapping. Modern GCC treats that overflow as impossible and drops the check, so without `-fwrapv`, 1.2.6 computed `20!` as `-6612056801280`. It's also configured with `--host=i686-pc-linux`: these releases' `config.guess` reads `uname -m`, which is `i686` under emulation but `x86_64` when an x86_64 host runs the container natively, as CI does, and it doesn't recognise `x86_64`. Ruby 1.0 names the directory its extensions install to after the host, so without `--host` they would land in `lib/ruby/-/` on CI and `lib/ruby/i686-linux/` locally.

The build runs in a tmpfs copy of the source tree. Under emulation, as on Apple silicon, glibc's 32-bit `readdir()` gets the overlay filesystem's 64-bit directory offsets and stops with `EOVERFLOW`, so every directory written in an image layer reads as empty. That went unnoticed while `make install` was a list of `cp`s, but from 1.2, `instruby.rb` globs `lib/*.rb` to install the standard library, and installed none of it. On an x86_64 host the kernel gives 32-bit programs 32-bit offsets, so CI never saw it, and tmpfs offsets fit either way. (The same goes for `Dir[]` and `Dir.entries` in `pnpm test:ruby`'s containers, which is why no check lists a directory. The guest's 9p filesystem is unaffected.)

After `make install`, the binary is stripped (1.2's `instruby.rb` no longer does, which left it at 1.7 MiB) and `libruby.a`, which 1.2 also installs for embedding Ruby in C programs, is removed, since the guest has no compiler.

The only development headers in the build image beyond libc's are readline's and ncurses', so extensions that need another library (`dbm`, `gdbm`, `tcltklib`, and so on) are skipped. From 1.0, `curses` is built, and links against `libncurses` (not the wide-character `libncursesw`, so it only draws ASCII) and `libtinfo`; its demos, which `make install` leaves behind in `ext/curses/`, are copied to `sample/curses/`. From 1.4, `readline` is built, for irb's line editing, and links against `libreadline` and `libtinfo`. The guest image has those libraries. The rest link only against libc, and each extension is fetched only when a script `require`s it.

## Size in the guest

What each version adds to the guest's 9p store, and what its first run after a page load fetches, as `pnpm test:e2e` logs it: just the binary, since the guest has already loaded `libm`, plus `libcrypt` (about 85 KiB) for whichever Ruby runs first (in the tests, 0.49):

| Version | Files | Size | Compressed | First run fetches |
| --- | --- | --- | --- | --- |
| 0.49 | 55 | 345 KiB | 112 KiB | 97 KiB (182 KiB with `libcrypt`) |
| 0.95 | 58 | 434 KiB | 164 KiB | 130 KiB |
| 1.0 | 97 | 1,001 KiB | 370 KiB | 195 KiB |
| 1.2.6 | 140 | 1,338 KiB | 467 KiB | 238 KiB |
| 1.4.6 | 163 | 1,736 KiB | 598 KiB | 275 KiB |
| 1.6.8 | 199 | 2,297 KiB | 781 KiB | 312 KiB |
| 1.8.7-p374 | 720 | 10,554 KiB | 3,610 KiB | 412 KiB |

An extension is fetched the first time a script `require`s it (9 KiB for 1.0's `md5`, 25 KiB for its `socket`), and from 1.2, so is a file from the standard library (`lib/ruby/*.rb`, or `lib/ruby/<major.minor>/*.rb` from 1.4).
