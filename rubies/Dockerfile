# syntax=docker/dockerfile:1
#
# Builds one historic Ruby for 32-bit x86 from its release tarball plus the
# patch series in patches/ruby-<version>/, installed to /opt/ruby/<version>/
# with a ruby-<version> symlink in /usr/local/bin.
#
# Driven by scripts/build-ruby.mjs, which reads the tarball URL and checksum
# from rubies/versions.json and passes patches/ as the "patches" build context.

ARG BASE_IMAGE=i386/debian:bookworm@sha256:d7b4cda12aec9a2cca14c6720f4825664673e75caf70d6637d8553d166854703

FROM ${BASE_IMAGE} AS build
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update --error-on=any && \
    apt-get install -y --no-install-recommends \
        bison \
        build-essential \
        ca-certificates \
        curl \
        patch \
    && rm -rf /var/lib/apt/lists/*

ARG RUBY_VERSION
ARG RUBY_TARBALL_URL
ARG RUBY_TARBALL_SHA256
# Extra compiler flags; old releases need an old C dialect, -fcommon, and
# -fwrapv because they detect Fixnum overflow after the fact (c = a * b;
# c / a != b), which modern GCC otherwise optimises away.
ARG RUBY_CC="gcc -std=gnu89 -fcommon -fwrapv"

WORKDIR /usr/src
RUN test -n "${RUBY_VERSION}" && test -n "${RUBY_TARBALL_URL}" && test -n "${RUBY_TARBALL_SHA256}" && \
    curl -fsSL -o ruby.tar.gz "${RUBY_TARBALL_URL}" && \
    echo "${RUBY_TARBALL_SHA256}  ruby.tar.gz" | sha256sum -c - && \
    mkdir ruby && tar -xzf ruby.tar.gz -C ruby --strip-components=1 --no-same-owner && \
    rm ruby.tar.gz

# Copy every series so a version without patches doesn't need an empty directory.
COPY --from=patches . /usr/src/patches/
WORKDIR /usr/src/ruby
RUN set -e; for p in $(ls /usr/src/patches/ruby-${RUBY_VERSION}/*.patch 2>/dev/null | sort); do \
        echo "Applying $(basename "$p")"; \
        patch -p1 --forward --no-backup-if-mismatch < "$p"; \
    done

# make install doesn't create its target directories. --host because these
# releases' config.guess reads `uname -m`, which is i686 under emulation but
# x86_64 on an x86_64 host, which it doesn't recognise; 1.0 names the
# directory its extensions install to after the host.
#
# It builds in a tmpfs copy of the source tree. Under emulation (Docker on
# Apple silicon), a 32-bit readdir() on the overlay filesystem sees 64-bit
# directory offsets and stops with EOVERFLOW, so every directory written in
# an image layer reads as empty; from 1.2, instruby.rb globs lib/*.rb to
# install the standard library, and installed none of it. tmpfs offsets fit.
#
# From 1.2, make install (instruby.rb) no longer strips the binary, and
# copies libruby.a, for embedding Ruby in C programs. The binary is stripped
# (a no-op for earlier releases), and libruby.a removed, since the guest has
# no compiler.
RUN --mount=type=tmpfs,target=/usr/src/build \
    cp -a /usr/src/ruby /usr/src/build/ruby && cd /usr/src/build/ruby && \
    prefix=/opt/ruby/${RUBY_VERSION} && \
    CC="${RUBY_CC}" ./configure --prefix="$prefix" --host=i686-pc-linux && \
    make && \
    mkdir -p "$prefix/bin" "$prefix/lib/ruby" "$prefix/man/man1" && \
    make install && \
    strip "$prefix/bin/ruby" && \
    find "$prefix/lib" -name libruby.a -delete && \
    cp -R sample "$prefix/sample"

FROM ${BASE_IMAGE} AS ruby
ARG RUBY_VERSION
COPY --from=build /opt/ruby/ /opt/ruby/
RUN ln -s /opt/ruby/${RUBY_VERSION}/bin/ruby /usr/local/bin/ruby-${RUBY_VERSION}
