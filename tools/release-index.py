#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
"""What tools/env.sh (use_release) reads of a component's GitHub releases.

    release-index.py newest COMPONENT < RELEASES   the newest COMPONENT-v* tag
    release-index.py check COMPONENT TAG < INDEX   INDEX is TAG's
    release-index.py sum FILE < INDEX              the sha256 of FILE

RELEASES is GitHub's list of releases: one JSON array per page, one after
the other. The newest is the one published last (the tags have a date and a
commit, which say nothing of two of one day). INDEX is the release's
COMPONENT.json: {"version", "files": [{"file", "size", "sha256"}], ...}.
"""
import json
import re
import sys


def newest(component, text):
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
        if not r["draft"] and re.fullmatch(re.escape(component) + r"-v[0-9A-Za-z._-]+", r["tag_name"])
    ]
    if not found:
        sys.exit(f"no {component}-v* release")
    print(max(found)[1])


def check(component, tag, text):
    version = json.loads(text)["version"]
    if f"{component}-v{version}" != tag:
        sys.exit(f"{tag}: its {component}.json is of version {version}")


def sha256(name, text):
    found = [f["sha256"] for f in json.loads(text)["files"] if f["file"] == name]
    if len(found) != 1 or not re.fullmatch(r"[0-9a-f]{64}", found[0]):
        sys.exit(f"the release's index has no {name} with a sha256")
    print(found[0])


match sys.argv[1:]:
    case ["newest", component]:
        newest(component, sys.stdin.read())
    case ["check", component, tag]:
        check(component, tag, sys.stdin.read())
    case ["sum", name]:
        sha256(name, sys.stdin.read())
    case _:
        sys.exit(__doc__)
