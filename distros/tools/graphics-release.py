#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
"""Unpacks a graphics release's guest tree for distros/lib/env.sh
(need_graphics).

    graphics-release.py unpack ARCHIVE DEST   extract graphics-guest.tar.gz

It refuses the whole archive, before it writes anything, when
an entry is not under root/ or kwbox/, has an absolute path or "..", or is
not a file, a directory or a symlink; tarfile's "data" filter then refuses
links that leave DEST.
"""
import os
import sys
import tarfile

def unpack(archive, dest):
    os.umask(0o022)
    try:
        with tarfile.open(archive, "r:gz") as tar:
            members = tar.getmembers()
            for m in members:
                parts = m.name.split("/")
                if parts[0] not in ("root", "kwbox") or ".." in parts:
                    sys.exit(f"{archive}: refused: entry {m.name!r} is not under root/ or kwbox/")
                if not (m.isfile() or m.isdir() or m.issym()):
                    sys.exit(f"{archive}: refused: entry {m.name!r} is not a file, directory or symlink")
            tar.extractall(dest, members, filter="data")
    except (tarfile.TarError, OSError, EOFError) as e:
        sys.exit(f"{archive}: {e}")


match sys.argv[1:]:
    case ["unpack", archive, dest]:
        unpack(archive, dest)
    case _:
        sys.exit(__doc__)
