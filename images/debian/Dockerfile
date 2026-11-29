# Minimal 32-bit Debian guest for v86, booted with its root filesystem over
# virtio 9p. Adapted from v86's tools/docker/debian/Dockerfile (see README).
#
# Debian trixie dropped the i386 kernel, so this stays on bookworm.
FROM i386/debian:bookworm-slim@sha256:1f3abe640aabd37062ef40a5d5dc8cbd4680e9b489641c4d360ba67a60aa0f3f

ENV DEBIAN_FRONTEND=noninteractive

# The default, zstd, isn't installed, so initramfs-tools would warn and use gzip
# anyway. Before the kernel, whose installation makes the first initramfs.
RUN mkdir -p /etc/initramfs-tools/conf.d && \
    echo 'COMPRESS=gzip' > /etc/initramfs-tools/conf.d/compress

# libncurses6 and libreadline8 are for the historic Rubies' curses and readline
# extensions. curl, htop, less, procps (top, ps, free) and the editors are for
# people poking around the guest; nothing in the image needs them. The editors:
# - vim, not vim-nox, which only adds Lua, Perl, Python 3, Ruby and Tcl
#   scripting and pulls in libpython3 and Debian's own Ruby (confusing next
#   to the historic ones). vim-runtime is most of the ~2,000 files they add
#   to fs.json (which the page downloads before boot).
# - nano, the one newcomers try first.
# - mg, a small emacs-like editor instead of emacs-nox, whose thousands of
#   Lisp files would be in fs.json and fetched over 9p on its first start.
RUN apt-get update --error-on=any && \
    apt-get install -y --no-install-recommends \
        curl \
        htop \
        less \
        libncurses6 \
        libreadline8 \
        linux-image-686 \
        mg \
        nano \
        netbase \
        procps \
        systemd-sysv \
        tzdata \
        vim \
    && apt-get clean && \
    rm -rf /var/lib/apt/lists/*

# Zone files for strata-control, which sets the zone from the page's (see
# control/). tzdata leaves /etc/localtime at Etc/UTC, so the image and the saved
# state stay in UTC. right/ (leap-second clocks, which make `date` run
# seconds slow) is a second copy of every zone that nothing here uses.
RUN rm -rf /usr/share/zoneinfo/right && \
    test "$(readlink /etc/localtime)" = /usr/share/zoneinfo/Etc/UTC

# Passwordless root, logged in automatically on the first serial port.
RUN passwd -d root && \
    mkdir -p /etc/systemd/system/serial-getty@ttyS0.service.d && \
    printf '%s\n' \
        '[Service]' \
        'ExecStart=' \
        'ExecStart=-/sbin/agetty --autologin root --noissue --noclear --keep-baud 115200,38400,9600 %I $TERM' \
        'Environment=TERM=xterm-256color' \
        > /etc/systemd/system/serial-getty@ttyS0.service.d/autologin.conf

# Nothing here needs timers or a local console; skip them to boot faster.
RUN systemctl mask \
        apt-daily.timer apt-daily-upgrade.timer \
        e2scrub_all.timer fstrim.timer \
        getty@tty1.service getty-static.service \
        systemd-timesyncd.service 2>/dev/null || true

# Root over 9p. Debian's stock "local" boot script expects a block device, so
# add a boot script that mounts the 9p share when root=host9p.
RUN printf '%s\n' 9p 9pnet 9pnet_virtio virtio virtio_ring virtio_pci \
        >> /etc/initramfs-tools/modules && \
    printf '%s\n' \
        '#!/bin/sh' \
        'case $1 in prereqs) exit 0;; esac' \
        '. /scripts/functions' \
        'if [ "${ROOT}" = "host9p" ]; then' \
        '    mkdir -p ${rootmnt}' \
        '    mount -n -t 9p ${ROOTFLAGS:--o trans=virtio,version=9p2000.L,cache=loose} host9p ${rootmnt}' \
        'else' \
        '    . /scripts/local' \
        'fi' \
        > /etc/initramfs-tools/scripts/boot-9p && \
    chmod +x /etc/initramfs-tools/scripts/boot-9p && \
    echo 'BOOT=boot-9p' >> /etc/initramfs-tools/initramfs.conf && \
    sed -i 's/^MODULES=.*/MODULES=list/' /etc/initramfs-tools/initramfs.conf && \
    update-initramfs -u -k all

# UTF-8 locale for the shell (C.UTF-8 ships with libc, no locales package needed).
RUN echo 'LANG=C.UTF-8' > /etc/default/locale && \
    ln -sf /etc/default/locale /etc/locale.conf

# Colored prompt for root.
COPY root.bashrc /root/.bashrc

# Kernel messages stop going to the serial console once root is logged in on it.
COPY console/strata-quiet-console.service /etc/systemd/system/strata-quiet-console.service
RUN systemctl enable strata-quiet-console.service

# The soft-lockup detector's reports after a tab has been in the background are
# false alarms that get past the console level (see the file).
COPY sysctl/50-strata-watchdog.conf /etc/sysctl.d/50-strata-watchdog.conf

# The page's control service: clock, zone, network, console size and the
# persistent disk, from lines the page sends on the second serial port. The
# disk (/dev/sda, which the page keeps in IndexedDB) is mounted at /root/work
# on "disk up", never while the state is saved; the directory is there so
# it's the same before and after.
COPY --chmod=755 control/strata-control /usr/local/sbin/strata-control
COPY control/strata-control.service /etc/systemd/system/strata-control.service
RUN systemctl enable strata-control.service && \
    mkdir -p /root/work

# File transfers: the service on the other end of the page's virtio console
# port, and the `download` command (see docs/files.md).
COPY --chmod=755 files/strata-files /usr/local/sbin/strata-files
COPY --chmod=755 files/download /usr/local/bin/download
COPY files/strata-files.service /etc/systemd/system/strata-files.service
RUN systemctl enable strata-files.service

# Networking, brought up by strata-control on "net up" from the page (see
# docs/networking.md). systemd-networkd is in the systemd package; keep it
# disabled so DHCP runs after a restore, not while the state is saved. netbase
# is /etc/protocols and /etc/services, without which old Rubies' TCPsocket
# fails with "no such proto tcp".
COPY network/50-strata.network /etc/systemd/network/50-strata.network
RUN systemctl disable systemd-networkd.service systemd-networkd.socket 2>/dev/null; \
    test "$(systemctl is-enabled systemd-networkd.service)" = disabled

# Historic Rubies, staged from their build images (rubies/Dockerfile) by
# scripts/build-image.mjs: /opt/ruby/<version>/ and, in /usr/local/bin,
# ruby-<version> and the commands for the release's REPL (rubies/repl.sh).
COPY --from=rubies . /

# Each release's bundled example scripts, as shipped (plus curses/, its curses
# extension's demos), at ~/samples/<version>/.
# Symlinks, so the 9p store holds one copy of each. Read-only, so editing one
# means copying it out first and the originals stay as released (root can
# still override the modes, but editors and cp warn).
RUN mkdir -p /root/samples && \
    for dir in /opt/ruby/*/sample; do \
        test -d "$dir" || exit 1; \
        chmod -R a-w "$dir"; \
        ln -s "$dir" "/root/samples/$(basename "$(dirname "$dir")")"; \
    done
