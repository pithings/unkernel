#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# Builds the distro images on the pinned unkernel release (base.pin) with the
# files of the pinned graphics release (graphics.pin), with no kernel build,
# tests them, and publishes them as a GitHub release of their
# own (tag distros-v<version>). The workflow .github/workflows/distros.yml
# runs each step; so can a developer.
#
#   distros/release.sh --build [OUT]      build the images, check them
#                                         (tools/distros-check.mjs) and pack
#                                         them into OUT (default
#                                         $build/distros-release/out, made anew)
#   distros/release.sh --reproduce [OUT]  build them a second time and fail if
#                                         an image or its id is not OUT's
#   distros/release.sh --test [OUT]       boot each image of OUT on the pinned
#                                         release's bundle and SDK
#   distros/release.sh --publish [OUT]    publish a packed OUT with gh
#
# OUT gets the images (alpine.erofs, debian.erofs), their index distros.json
# and
#   build.json   {"version", "commit", "base": {"tag", "wasm_sha256",
#                "tgz_sha256"}, "graphics": {"tag", "guest_sha256"}}: what
#                the images were built from: this repository's commit, the
#                unkernel release of base.pin with the checksums of its
#                unkernel.wasm and unkernel.tgz, and the graphics release of
#                graphics.pin with that of its graphics-guest.tar.gz
#
# The builds use a build root of their own, $build/distros-release, which
# has no local bundle or graphics tree, and none of the caller's other KW_* variables or
# NAME_TARBALL: what they make depends on the checkout and its pins only.
#
# The version is $DISTROS_VERSION, else <package.json's version>-<YYMMDD>-
# <commit> of HEAD (the commit's UTC date and short hash), the scheme of the
# kernel's releases. --publish reads version and commit from OUT/build.json,
# checks the images again, and makes the release distros-v<version> at that
# commit: not marked latest (the latest release is the kernel's, which the
# SDK and the page download from), and refused when the tag has a release.
# $GH_REPO or the checkout's origin names the repository.
set -euo pipefail

. "$(cd "$(dirname "$0")/.." && pwd)/tools/env.sh"   # root, build
umask 022

die() { echo "distros/release.sh: $*" >&2; exit 1; }
need() { local t; for t; do command -v "$t" >/dev/null || die "$t not found"; done; }
usage() { echo "usage: distros/release.sh --build | --reproduce | --test | --publish [OUT]" >&2; exit 2; }

mode="${1:-}"
case "$mode" in --build | --reproduce | --test | --publish) ;; *) usage ;; esac
[ $# -le 2 ] || usage
work="$build/distros-release"
out="$(realpath -m "${2:-$work/out}")"

# The pinned release and nothing of the caller's (see the top).
unset "${!KW_@}"
for d in "$root"/distros/*/pins.sh; do
	d="${d%/pins.sh}" d="${d##*/}"
	unset "${d^^}_TARBALL"
done
export KW_BUILD="$work" KW_RELEASE=1
. "$root/distros/lib/env.sh"   # distros, UNKERNEL_*, GRAPHICS_*, base_pinned, need_base, vm_run
[ -n "$base_pinned" ] || die "$base_bundle is in the way of the pinned release (base.pin)"
[ ! -e "$build/graphics-guest" ] || die "$build/graphics-guest is in the way of the pinned release (graphics.pin)"

packed() {
	[ -f "$out/build.json" ] || die "$out/build.json is missing: build first (distros/release.sh --build $out)"
	node "$distros/tools/distros-check.mjs" "$out"
}

case "$mode" in
--build)
	need node jq git
	commit="$(git -C "$root" rev-parse HEAD)"
	if [ -z "${DISTROS_VERSION:-}" ]; then
		DISTROS_VERSION="$(jq -er .version "$root/package.json")-$(TZ=UTC git -C "$root" show -s --date=format-local:%y%m%d --format=%cd "$commit")-${commit::7}"
	fi
	[ -z "$(git -C "$root" status --porcelain --untracked-files=no)" ] || echo "distros/release.sh: warning: the tree has uncommitted changes; build.json names $commit" >&2
	rm -rf "$work/distro"
	"$distros/build.sh" distro
	node "$distros/tools/distros-check.mjs" "$work/distro"
	rm -rf "$out"
	mkdir -p "$out"
	while read -r f; do
		install -m 644 "$work/distro/$f" "$out/$f"
	done < <(echo distros.json; jq -r '.distros[].file' "$work/distro/distros.json")
	jq -n --arg version "$DISTROS_VERSION" --arg commit "$commit" --arg tag "$UNKERNEL_TAG" \
		--arg wasm "$UNKERNEL_WASM_SHA256" --arg tgz "$UNKERNEL_TGZ_SHA256" \
		--arg gtag "$GRAPHICS_TAG" --arg guest "$GRAPHICS_GUEST_SHA256" \
		'{version: $version, commit: $commit, base: {tag: $tag, wasm_sha256: $wasm, tgz_sha256: $tgz},
		graphics: {tag: $gtag, guest_sha256: $guest}}' > "$out/build.json"
	echo "distros $DISTROS_VERSION ($commit) on unkernel $UNKERNEL_TAG with $GRAPHICS_TAG in $out:"
	jq -r '.distros[] | "  \(.file)\t\(.size)\t\(.sha256)\t\(.image)"' "$out/distros.json"
	;;

# Only the released format, erofs: the ids and the index do not depend on
# the ext4 images.
--reproduce)
	packed
	rm -rf "$work/again"
	KW_DISTRO_OUT="$work/again" KW_DISTRO_FORMATS=erofs "$distros/build.sh" distro
	diff -u "$out/distros.json" "$work/again/distros.json" ||
		die "the second build ($work/again) differs from $out: the images are not reproducible"
	echo "ok: a second build made the same images"
	rm -rf "$work/again"
	;;

# On the bundle and with the SDK the images were built on. Not `pnpm
# test:distro`: that suite pairs this checkout's SDK and tests with the
# bundle, and some of its tests need kernel features newer than the pinned
# release's. release.yml runs it, on the bundle of the same commit.
--test)
	need jq
	packed
	need_base "no test"
	while IFS=$'\t' read -r name file image; do
		echo "$name: booting $file"
		# shellcheck disable=SC2016 # the guest's shell expands it
		got="$(vm_run "$out/$file" --timeout 120 '
			set -e
			[ "$(su user -c "id -u")" = 1000 ] || { echo "no user with uid 1000" >&2; exit 1; }
			[ "$(su user -c "sudo -n true && sudo -n id -u")" = 0 ] || { echo "sudo -n does not work for the user" >&2; exit 1; }
			cat /usr/lib/kw-image' < /dev/null)" || die "$file: the test failed"
		[ "$got" = "$image" ] || die "$file: /usr/lib/kw-image is '$got', distros.json has '$image'"
		echo "ok: $name $got: boots, user, sudo"
	done < <(jq -r '.distros[] | [.name, .file, .image] | @tsv' "$out/distros.json")
	;;

--publish)
	need gh jq node
	packed
	version="$(jq -er .version "$out/build.json")" commit="$(jq -er .commit "$out/build.json")" base="$(jq -er .base.tag "$out/build.json")" graphics="$(jq -er .graphics.tag "$out/build.json")"
	files=("$out/distros.json" "$out/build.json")
	while read -r f; do files+=("$out/$f"); done < <(jq -r '.distros[].file' "$out/distros.json")
	tag="distros-v$version"
	! gh release view "$tag" >/dev/null 2>&1 || die "release $tag exists"
	gh release create "$tag" "${files[@]}" --target "$commit" --latest=false --title "$tag" \
		--notes "The distro images, built from $commit on the base bundle and SDK of unkernel $base, with the guest files of $graphics. \`distros.json\` lists each image's size, sha256 and id; \`build.json\` has the commit and both releases with their checksums."
	;;
esac
