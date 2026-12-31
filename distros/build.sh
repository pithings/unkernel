#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# Build the distro images (layout and conventions: README.md).
#
#   distros/build.sh distro [NAME...]   the distro images NAME.erofs and
#                                       NAME.ext4 (NAME/build.sh),
#                                       default: every distro; then index
#   distros/build.sh index              distros.json next to the images: the
#                                       index of every image there
#                                       (tools/distros-json.mjs)
#   distros/build.sh list               the distros and their pinned versions
#   distros/build.sh graphics           the graphics layer's guest tree that
#                                       the images take files from (lib/env.sh
#                                       need_graphics; the pinned one is
#                                       fetched and checked), listed
#   distros/build.sh graphics --check   whether graphics.pin is the newest
#                                       graphics release: exit 0; 1 if not,
#                                       with the lines to put there on stdout;
#                                       2 if that cannot be told
#
# A distro is a directory NAME/ here with build.sh and pins.sh; nothing
# lists them. The images boot on a base bundle at build time, by default the
# local one, else a pinned release's (lib/env.sh need_base, base.pin), and
# take the graphics layer's files the same way (need_graphics, graphics.pin).
# Environment (see README.md): KW_BUILD, KW_KERNEL, KW_BASE_OUT, KW_SDK,
# KW_DISTRO_OUT, KW_DISTRO_FORMATS, KW_EROFS_COMPRESS, KW_EROFS_OPTS,
# KW_RELEASE, KW_GRAPHICS, NAME_TARBALL=file. A distro's build.sh gets KW_DISTRO (its
# name) and KW_DISTRO_DIR (its directory).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
what="${1:-}"
[ $# = 0 ] || shift

distros() {
	local d
	for d in "$here"/*/build.sh; do
		d=${d%/build.sh}
		echo "${d##*/}"
	done
}

# run_distro NAME: build its images.
run_distro() {
	local d="$here/$1"
	[ -f "$d/build.sh" ] && [ -f "$d/pins.sh" ] ||
		{ echo "distros/build.sh: no distro '$1' (have: $(distros | tr '\n' ' '))" >&2; exit 2; }
	KW_DISTRO="$1" KW_DISTRO_DIR="$d" "$d/build.sh"
}

# index: distros.json in the distro output directory (KW_DISTRO_OUT, else
# $KW_BUILD/distro).
index() {
	(
		. "$here/lib/env.sh"   # build
		local out
		out="$(realpath -m "${KW_DISTRO_OUT:-$build/distro}")"
		mkdir -p "$out"
		node "$here/tools/distros-json.mjs" "$out"
	)
}

graphics() {
	(
		. "$here/lib/env.sh"   # need_graphics, GRAPHICS_*
		need_graphics
		echo "graphics: $graphics_source"
		echo "tree: $graphics_tree"
		cd "$graphics_tree"
		find root kwbox ! -type d -printf '%M %8s  %p %l\n' | sort -k3
	)
}

graphics_check() {
	(
		. "$here/lib/env.sh"   # graphics_latest, GRAPHICS_*
		graphics_latest || exit 2
		if [ "$latest_tag $latest_sha256" = "$GRAPHICS_TAG $GRAPHICS_GUEST_SHA256" ]; then
			echo "distros/graphics.pin is the newest graphics release, $latest_tag" >&2
			exit 0
		fi
		echo "distros/graphics.pin has $GRAPHICS_TAG, the newest graphics release is $latest_tag; its lines:" >&2
		echo "GRAPHICS_TAG=$latest_tag"
		echo "GRAPHICS_GUEST_SHA256=$latest_sha256"
		exit 1
	)
}

case $what in
distro)
	[ $# -gt 0 ] || set -- $(distros)
	for n; do run_distro "$n"; done
	index
	;;
index) index ;;
list)
	for n in $(distros); do
		v=$(N=$(echo "$n" | tr a-z A-Z); . "$here/$n/pins.sh"; eval echo "\${${N}_VERSION:-?}")
		echo "$n $v"
	done
	;;
graphics)
	case "$*" in
	"") graphics ;;
	--check) graphics_check ;;
	*) echo "usage: distros/build.sh graphics [--check]" >&2; exit 2 ;;
	esac
	;;
*)
	echo "usage: distros/build.sh distro [NAME...] | index | list | graphics [--check]" >&2
	exit 2
	;;
esac
