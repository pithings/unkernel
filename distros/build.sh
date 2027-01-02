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
#                                       need_graphics; a release's is
#                                       fetched and checked), listed
#
# A distro is a directory NAME/ here with build.sh and pins.sh; nothing
# lists them. The images boot on a base bundle at build time, by default the
# local one, else the newest base release's (lib/env.sh need_base), and
# take the graphics layer's files the same way (need_graphics).
# Environment (see README.md): KW_BUILD, KW_KERNEL, KW_BASE_OUT, KW_BASE_TAG, KW_SDK,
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
		. "$here/lib/env.sh"   # need_graphics
		need_graphics
		echo "graphics: $graphics_source"
		echo "tree: $graphics_tree"
		cd "$graphics_tree"
		find root kwbox ! -type d -printf '%M %8s  %p %l\n' | sort -k3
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
	[ $# = 0 ] || { echo "usage: distros/build.sh graphics" >&2; exit 2; }
	graphics
	;;
*)
	echo "usage: distros/build.sh distro [NAME...] | index | list | graphics" >&2
	exit 2
	;;
esac
