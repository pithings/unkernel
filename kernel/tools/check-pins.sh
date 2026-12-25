#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Panda Wu
# Download every file the pins.sh files pin and check its SHA-256 with
# fetch_verified, as a fresh build does. A pin into a repository that keeps
# only the newest revision (Alpine's main) stops resolving when the package
# is updated, and a build that finds the file in vendor/downloads does not
# notice. Exits 1 if any pin fails.
set -u
. "$(dirname "${BASH_SOURCE[0]}")/env.sh"   # root, fetch_verified
cd "$root"

files=$(find . -name pins.sh -not -path './vendor/*' -not -path '*/node_modules/*' | sed 's|^\./||' | sort)
[ -n "$files" ] || { echo "no pins.sh under $root" >&2; exit 1; }

pins() {
	local f v s
	for f in $files; do
		(
			. "./$f"
			for v in $(grep -oE '^[A-Z0-9_]+_URL=' "$f" | tr -d =); do
				[ "$v" = ALPINE_APKS_URL ] && continue
				s="${v%_URL}_SHA256"
				echo "$f $v ${!v} ${!s}"
			done
			if [ -n "${ALPINE_APKS:-}" ]; then
				while read -r apk sum; do
					[ -n "$apk" ] && echo "$f $apk $ALPINE_APKS_URL/$apk $sum"
				done <<<"$ALPINE_APKS"
			fi
		)
	done
}

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
failed=0
while read -r file name url sum; do
	# Not in the if: bash ignores set -e in a condition, even in a subshell.
	(set -e; fetch_verified "$url" "$tmp/$name" "$sum") 2>"$tmp/err"
	if [ $? -eq 0 ]; then
		echo "ok    $file $name"
	else
		echo "FAIL  $file $name $url"
		grep -E '^curl:|checksum mismatch' "$tmp/err" | sed 's/^/      /'
		failed=1
	fi
	rm -f "$tmp/$name"
done < <(pins)
exit "$failed"
