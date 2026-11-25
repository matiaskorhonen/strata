#!/usr/bin/env python3
"""Copy a `docker export` tarball, dropping files that only make sense in a
container. fs2json.py ignores --exclude for tar input, so this runs first.

/.dockerenv in particular makes systemd believe it runs in a container, which
swaps serial-getty@ttyS0 for console-getty and ignores systemd.hostname=.
"""
import sys
import tarfile

EXCLUDE = {".dockerenv"}

src, dst = sys.argv[1], sys.argv[2]
with tarfile.open(src, "r") as tin, tarfile.open(dst, "w", format=tarfile.PAX_FORMAT) as tout:
    for member in tin:
        if member.name.removeprefix("./").lstrip("/") in EXCLUDE:
            print(f"excluded {member.name}")
            continue
        tout.addfile(member, tin.extractfile(member) if member.isfile() else None)
