# Historic Rubies

How to add a historic Ruby to Strata, the build settings every version shares, what each version adds to the guest, and what each version needed to build for 32-bit x86 in `i386/debian:bookworm` and what's odd about it once built. How the Rubies are built into the guest image and tested is in the main README's [Historic Rubies](../README.md#historic-rubies) section.

## Adding a version

Everything about a version is in its `rubies/versions.json` entry, which `scripts/rubies.ts` validates; no script or test names a version. To add one:

1. Add an entry keyed by the version: lowercase letters, digits, `.`, `_` and `-`, starting with a letter or digit, since it names the Docker tag and the `ruby-<version>` command. Use the tarball's full name (`1.0-961225`, not `1.0`, which the later 1.0 snapshots also called themselves):

   | Field | |
   | --- | --- |
   | `released` | The release date, `YYYY-MM-DD`, shown in the page's welcome. |
   | `url`, `sha256` | The release tarball and its SHA-256. |
   | `knownTestFailures` | Optional: `sample/test.rb` cases that fail because of bugs in the release itself. |
   | `testSuite` | Optional: `false` for a release whose `sample/test.rb` isn't a test suite, so `test:ruby` doesn't run it. 0.49's prints its arguments. |
   | `checks.oneLiner` | `code` run with `-e` and its exact `output`, for `test:ruby` and the e2e tests. |
   | `checks.stdin` | A `script` (an array of lines) typed on stdin in the e2e tests, and the first line of its `output`. |
   | `checks.busyLoop` | Code for `-e` that never finishes, interrupted with Ctrl-C in the e2e tests. |
   | `checks.localOffset` | Code for `-e` that prints the UTC offset of `Time.now` like `date +%z` (e.g. `+0530`), for the time zone e2e tests. |
   | `checks.interruptStatus` | Optional: the exit status expected after that Ctrl-C, if it isn't 130 (killed by SIGINT). Ruby 1.0 raises `Interrupt` and exits with 1. |
   | `checks.http` | Optional: code for `-e` that makes a plain HTTP GET with whatever the version has and prints the response, run as `ruby -e <code> <host> <path>` by the networking e2e test. Leave it out for a version with nothing usable (Ruby 0.95 has no socket extension). |
   | `checks.samples` | Bundled `sample/` scripts for `test:ruby`: `script`, optional `args`, and exact `output`. |

   Syntax varies between releases (0.49 calls `true` `%TRUE` and reads arguments from `$ARGV`; 0.95 has `while TRUE` but no `loop do`; 1.0 has both), so write the checks in that version's dialect, and pick samples it ships.
2. Put its patch series in `rubies/patches/<version>/`, if it needs one, and describe the patches and anything else odd about the version in a section of its own below.
3. Run `pnpm test:ruby <version>` until it passes, then `pnpm build:image` and `pnpm test:e2e`, which pick it up automatically. On Apple silicon, `test:ruby` runs under emulation and can pass where CI and the guest crash (see [Ruby 1.2.6](#ruby-126)), so try anything suspicious in the guest too.

## Shared build settings

The tarball URL and the workarounds come from [ruby/all-ruby](https://github.com/ruby/all-ruby). Every version is configured with `CC="gcc -std=gnu89 -fcommon -fwrapv"`: `-fcommon` because several files define the same globals (GCC 10 made that a link error), `-std=gnu89` because it is the dialect the code was written in, and `-fwrapv` because these releases detect `Fixnum` overflow after the fact (`c = a * b; if (c / a != b)` in `fix_mul()`), which relies on signed overflow wrapping. Modern GCC treats that overflow as impossible and drops the check, so without `-fwrapv`, 1.2.6 computed `20!` as `-6612056801280`. It's also configured with `--host=i686-pc-linux`: these releases' `config.guess` reads `uname -m`, which is `i686` under emulation but `x86_64` when an x86_64 host runs the container natively, as CI does, and it doesn't recognise `x86_64`. Ruby 1.0 names the directory its extensions install to after the host, so without `--host` they would land in `lib/ruby/-/` on CI and `lib/ruby/i686-linux/` locally.

The build runs in a tmpfs copy of the source tree. Under emulation, as on Apple silicon, glibc's 32-bit `readdir()` gets the overlay filesystem's 64-bit directory offsets and stops with `EOVERFLOW`, so every directory written in an image layer reads as empty. That went unnoticed while `make install` was a list of `cp`s, but from 1.2, `instruby.rb` globs `lib/*.rb` to install the standard library, and installed none of it. On an x86_64 host the kernel gives 32-bit programs 32-bit offsets, so CI never saw it, and tmpfs offsets fit either way. (The same goes for `Dir[]` and `Dir.entries` in `pnpm test:ruby`'s containers, which is why no check lists a directory. The guest's 9p filesystem is unaffected.)

After `make install`, the binary is stripped (1.2's `instruby.rb` no longer does, which left it at 1.7 MiB) and `libruby.a`, which 1.2 also installs for embedding Ruby in C programs, is removed, since the guest has no compiler.

The build image has no development headers beyond libc's, so extensions that need another library (`curses`, `dbm`, `gdbm`, `readline`, `tcltklib`, and so on) are skipped, and those that build link only against libc. The guest needs no extra libraries for any version, and each extension is fetched only when a script `require`s it.

## Size in the guest

What each version adds to the guest's 9p store, and what its first run after a page load fetches, as `pnpm test:e2e` logs it: just the binary, since the guest has already loaded `libm`, plus `libcrypt` (about 85 KiB) for whichever Ruby runs first (in the tests, 0.49):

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

## Ruby 0.49

The oldest Ruby in all-ruby, from 18 July 1994, 17 months before the first public release. It's Ruby before most of what makes it look like Ruby: constants are spelt `%name` and `true` is `%TRUE`, the arguments are `$ARGV`, the version is `$VERSION`, exceptions are caught with `protect ... resque ... end`. There is no `ext/` or `lib/`: sockets are built into the interpreter (as `dbm` would be, given `<ndbm.h>`), so the install is just `bin/ruby`.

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

Unlike the bugs left alone in 0.95 and 1.0, `0009` is patched because it takes down the interpreter on the most common mistake there is, a misspelt method name, including any method 0.49 doesn't have yet (`File.open`, `Integer()`).

`sample/test.rb` only prints its arguments, so `testSuite` is `false`, and the samples are the only checks of the interpreter beyond `-e`. One bug matters for `checks.http`: `TCPsocket.open` stores a numeric port without `htons()`, so `TCPsocket.open(host, 80)` connects to port 20480 and hangs. A service name goes through `getservbyname()`, which returns it in network order, so the check opens `"http"` (which needs `/etc/services`, from the guest's `netbase`). Ctrl-C kills it with SIGINT, as for 0.95.

## Ruby 0.95

The patches in `rubies/patches/0.95/`:

| Patch | Why |
| --- | --- |
| `0001-convert-varargs-to-stdarg` | GCC no longer implements `<varargs.h>`; the variadic functions now use `<stdarg.h>` with prototypes (generated with all-ruby's converter). |
| `0002-include-errno-h` | `extern int errno;` doesn't link against glibc's thread-local `errno`; `ruby.h` now includes `<errno.h>`. |
| `0003-glob-use-alloca-h` | `glob.c` declared `alloca()` as an external function under GCC, and glibc has none; it now includes `<alloca.h>`. |
| `0004-io-glibc-read-data-pending` | `io.c` didn't recognise modern glibc's stdio and fell back to an undefined `ReadDataPending()`; it now reads glibc's buffer pointers. |

Not patched: `sys_errlist` only appears in `missing/strerror.c`, which isn't built because `configure` finds `strerror`, and nothing in `ext/` is enabled in 0.95's `ext/Setup` (bar `tkutil`, which is skipped without Tk), so there are no shared libraries to link.

One case in `sample/test.rb` fails, and is expected to: `array 2`, because `[0, 1, 2, 3, 4][1..3]` returns `[]`. That's a bug in 0.95 itself (`beg_len()` in `array.c` tests `beg < end` where it means `beg > end`), so it is left alone and listed under `knownTestFailures` in `rubies/versions.json`; the test fails if anything else fails, or if that case starts passing.

## Ruby 1.0-961225

The patches in `rubies/patches/1.0-961225/`:

| Patch | Why |
| --- | --- |
| `0001-convert-varargs-to-stdarg` | As for 0.95, generated with all-ruby's converter. |
| `0002-glob-use-alloca-h` | As for 0.95 (all-ruby's `glob-alloca`, the same change at a different line). |
| `0003-io-glibc-read-data-pending` | As for 0.95. 1.0 already tests `_STDIO_USES_IOSTREAM` and `_IO_fpos_t`, but modern glibc defines neither, so it now tests `__GLIBC__` too (all-ruby's `glibc-stdio`). |
| `0004-error-glibc-sys-nerr` | `error.c` sizes its table of `Errno` classes with `sys_nerr`, which glibc 2.32 stopped exporting to newly linked programs. Under glibc it now uses 255, above Linux's largest errno (133). all-ruby only patches this on FreeBSD, with `error-sysnerr`. |

Not patched: 0.95's `errno` patch isn't needed, because every file that declares `extern int errno;` includes `<errno.h>` first, so the declaration expands to glibc's macro. `strerror` is found by `configure`, as for 0.95, so `missing/strerror.c` (the other user of `sys_nerr`) isn't built. all-ruby's `glob-voidalloca` only matters where `<alloca.h>` isn't included, which `0002` rules out.

Unlike 0.95, Ruby 1.0's `ext/extmk.rb` builds every extension that isn't listed in `ext/Setup` as a shared library, and `ext/Setup` lists none, so `make install` puts six into `/opt/ruby/1.0-961225/lib/ruby/i686-linux/`: `etc`, `kconv`, `marshal`, `md5`, `socket` and `tkutil` (`dbm` is skipped). `socket` asks for `-lnsl`, but Debian links with `--as-needed` and it uses nothing from it. `tkutil` loads but is no use without Tk. `marshal` and `md5` build with warnings that they pass `argv` as a `VALUE` rather than a `VALUE *`, which is harmless on 32-bit x86, where both are 32 bits.

Every case in 1.0's `sample/test.rb` passes, including `array 2`, so `knownTestFailures` is empty. Its `test.rb` reports results differently from 0.95's (`not ok <case> <n> -- <caller>`, and `end of test(test: <count>)`), and `scripts/test-ruby.mjs` reads both.

One bug in the release matters in the browser: `loop do end`, with an empty block, can't be interrupted. Ruby 1.0 handles SIGINT, SIGQUIT and SIGTSTP by setting a flag that `rb_eval()` checks after evaluating a node, and `loop` is a C `for (;;) rb_yield(Qnil);` that, with nothing in the block, never evaluates one. There's no second shell in the page to kill it from, so it needs a reload. Any block with something in it (`loop do x = 1 end`, as `checks.busyLoop` uses) and `while TRUE; end` stop on Ctrl-C as expected. It's left unpatched, like 0.95's `array 2`.

## Ruby 1.2.6

The patches in `rubies/patches/1.2.6/`:

| Patch | Why |
| --- | --- |
| `0001-io-glibc-read-data-pending` | As for 1.0 (all-ruby's `glibc-stdio`). |
| `0002-error-glibc-sys-nerr` | As for 1.0: `error.c` still sizes its `Errno` table with `sys_nerr`. all-ruby's FreeBSD-only equivalent is `error-sysnerr2`. |
| `0003-st-unsigned-numhash` | Not in all-ruby. `st.c` hashes a numeric key with `n % modulus` on a signed `int`, and `Marshal` keys its tables by object address, so once the heap is above 2 GiB the bucket index is negative and the table is written out of bounds. `Marshal.dump` of a `Float` or any non-empty `String` crashed with a segfault. It now hashes the key as unsigned, as 1.4's `numhash()` does. |

Not patched: 1.1b9_19 and later use `<stdarg.h>` themselves, so there's no varargs conversion, and `glob.c` includes `<alloca.h>` when `configure` finds it, so all-ruby's `glob-alloca` stops before 1.2.

`make install` puts six extensions in `lib/ruby/i686-linux/`: `etc`, `fcntl`, `kconv`, `md5`, `socket` and `tkutil` (`marshal` moved into the interpreter in 1.1), and 61 libraries in `lib/ruby/`.

1.2's `sample/test.rb` runs `./miniruby`, the interpreter `make` builds before the extensions, where 1.0's ran `./ruby`, so `scripts/test-ruby.mjs` links both names. Every case passes with `-fwrapv` in `CC` (`bignum 8` failed without it; see [Shared build settings](#shared-build-settings)) and `0003`, so `knownTestFailures` is empty. Ctrl-C raises `Interrupt`, as in 1.0, so `checks.interruptStatus` is 1, and 1.0's uninterruptible empty `loop do end` is still there.

`0003` only matters where the heap is above 2 GiB: in the guest, whose 3 GiB user address space puts it at `0xb7…`, and on CI, where the 32-bit container runs natively on an x86_64 kernel. Under emulation, as on Apple silicon, qemu-user maps the program low, so `pnpm test:ruby` passes there without it; CI's run is the one that catches this kind of bug. (`test.rb`'s `marshal` case crashed at line 922.)

## Ruby 1.4.6

The patches in `rubies/patches/1.4.6/`, the same two as 1.2.6's:

| Patch | Why |
| --- | --- |
| `0001-io-glibc-read-data-pending` | As for 1.0 (all-ruby's `glibc-stdio`). |
| `0002-error-glibc-sys-nerr` | As for 1.0. 1.4 skips `extern int sys_nerr;` when `sys_nerr` is a macro, as on Cygwin, so the glibc constant goes before that test. all-ruby's FreeBSD-only equivalent is `error-sysnerr2` (to 1.4.2) and `error-sysnerr3`. |

1.4 versions its library directory: libraries go in `lib/ruby/1.4/` (63 in the top level, 83 files with `cgi/`, `irb/` and `net/`) and extensions in `lib/ruby/1.4/i686-linux/`: `etc`, `fcntl`, `md5`, `nkf` (which replaced `kconv`), `pty`, `sdbm`, `socket` and `tkutil`.

`sample/test.rb` passes in full. `sample/sieve.rb` no longer counts 1 as a prime, so its expected output starts at 2. Ctrl-C and the empty `loop do end` behave as in 1.2.6. `TCPsocket` is now `TCPSocket` (the old name still works), and `checks.http` uses the new one.

## Ruby 1.6.8

The patch in `rubies/patches/1.6.8/`:

| Patch | Why |
| --- | --- |
| `0001-io-glibc-read-data-pending` | As for 1.0 (all-ruby's `glibc-stdio`, which stops at 1.6.8). |

Not patched: 1.6 keeps its `Errno` classes in a hash rather than a table sized by `sys_nerr`, so `error.c` no longer refers to it.

Libraries go in `lib/ruby/1.6/` (72 in the top level, 115 files with `cgi/`, `irb/`, `net/`, `shell/` and `uri/`) and extensions in `lib/ruby/1.6/i686-linux/`: `digest` (with `digest/md5`, `digest/rmd160`, `digest/sha1` and `digest/sha2`, replacing `md5`), `etc`, `fcntl`, `nkf`, `pty`, `sdbm`, `socket`, `syslog` and `tkutil`.

`sample/test.rb` passes in full, and the samples and Ctrl-C behave as in 1.4.6, except that an empty `loop do end` can now be interrupted too.

## Ruby 1.8.7-p374

The last release of 1.8 (27 June 2013), and of Matz's original interpreter: 1.9 replaced its evaluator with YARV. It needs no patches: all-ruby's one patch for 1.8.7, `math-define-erange`, stops at p22. It builds with GCC 12 using the same `CC` as the others, although all-ruby builds 1.8.6 and 1.8.7 on bullseye.

It's much bigger than the rest: 713 files and 10.1 MiB installed (3.5 MiB compressed), against 2.2 MiB for 1.6.8, because 1.8 brought most of the standard library people remember (`yaml`, `rexml`, `webrick`, `drb`, `soap`, `rdoc`, `test/unit`). Libraries go in `lib/ruby/1.8/` (82 in the top level) and extensions in `lib/ruby/1.8/i686-linux/`: `bigdecimal`, `digest` (with `bubblebabble`, `md5`, `rmd160`, `sha1` and `sha2`), `dl`, `etc`, `fcntl`, `iconv`, `io/wait`, `nkf`, `pty`, `racc/cparse`, `sdbm`, `socket`, `stringio`, `strscan`, `syck` (behind `yaml`), `syslog` and `thread`. `openssl` and `zlib` are among those skipped. (`openssl` wouldn't build anyway: Ruby only supports OpenSSL 3 from 3.1, and all-ruby leaves it out below 2.4.)

`make install` also puts `erb`, `irb`, `rdoc`, `ri` and `testrb` in `bin/`. Only `ruby` is linked onto the PATH, but the others run by their full path, as `/opt/ruby/1.8.7-p374/bin/irb` (without line editing, for want of `readline`).

`sample/test.rb` passes in full. Unlike 1.2 to 1.6, Ctrl-C prints `Interrupt` and then kills the interpreter with SIGINT, so the exit status is the default 130 and there's no `checks.interruptStatus`. An empty `loop do end` stops too. `checks.http` uses `Net::HTTP.get` rather than a raw `TCPSocket`, as a script of the time would.
