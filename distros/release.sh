#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# Builds the distro images on the bundle of a base release, with this
# checkout's SDK and the files of a graphics release, so with no kernel build,
# tests them, and publishes them as a GitHub release of their
# own (tag distros-v<version>). The workflow
# .github/workflows/release.yml runs each step; so can a developer.
#
#   distros/release.sh --build [OUT]      build the images (erofs only, the
#                                         released format), check them
#                                         (tools/distros-check.mjs) and pack
#                                         them into OUT (default
#                                         $build/distros-release/out, made anew)
#   distros/release.sh --reproduce [OUT [AGAIN]]
#                                         build them a second time and fail if
#                                         an image or its id is not OUT's;
#                                         with AGAIN, compare with that second
#                                         build instead of making one
#   distros/release.sh --again [AGAIN]    the second build alone, into AGAIN
#                                         (default $build/distros-release/again,
#                                         made anew), for a --reproduce elsewhere
#   distros/release.sh --test [OUT]       boot each image of OUT on the bundle
#                                         it was built on
#   distros/release.sh --publish [OUT]    publish a packed OUT with gh
#
# OUT gets the images (alpine.erofs, debian.erofs), their index distros.json
# and
#   build.json   {"version", "commit", "base": {"tag", "wasm_sha256"},
#                "graphics": {"tag", "guest_sha256"}}: what the images were
#                built from: this repository's commit, the base release with
#                the checksum of its unkernel.wasm, and the graphics release
#                with that of its graphics-guest.tar.gz
#
# The releases are $BASE_TAG's and $GRAPHICS_TAG's, default the newest base-v*
# and graphics-v* ones; --test and --reproduce take those build.json names.
# The builds use a build root of their own, $build/distros-release, which
# has no local bundle or graphics tree, and none of the caller's KW_* variables or
# NAME_TARBALL: what they make depends on the checkout and the two releases
# only.
#
# The version is $DISTROS_VERSION, else <YYMMDD>-<commit> of HEAD (the
# commit's UTC date and short hash), the scheme of every component's
# releases. --publish reads version and commit from OUT/build.json,
# checks the images again, and makes the release distros-v<version> at that
# commit: not marked latest (the latest release is the kernel's, which the
# SDK and the page download from), and refused when the tag has a release.
# $GH_REPO or the checkout's origin names the repository.
set -euo pipefail

. "$(cd "$(dirname "$0")/.." && pwd)/tools/env.sh"   # root, build, release_version
umask 022

die() { echo "distros/release.sh: $*" >&2; exit 1; }
need() { local t; for t; do command -v "$t" >/dev/null || die "$t not found"; done; }
usage() { echo "usage: distros/release.sh --build | --test | --publish [OUT] | --reproduce [OUT [AGAIN]] | --again [AGAIN]" >&2; exit 2; }

mode="${1:-}"
case "$mode" in --build | --reproduce | --again | --test | --publish) ;; *) usage ;; esac
[ $# -le 2 ] || { [ "$mode" = --reproduce ] && [ $# = 3 ]; } || usage
work="$build/distros-release"
out="$(realpath -m "${2:-$work/out}")"
# The second build: --again's argument, --reproduce's third.
case "$mode" in
--again) again="$(realpath -m "${2:-$work/again}")" ;;
*) again="${3:+$(realpath -m "$3")}" ;;
esac

# The two releases and nothing of the caller's (see the top).
base_tag="${BASE_TAG:-}" graphics_tag="${GRAPHICS_TAG:-}"
unset "${!KW_@}"
for d in "$root"/distros/*/pins.sh; do
	d="${d%/pins.sh}" d="${d##*/}"
	unset "${d^^}_TARBALL"
done
export KW_BUILD="$work" KW_RELEASE=1
. "$root/distros/lib/env.sh"   # distros, base_release, need_base, vm_run, use_release
[ -n "$base_release" ] || die "$base_bundle is in the way of the base release"
[ ! -e "$build/graphics-guest" ] || die "$build/graphics-guest is in the way of the graphics release"

# releases: the two releases for every build here (KW_BASE_TAG, KW_GRAPHICS),
# found once; sets base_sum and graphics_sum, their files' checksums.
releases() {
	use_release base "$base_tag" || die "no base release to build on"
	export KW_BASE_TAG="$release_tag"
	base_sum="$(release_sum unkernel.wasm)"
	use_release graphics "$graphics_tag" || die "no graphics release to take the guest files of"
	export KW_GRAPHICS="$release_tag"
	graphics_sum="$(release_sum graphics-guest.tar.gz)"
}

# built_with: base_tag and graphics_tag as OUT/build.json has them.
built_with() {
	base_tag="$(jq -er .base.tag "$out/build.json")" graphics_tag="$(jq -er .graphics.tag "$out/build.json")"
}

packed() {
	[ -f "$out/build.json" ] || die "$out/build.json is missing: build first (distros/release.sh --build $out)"
	node "$distros/tools/distros-check.mjs" "$out"
}

case "$mode" in
--build)
	need node jq git
	commit="$(git -C "$root" rev-parse HEAD)"
	if [ -z "${DISTROS_VERSION:-}" ]; then
		DISTROS_VERSION="$(release_version "$commit")"
	fi
	[ -z "$(git -C "$root" status --porcelain --untracked-files=no)" ] || echo "distros/release.sh: warning: the tree has uncommitted changes; build.json names $commit" >&2
	releases
	rm -rf "$work/distro"
	KW_DISTRO_FORMATS=erofs "$distros/build.sh" distro
	node "$distros/tools/distros-check.mjs" "$work/distro"
	rm -rf "$out"
	mkdir -p "$out"
	while read -r f; do
		install -m 644 "$work/distro/$f" "$out/$f"
	done < <(echo distros.json; jq -r '.distros[].file' "$work/distro/distros.json")
	jq -n --arg version "$DISTROS_VERSION" --arg commit "$commit" --arg tag "$KW_BASE_TAG" --arg wasm "$base_sum" \
		--arg gtag "$KW_GRAPHICS" --arg guest "$graphics_sum" \
		'{version: $version, commit: $commit, base: {tag: $tag, wasm_sha256: $wasm},
		graphics: {tag: $gtag, guest_sha256: $guest}}' > "$out/build.json"
	echo "distros $DISTROS_VERSION ($commit) on $KW_BASE_TAG with $KW_GRAPHICS in $out:"
	jq -r '.distros[] | "  \(.file)\t\(.size)\t\(.sha256)\t\(.image)"' "$out/distros.json"
	;;

# As --build, only the released format, erofs: the ids and the index do not
# depend on the ext4 images.
--again)
	releases
	rm -rf "$again"
	KW_DISTRO_OUT="$again" KW_DISTRO_FORMATS=erofs "$distros/build.sh" distro
	;;

--reproduce)
	packed
	if [ -z "$again" ]; then
		need jq
		built_with
		releases
		rm -rf "$work/again"
		KW_DISTRO_OUT="$work/again" KW_DISTRO_FORMATS=erofs "$distros/build.sh" distro
		diff -u "$out/distros.json" "$work/again/distros.json" ||
			die "the second build ($work/again) differs from $out: the images are not reproducible"
		rm -rf "$work/again"
	else
		[ -f "$again/distros.json" ] || die "$again/distros.json is missing: build first (distros/release.sh --again $again)"
		diff -u "$out/distros.json" "$again/distros.json" ||
			die "the second build ($again) differs from $out: the images are not reproducible"
	fi
	echo "ok: a second build made the same images"
	;;

# On the bundle the images were built on. Not `pnpm test:distro`: some of
# that suite's tests may need kernel features newer than the base release's.
# sdk-release.yml runs it, on the bundle of the same commit.
--test)
	need jq
	packed
	built_with
	export KW_BASE_TAG="$base_tag"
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
		--notes "The distro images, built from $commit on the base bundle of $base, with the guest files of $graphics. \`distros.json\` lists each image's size, sha256 and id; \`build.json\` has the commit and both releases with their checksums."
	;;
esac
