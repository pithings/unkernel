#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
"""What distros/lib/env.sh (need_graphics) reads of a graphics release.

    graphics-release.py latest < RELEASES          the newest graphics-v* tag
    graphics-release.py guest TAG < graphics.json  "SIZE SHA256" of TAG's
                                                   graphics-guest.tar.gz
    graphics-release.py unpack ARCHIVE DEST        extract that archive

RELEASES is GitHub's list of releases: one JSON array per page, one after
the other. unpack refuses the whole archive, before it writes anything, when
an entry is not under root/ or kwbox/, has an absolute path or "..", or is
not a file, a directory or a symlink; tarfile's "data" filter then refuses
links that leave DEST.
"""
import json
import os
import re
import sys
import tarfile

GUEST = "graphics-guest.tar.gz"


def latest(text):
    releases, at, decoder = [], 0, json.JSONDecoder()
    text = text.strip()
    while at < len(text):
        page, at = decoder.raw_decode(text, at)
        releases += page
        while at < len(text) and text[at].isspace():
            at += 1
    found = [
        (r["published_at"], r["tag_name"])
        for r in releases
        if not r["draft"] and re.fullmatch(r"graphics-v[0-9A-Za-z._-]+", r["tag_name"])
    ]
    if not found:
        sys.exit("no graphics-v* release")
    print(max(found)[1])


def guest(tag, text):
    index = json.loads(text)
    if "graphics-v" + index["version"] != tag:
        sys.exit(f"{tag}: its graphics.json is of version {index['version']}")
    for f in index["files"]:
        if f["file"] == GUEST:
            if not re.fullmatch(r"[0-9a-f]{64}", f["sha256"]):
                sys.exit(f"{tag}: graphics.json: bad sha256 of {GUEST}")
            print(int(f["size"]), f["sha256"])
            return
    sys.exit(f"{tag}: graphics.json does not name {GUEST}")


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
    case ["latest"]:
        latest(sys.stdin.read())
    case ["guest", tag]:
        guest(tag, sys.stdin.read())
    case ["unpack", archive, dest]:
        unpack(archive, dest)
    case _:
        sys.exit(__doc__)
