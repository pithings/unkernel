#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# Packs the graphics layer's artifacts into one directory, and publishes
# that directory as a GitHub release of their own (tag gx-v<version>). The
# workflow .github/workflows/gx-release.yml runs it by hand; so can a
# developer.
#
#   gx/release.sh [--build] [OUT]   pack into OUT (default $build/gx-release,
#                                   made anew)
#   gx/release.sh --publish [OUT]   publish a packed OUT with gh
#
# OUT gets:
#   the host artifacts   every file of gx/artifacts.ts's GX_ARTIFACTS
#                        (virgl.mjs, virgl.wasm, kwvk-naga.wasm), from where
#                        its build leaves it. --build runs each one's build
#                        script first; without it a missing file is an error
#                        that names the script
#   gx-guest.tar.gz      the guest side as gx/guest/build.sh stages it (always
#                        built here: root/, the files at their guest paths
#                        with their modes, and kwbox/, kwbox's tools), a
#                        reproducible archive (names sorted, no owners, time
#                        0). KW_VK=0 and KW_VA=0 leave out what they do there
#   gx.json              {"version", "commit", "files": [{"file", "size",
#                        "sha256"}]}: what a consumer pins
#
# The version is $GX_VERSION, else <package.json's version>-<YYMMDD>-<commit>
# of HEAD (the commit's UTC date and short hash), the scheme of the kernel's
# releases. --publish reads version and commit from OUT/gx.json, checks every
# file against it, and makes the release gx-v<version> at that commit: not
# marked latest (the latest release is the kernel's, which the SDK and the
# page download from), and refused when the tag exists. $GH_REPO or the
# checkout's origin names the repository.
set -euo pipefail

. "$(cd "$(dirname "$0")/.." && pwd)/tools/env.sh"   # root, build
umask 022

do_build=0 publish=0 out=
for a; do
	case "$a" in
	--build) do_build=1 ;;
	--publish) publish=1 ;;
	-*) echo "usage: gx/release.sh [--build] [OUT] | --publish [OUT]" >&2; exit 2 ;;
	*) [ -z "$out" ] || { echo "gx/release.sh: one OUT" >&2; exit 2; }; out="$a" ;;
	esac
done
[ "$do_build$publish" != 11 ] || { echo "gx/release.sh: --build packs, --publish publishes what was packed: not both" >&2; exit 2; }
out="$(realpath -m "${out:-$build/gx-release}")"
die() { echo "gx/release.sh: $*" >&2; exit 1; }
need() { local t; for t; do command -v "$t" >/dev/null || die "$t not found"; done; }

if [ "$publish" = 1 ]; then
	need gh jq sha256sum
	[ -f "$out/gx.json" ] || die "$out/gx.json is missing: pack first (gx/release.sh [--build] $out)"
	version="$(jq -er .version "$out/gx.json")" commit="$(jq -er .commit "$out/gx.json")"
	files=()
	while IFS=$'\t' read -r f size sum; do
		[ -f "$out/$f" ] || die "$out/$f is missing (gx.json names it)"
		[ "$(stat -c %s "$out/$f")" = "$size" ] && [ "$(sha256sum "$out/$f" | cut -d' ' -f1)" = "$sum" ] ||
			die "$out/$f is not the file gx.json describes"
		files+=("$out/$f")
	done < <(jq -r '.files[] | [.file, .size, .sha256] | @tsv' "$out/gx.json")
	[ "${#files[@]}" -gt 0 ] || die "$out/gx.json names no file"
	tag="gx-v$version"
	! gh release view "$tag" >/dev/null 2>&1 || die "release $tag exists"
	gh release create "$tag" "${files[@]}" "$out/gx.json" --target "$commit" --latest=false --title "$tag" \
		--notes "The graphics layer's artifacts, built from $commit. \`gx.json\` lists each file's size and sha256."
	exit 0
fi

need node jq sha256sum tar gzip git
commit="$(git -C "$root" rev-parse HEAD)"
if [ -z "${GX_VERSION:-}" ]; then
	GX_VERSION="$(jq -er .version "$root/package.json")-$(TZ=UTC git -C "$root" show -s --date=format-local:%y%m%d --format=%cd "$commit")-${commit::7}"
fi
[ -z "$(git -C "$root" status --porcelain --untracked-files=no)" ] || echo "gx/release.sh: warning: the tree has uncommitted changes; gx.json names $commit" >&2

rm -rf "$out"
mkdir -p "$out"

# The host artifacts: one line per artifact, tab-separated: dir, build script, files.
while IFS=$'\t' read -r dir script names; do
	[ "$do_build" = 0 ] || "$root/$script"
	for f in $names; do
		[ -f "$root/$dir/$f" ] || die "$dir/$f is missing: build it first ($script), or pass --build"
		install -m 644 "$root/$dir/$f" "$out/$f"
	done
done < <(cd "$root" && node --input-type=module -e '
	import { GX_ARTIFACTS } from "./gx/artifacts.ts";
	for (const a of GX_ARTIFACTS) console.log([a.dir, a.build, a.files.join(" ")].join("\t"));
')

# The guest side, staged anew.
stage="$out/.guest"
"$root/gx/guest/build.sh" "$stage"
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner -C "$stage" -cf - root kwbox | gzip -n -9 > "$out/gx-guest.tar.gz"
rm -rf "$stage"

(cd "$out" && for f in *; do
	jq -n --arg file "$f" --argjson size "$(stat -c %s "$f")" --arg sha256 "$(sha256sum "$f" | cut -d' ' -f1)" '{file: $file, size: $size, sha256: $sha256}'
done) | jq -s --arg version "$GX_VERSION" --arg commit "$commit" '{version: $version, commit: $commit, files: .}' > "$out/gx.json"

echo "gx $GX_VERSION ($commit) in $out:"
jq -r '.files[] | "  \(.file)\t\(.size)\t\(.sha256)"' "$out/gx.json"
